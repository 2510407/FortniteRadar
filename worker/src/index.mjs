const API = "https://status.epicgames.com/api/v2/summary.json";
const SOURCE = "https://status.epicgames.com/";
const statusKo = {
  operational: "정상 운영", degraded_performance: "성능 저하",
  partial_outage: "부분 장애", major_outage: "중대한 장애",
  under_maintenance: "점검 중"
};
const severity = {operational: 0, degraded_performance: 1, partial_outage: 2, under_maintenance: 3, major_outage: 4};
const coreNames = new Set(["login", "game services", "matchmaking"]);
const cut = (v, max=250) => String(v ?? "").slice(0, max);
const json = (v, status=200) => new Response(JSON.stringify(v), {status, headers: {"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});

export function snapshotFrom(data, now=new Date().toISOString()) {
  if (!Array.isArray(data?.components)) throw new Error("invalid official component data");
  const root = data.components.find(c => c.name?.toLowerCase() === "fortnite" && (c.group || Array.isArray(c.components)));
  if (!root) throw new Error("Fortnite group not found; refusing unreliable status");
  const included = new Set([root.id, ...(root.components || [])]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of data.components) {
      if (included.has(c.group_id) && !included.has(c.id)) {
        included.add(c.id); changed = true;
        for (const id of c.components || []) included.add(id);
      }
    }
  }
  const parts = Object.fromEntries(data.components.filter(c => included.has(c.id) && c.id !== root.id && !c.group).sort((a,b)=>a.id.localeCompare(b.id)).map(c => [c.id,{name:c.name,status:c.status,groupId:c.group_id || null}]));
  const core = Object.values(parts).filter(c=>coreNames.has(c.name.toLowerCase()) && (!c.groupId || c.groupId===root.id));
  const coreState = core.length === 3 && core.every(c=>c.status in severity)
    ? core.reduce((worst,c)=>severity[c.status]>severity[worst]?c.status:worst,"operational") : "unknown";
  const belongs = i => /\bfortnite\b/i.test(i.name || "") || (i.components || []).some(c=>included.has(c.id));
  const issues = {};
  for (const [kind, entries] of [["maintenance",data.scheduled_maintenances || []],["incident",data.incidents || []]]) {
    for (const i of entries) {
      if (!belongs(i)) continue;
      const update = i.incident_updates?.[0];
      issues[i.id] = {kind,name:cut(i.name),status:i.status,updateId:update?.id || "",scheduledFor:i.scheduled_for || null,scheduledUntil:i.scheduled_until || null,link: i.shortlink?.startsWith("https://") ? i.shortlink : SOURCE};
    }
  }
  return {observedAt:now, sourceUpdatedAt:data.page?.updated_at || null, coreState, parts, issues};
}
export function diff(before, after) {
  const out = [];
  if (!before) return [{kind:"initial",title:"Fortnite Radar 초기 연결",description:"공식 상태 감시가 시작되었습니다. 현재 핵심 서비스: "+(statusKo[after.coreState] || "확인 불가"),color:0x5865F2}];
  if (before.coreState!==after.coreState && before.coreState!=="unknown" && after.coreState!=="unknown") {
    const good=after.coreState==="operational";
    const title=good?"🟢 핵심 서비스 정상화":after.coreState==="under_maintenance"?"🟡 핵심 서비스 점검":"🔴 핵심 서비스 상태 변화";
    out.push({kind:"core",title,description:statusKo[before.coreState]+" → "+statusKo[after.coreState]+"\n공식 로그인·게임 서비스·매치메이킹 기준",color:good?0x57F287:after.coreState==="under_maintenance"?0xFEE75C:0xED4245});
  }
  const partChanges=Object.entries(after.parts).filter(([id,c])=>before.parts[id] && before.parts[id].status!==c.status).map(([id,c])=>cut(c.name,100)+": "+(statusKo[before.parts[id].status]||before.parts[id].status)+" → "+(statusKo[c.status]||c.status));
  if(partChanges.length) out.push({kind:"components",title:"서비스 변경 감지",description:cut(partChanges.join("\n"),3300),color:0x5865F2});
  for(const [id,i] of Object.entries(after.issues)) {
    const old=before.issues[id];
    if(old && old.status===i.status && old.updateId===i.updateId && old.scheduledFor===i.scheduledFor && old.scheduledUntil===i.scheduledUntil) continue;
    const ts=s=>{const t=Date.parse(s ?? "");return Number.isFinite(t)?"<t:"+Math.floor(t/1000)+":F>":null;};
    const start=ts(i.scheduledFor),end=ts(i.scheduledUntil);
    out.push({kind:i.kind,title:i.kind==="maintenance"?"📅 공식 점검 정보":"⚠️ 공식 장애 공지",description:i.name+"\n상태: "+i.status+(start?"\n예정 시작: "+start:"")+(end?"\n예정 종료: "+end:""),color:i.kind==="maintenance"?0xFEE75C:0xED4245,url:i.link});
  }
  // The summary endpoint removes resolved issues; do not infer completion from absence.
  return out;
}
export function discordPayload(event, now) {
  return {username:"Fortnite Radar",allowed_mentions:{parse:[]},embeds:[{title:cut(event.title,256),description:cut(event.description,4000),color:event.color,url:event.url || SOURCE,timestamp:now,footer:{text:"Epic Games 공식 상태 · 감지 기준"}}]};
}
async function sendPending(env) {
  if (!env.DISCORD_WEBHOOK) throw new Error("DISCORD_WEBHOOK secret is required");
  const dest=new URL(env.DISCORD_WEBHOOK);
  if(dest.protocol!=="https:"||dest.hostname!=="discord.com"||!dest.pathname.startsWith("/api/webhooks/")) throw new Error("invalid Discord webhook URL");
  const pending=await env.DB.prepare("SELECT id,payload FROM events WHERE sent_at IS NULL ORDER BY created_at,id LIMIT 5").all();
  for(const row of pending.results) {
    let result;
    try { result=await fetch(dest,{method:"POST",headers:{"content-type":"application/json"},body:row.payload,signal:AbortSignal.timeout(10000)}); }
    catch { throw new Error("Discord delivery unavailable"); }
    if(!result.ok) {
      await env.DB.prepare("UPDATE events SET attempts=attempts+1 WHERE id=?").bind(row.id).run();
      // Retry on a later poll, including rate-limits. Never advance sent_at on failure.
      throw new Error("Discord rejected event: "+result.status);
    }
    await env.DB.prepare("UPDATE events SET sent_at=?,attempts=attempts+1 WHERE id=?").bind(new Date().toISOString(),row.id).run();
  }
}
async function poll(env) {
  const owner=crypto.randomUUID(), now=Date.now();
  const lock=await env.DB.prepare("UPDATE task_lock SET owner=?,expires=? WHERE id=1 AND expires<?").bind(owner,now+120000,now).run();
  if(!lock.meta.changes) return;
  try {
    const res=await fetch(API,{headers:{accept:"application/json"},signal:AbortSignal.timeout(10000)});
    if(!res.ok) throw new Error("official status HTTP "+res.status);
    const current=snapshotFrom(await res.json());
    const stored=await env.DB.prepare("SELECT value FROM state WHERE key='snapshot'").first();
    const old=stored?JSON.parse(stored.value):null;
    const changes=diff(old,current);
    const ops=[env.DB.prepare("INSERT INTO state(key,value) VALUES('snapshot',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(current))];
    for(const change of changes) ops.push(env.DB.prepare("INSERT OR IGNORE INTO events(id,created_at,kind,payload) VALUES (?,?,?,?)").bind(crypto.randomUUID(),current.observedAt,change.kind,JSON.stringify(discordPayload(change,current.observedAt))));
    await env.DB.batch(ops);
  } finally {
    // Keep the lease during the bounded delivery loop to avoid overlapping sends.
    try {await sendPending(env);} finally {await env.DB.prepare("UPDATE task_lock SET expires=0,owner='' WHERE id=1 AND owner=?").bind(owner).run();}
  }
}
async function safePoll(env){try{await poll(env);}catch(e){console.error("Radar tick failed:",e.message);}}
export default {
  async scheduled(_event,env,ctx){ctx.waitUntil(safePoll(env));},
  async fetch(req,env,ctx) {
    const path=new URL(req.url).pathname;
    if(req.method==="GET" && path==="/health")return json({ok:true,service:"Fortnite Radar"});
    if(req.method==="GET" && path==="/status"){
      const row=await env.DB.prepare("SELECT value FROM state WHERE key='snapshot'").first();
      return row?json(JSON.parse(row.value)):json({status:"awaiting first poll"},503);
    }
    if(req.method==="POST" && env.STATUS_HOOK_TOKEN && path==="/hook/"+env.STATUS_HOOK_TOKEN) {
      // Never trust or relay the incoming payload; reread the official source.
      ctx.waitUntil(safePoll(env));return json({accepted:true},202);
    }
    return json({error:"not found"},404);
  }
};
