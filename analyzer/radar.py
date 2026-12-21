"""Standalone incremental metadata diff. No unofficial leak feeds or protected-data access."""
import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

MAX_MANIFEST = 32 * 1024 * 1024
MAX_RECORDS = 300_000

def canonical(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",",":"), allow_nan=False)

def digest(obj):
    return hashlib.sha256(canonical(obj).encode()).hexdigest()

def load_manifest(raw):
    if len(raw) > MAX_MANIFEST:
        raise ValueError("manifest exceeds size limit")
    doc = json.loads(raw)
    if not isinstance(doc,dict) or not isinstance(doc.get("build"),str) or not doc["build"].strip() or not isinstance(doc.get("files"),list):
        raise ValueError("expected {build: string, files: array}")
    if not 0 < len(doc["files"]) <= MAX_RECORDS:
        raise ValueError("empty/oversized manifest; refusing destructive diff")
    files = {}
    for entry in doc["files"]:
        if not isinstance(entry,dict):
            raise ValueError("invalid record")
        path = entry.get("path")
        if not isinstance(path,str) or not path or len(path)>2048 or path in files:
            raise ValueError("invalid or duplicate file path")
        # An opaque manifest ID is not a local filesystem path and is never extracted.
        if not isinstance(entry.get("sha256"), str) or not re.fullmatch(r"[0-9a-fA-F]{64}",entry["sha256"]):
            raise ValueError("each file requires a SHA-256 digest")
        if type(entry.get("size")) is not int or entry["size"] < 0:
            raise ValueError("each file requires a nonnegative size")
        metadata = entry.get("metadata",{})
        if not isinstance(metadata,dict):
            raise ValueError("metadata must be an object")
        record = {"sha256":entry["sha256"].lower(),"size":entry["size"],"metadata":metadata}
        files[path] = {"digest":digest(record), "size":record["size"],"sha256":record["sha256"]}
    return {"build":doc["build"],"files":files}

def classify(path):
    p = path.lower()
    rules = [
        ("cosmetics", r"cosmetic|outfit|pickaxe|backbling|emote|wrap|glider"),
        ("weapons", r"weapon|firearm|ammo|rifle|shotgun"),
        ("map", r"world|landscape|poi|level|map"),
        ("quests", r"quest|challenge|mission"),
        ("events", r"event|cinematic|season"),
        ("modes", r"playlist|gamemode|game_mode"),
    ]
    return next((name for name,pattern in rules if re.search(pattern,p)), "other")

def diff(old,new):
    if old is None:
        return []
    a,b = old["files"],new["files"]
    changes = []
    for path in sorted(set(a)|set(b)):
        kind = "added" if path not in a else "removed" if path not in b else "modified" if a[path]["digest"]!=b[path]["digest"] else None
        if kind:
            changes.append({"path":path,"kind":kind,"category":classify(path),
                            "old_sha256":a.get(path,{}).get("sha256"),"new_sha256":b.get(path,{}).get("sha256")})
    return changes

def atomic_json(path,obj):
    path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile("w",encoding="utf-8",dir=path.parent,delete=False) as f:
        tmp=Path(f.name)
        json.dump(obj,f,ensure_ascii=False,sort_keys=True,indent=2)
        f.write("\n")
    tmp.replace(path)

def https_download(url):
    if urlsplit(url).scheme!="https" or not urlsplit(url).hostname:
        raise ValueError("manifest source must use HTTPS")
    req=Request(url,headers={"Accept":"application/json","User-Agent":"FortniteRadar/0.1"})
    with urlopen(req,timeout=30) as res:
        if urlsplit(res.geturl()).scheme!="https":
            raise ValueError("insecure redirect")
        return res.read(MAX_MANIFEST+1)

def snapshot_directory(root,build):
    """Generate an input manifest from permitted files; ignores symlinks."""
    rows=[]
    for p in sorted(root.rglob("*")):
        if not p.is_file() or p.is_symlink() or any(parent.is_symlink() for parent in p.parents if parent != root):
            continue
        h=hashlib.sha256()
        with p.open("rb") as f:
            before=fstat_size(f)
            while block:=f.read(1024*1024):
                h.update(block)
            if before!=fstat_size(f):
                raise ValueError("file size changed during snapshot")
        rows.append({"path":p.relative_to(root).as_posix(),"size":before,"sha256":h.hexdigest()})
    return {"build":build,"files":rows}

def fstat_size(f):
    return os.fstat(f.fileno()).st_size

def discord_notification(url, report):
    u=urlsplit(url)
    if u.scheme!="https" or u.hostname!="discord.com" or not u.path.startswith("/api/webhooks/"):
        raise ValueError("invalid Discord webhook URL")
    from collections import Counter
    changes=report["changes"]
    counts=Counter(c["kind"] for c in changes)
    cats=Counter(c["category"] for c in changes)
    # Never assume an item is unreleased from a filename alone.
    lines=[f"이전 빌드: {report['from_build']}",f"새 빌드: {report['to_build']}",
           f"추가 {counts['added']} · 수정 {counts['modified']} · 삭제 {counts['removed']}",
           "분류(파일명 기반): "+", ".join(f"{k} {v}" for k,v in sorted(cats.items()))]
    for c in changes[:12]:
        lines.append(f"{c['kind']} · {c['path'][:160]}")
    lines.append("파일명 기반 후보이며 미출시 여부는 확인되지 않았습니다.")
    body={"username":"Fortnite Radar","allowed_mentions":{"parse":[]},"embeds":[{"title":"📦 원본 데이터 변경 감지","description":"\n".join(lines)[:3900],"color":0x5865F2}]}
    req=Request(url,data=canonical(body).encode(),headers={"Content-Type":"application/json","User-Agent":"FortniteRadar/0.1"},method="POST")
    try:
        with urlopen(req,timeout=15) as res:
            if not 200<=res.status<300:
                raise RuntimeError("Discord delivery failed")
    except Exception:
        raise RuntimeError("Discord delivery failed; snapshot not advanced") from None

def scan(raw,state_path,report_path,webhook=None):
    current=load_manifest(raw)
    previous=json.loads(state_path.read_text()) if state_path.exists() else None
    changes=diff(previous,current)
    changed=previous is not None and (previous["build"]!=current["build"] or bool(changes))
    if changed:
        report={"from_build":previous["build"],"to_build":current["build"],"changes":changes}
        if webhook:
            discord_notification(webhook,report)
        atomic_json(report_path,report)
        print(f"Change detected: {len(changes)} records")
    elif previous is None:
        print("Initial baseline: no false new-item alerts")
    else:
        print("Unchanged")
    if previous!=current:
        atomic_json(state_path,current)

def main():
    p=argparse.ArgumentParser(description=__doc__)
    sp=p.add_subparsers(dest="cmd",required=True)
    s=sp.add_parser("scan")
    s.add_argument("--manifest",type=Path)
    s.add_argument("--state",type=Path,default=Path(".radar/state.json"))
    s.add_argument("--report",type=Path,default=Path(".radar/latest-diff.json"))
    d=sp.add_parser("snapshot")
    d.add_argument("directory",type=Path)
    d.add_argument("--build",required=True)
    d.add_argument("--out",type=Path,required=True)
    args=p.parse_args()
    try:
        if args.cmd=="snapshot":
            root=args.directory.resolve()
            if not root.is_dir():
                raise ValueError("input directory not found")
            if args.out.resolve().is_relative_to(root):
                raise ValueError("write the output outside the scanned directory")
            atomic_json(args.out,snapshot_directory(root,args.build))
        else:
            url=os.environ.get("AUTHORIZED_MANIFEST_URL")
            if not args.manifest and not url:
                raise ValueError("configure AUTHORIZED_MANIFEST_URL or --manifest")
            raw=args.manifest.read_bytes() if args.manifest else https_download(url)
            scan(raw,args.state,args.report,os.environ.get("DISCORD_ANALYSIS_WEBHOOK"))
    except Exception as e:
        # No complete URL/secret in logs.
        sys.exit(f"Radar error: {e}" if isinstance(e,(ValueError,RuntimeError)) else f"Radar error: {type(e).__name__}")
if __name__=="__main__":
    main()
