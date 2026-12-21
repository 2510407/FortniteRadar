import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import worker from "../src/index.mjs";
function fakeD1() {
  const db=new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql",import.meta.url),"utf8"));
  const prepare=(sql)=>{
    const stmt=db.prepare(sql);
    const wrap=(args)=>({
      run:async()=>({meta:{changes:Number(stmt.run(...args).changes)}}),
      first:async()=>stmt.get(...args),
      all:async()=>({results:stmt.all(...args)})
    });
    return {...wrap([]),bind:(...args)=>wrap(args)};
  };
  return {prepare,batch:async(operations)=>{db.exec("BEGIN");try {const results=[];for(const op of operations)results.push(await op.run());db.exec("COMMIT");return results;}catch(e){db.exec("ROLLBACK");throw e;}}};
}
function official(status){
  return {components:[
    {id:"f",name:"Fortnite",group:true,components:["a","b","c"]},
    {id:"a",name:"Login",group_id:"f",status},
    {id:"b",name:"Game Services",group_id:"f",status},
    {id:"c",name:"Matchmaking",group_id:"f",status}
  ],incidents:[],scheduled_maintenances:[]};
}
test("scheduled polling, retry outbox and authenticated push",async()=>{
  const priorFetch=globalThis.fetch;
  let service="under_maintenance",discordStatus=429, delivered=[];
  globalThis.fetch=async(url,options)=>{
    if(String(url).includes("status.epicgames.com"))return new Response(JSON.stringify(official(service)));
    if(String(url).includes("discord.com")) {
      if(discordStatus===204)delivered.push(JSON.parse(options.body));
      return new Response(null,{status:discordStatus});
    }
    throw new Error("unexpected fetch");
  };
  try{
    const env={DB:fakeD1(),DISCORD_WEBHOOK:"https://discord.com/api/webhooks/123/test",STATUS_HOOK_TOKEN:"a-secure-test-token"};
    const tick=async()=>{let pending;await worker.scheduled({},env,{waitUntil:p=>pending=p});await pending;};
    await tick();
    const pending=await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE sent_at IS NULL").first();assert.equal(pending.n,1);
    discordStatus=204;await tick();assert.equal(delivered.length,1);
    service="operational";
    let pendingHook;
    const res=await worker.fetch(new Request("https://radar.example/hook/a-secure-test-token",{method:"POST",body:"untrusted"}),env,{waitUntil:p=>pendingHook=p});
    assert.equal(res.status,202);await pendingHook;
    assert.ok(delivered.some(d=>d.embeds[0].title.includes("정상화")));
    const before=delivered.length;await tick();assert.equal(delivered.length,before);
    const state=await worker.fetch(new Request("https://radar.example/status"),env,{});
    assert.equal((await state.json()).coreState,"operational");
    assert.equal((await worker.fetch(new Request("https://radar.example/hook/wrong",{method:"POST"}),env,{})).status,404);
  }finally{globalThis.fetch=priorFetch;}
});
