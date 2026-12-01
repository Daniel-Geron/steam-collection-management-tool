// Talks to the running Steam client through its local CEF debugging port,
// and reads collection files for accounts that aren't currently logged in.
import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';

export const STEAM_DIR = process.env.STEAM_DIR || 'C:/Program Files (x86)/Steam';
const CEF = 'http://localhost:8080';
const STEAMID64_BASE = 76561197960265728n;

export const toAccountId = (sid64) => String(BigInt(sid64) - STEAMID64_BASE);

// Steam reads this flag file at startup and then deletes it, so it only lasts
// one launch. We keep re-creating it so the next start (e.g. an account
// switch, which restarts Steam) still has debugging enabled.
const FLAG = path.join(STEAM_DIR, '.cef-enable-remote-debugging');
export function ensureDebugFlag() {
  try { if (!fs.existsSync(FLAG)) fs.writeFileSync(FLAG, ''); return true; } catch { return false; }
}

export function steamRunning() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq steam.exe" /NH', { encoding: 'utf8', windowsHide: true });
    return /steam\.exe/i.test(out);
  } catch { return false; }
}

export async function restartSteam() {
  ensureDebugFlag();
  const exe = path.join(STEAM_DIR, 'steam.exe');
  if (steamRunning()) {
    spawn(exe, ['-shutdown'], { detached: true, stdio: 'ignore' }).unref();
    for (let i = 0; i < 60 && steamRunning(); i++) await new Promise((r) => setTimeout(r, 1000));
  }
  ensureDebugFlag();
  spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
}

// --- CEF evaluation -------------------------------------------------------

async function sharedContextWs() {
  const res = await fetch(`${CEF}/json`, { signal: AbortSignal.timeout(2000) });
  const tabs = await res.json();
  const tab = tabs.find((t) => t.title === 'SharedJSContext');
  if (!tab) throw new Error('Steam UI not ready');
  return tab.webSocketDebuggerUrl;
}

export async function evalInSteam(expression, timeoutMs = 60000) {
  const url = await sharedContextWs();
  const ws = new WebSocket(url);
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error('Steam did not respond in time')); }, timeoutMs);
    ws.onerror = () => { clearTimeout(timer); reject(new Error('Could not connect to Steam')); };
    ws.onopen = () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression, awaitPromise: true, returnByValue: true },
    }));
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id !== 1) return;
      clearTimeout(timer); ws.close();
      if (d.result?.exceptionDetails) {
        reject(new Error(d.result.exceptionDetails.exception?.description || d.result.exceptionDetails.text));
      } else resolve(d.result?.result?.value);
    };
  });
}

// Who is logged in right now (null if Steam is closed / UI not loaded).
export async function currentUser() {
  try {
    const r = await evalInSteam(`(()=>{const u=window.App?.m_CurrentUser; const cs=window.collectionStore;
      return u&&u.strSteamID&&cs&&cs.allAppsCollection?.allApps?.length ? {steamid:u.strSteamID, ready:true} : (u?.strSteamID?{steamid:u.strSteamID, ready:false}:null)})()`, 4000);
    return r || null;
  } catch { return null; }
}

// Full live snapshot of the logged-in account's library + collections.
export async function readLive() {
  return await evalInSteam(`(()=>{
    const cs=collectionStore, seen=new Map();
    const add=a=>{ if(a&&!seen.has(a.appid)) seen.set(a.appid,{id:a.appid,name:a.display_name,sort:a.sort_as||a.display_name,type:a.app_type,
      playtime:a.minutes_playtime_forever||0,lastPlayed:a.rt_last_time_played||0,purchased:a.rt_purchased_time||0,installed:!!a.installed}) };
    cs.allAppsCollection.allApps.forEach(add);
    const colls=[...cs.userCollections];
    const hid=cs.GetCollection('hidden'); if(hid&&!colls.includes(hid)) colls.push(hid);
    colls.forEach(c=>c.allApps.forEach(add));
    return {
      steamid: App.m_CurrentUser.strSteamID,
      games: [...seen.values()],
      collections: colls.map(c=>({id:c.id,name:c.displayName,dynamic:!!c.bIsDynamic,system:typeof c.Save!=='function',editable:!!c.bAllowsDragAndDrop&&typeof c.Save==='function',apps:c.allApps.map(a=>a.appid)}))
    };
  })()`);
}

// Apply a list of operations inside Steam. Collections are matched by id
// first, then by system id (favorite/hidden), then by exact name.
export async function applyLive(ops) {
  const js = `(async(ops)=>{
    const cs=collectionStore, results=[];
    const find=(ref)=>{ if(!ref) return null;
      if(ref.id){const c=cs.GetCollection(ref.id); if(c) return c;}
      if(ref.sysId) return cs.GetCollection(ref.sysId);
      return cs.userCollections.find(c=>c.displayName===ref.name)||null; };
    const ov=(ids)=>(ids||[]).map(id=>appStore.GetAppOverviewByAppID(id)).filter(Boolean);
    const editable=(c)=>{ if(!c.bAllowsDragAndDrop) throw new Error('"'+c.displayName+'" is a dynamic collection and can\\'t be edited directly'); return c.AsDragDropCollection(); };
    for(const op of ops){
      try{
        let skipped=0;
        switch(op.op){
          case 'add': case 'create': {
            const a=ov(op.appids); skipped=(op.appids||[]).length-a.length;
            if(op.coll?.sysId==='hidden'){ if(a.length) cs.SetAppsAsHidden(a.map(x=>x.appid),true); break; }
            let c=find(op.coll);
            if(!c){ if(op.coll?.sysId||!op.coll?.name) throw new Error('collection not found');
              c=cs.NewUnsavedCollection(op.coll.name,undefined,a); await c.Save(); }
            else if(a.length){ editable(c).AddApps(a); await c.Save(); }
            break; }
          case 'remove': {
            if(op.coll?.sysId==='hidden'){ cs.SetAppsAsHidden(op.appids,false); break; }
            const c=find(op.coll); if(!c) break;
            const set=new Set(op.appids); const a=c.allApps.filter(x=>set.has(x.appid));
            if(a.length){ editable(c).RemoveApps(a); await c.Save(); }
            break; }
          case 'set': {
            const want=ov(op.appids); skipped=(op.appids||[]).length-want.length;
            let c=find(op.coll);
            if(!c){ if(op.coll?.sysId) throw new Error('collection not found'); c=cs.NewUnsavedCollection(op.coll.name,undefined,want); await c.Save(); break; }
            const d=editable(c), wantIds=new Set(want.map(x=>x.appid)), have=new Set(c.allApps.map(x=>x.appid));
            const rm=c.allApps.filter(x=>!wantIds.has(x.appid)), ad=want.filter(x=>!have.has(x.appid));
            if(rm.length) d.RemoveApps(rm); if(ad.length) d.AddApps(ad);
            if(rm.length||ad.length) await c.Save();
            break; }
          case 'rename': {
            const c=find(op.coll); if(!c) throw new Error('collection not found');
            if(op.coll.sysId) throw new Error('system collections can\\'t be renamed');
            c.m_strName=op.to; await c.Save(); break; }
          case 'delete': {
            const c=find(op.coll); if(!c) break;
            if(op.coll.sysId) throw new Error('system collections can\\'t be deleted');
            await c.Delete(); break; }
          default: throw new Error('unknown op '+op.op);
        }
        results.push({ok:true,skipped});
      }catch(e){ results.push({ok:false,error:String(e?.message||e)}); }
    }
    return results;
  })(${JSON.stringify(ops)})`;
  return await evalInSteam(js, 120000);
}

// --- Offline (file) reading ----------------------------------------------

export function collectionFile(accountId) {
  return path.join(STEAM_DIR, 'userdata', accountId, 'config', 'cloudstorage', 'cloud-storage-namespace-1.json');
}

export function readCollectionsFromFile(accountId) {
  const f = collectionFile(accountId);
  if (!fs.existsSync(f)) return [];
  const entries = JSON.parse(fs.readFileSync(f, 'utf8'));
  const out = [];
  for (const [key, v] of entries) {
    if (!key.startsWith('user-collections.') || v.is_deleted || !v.value) continue;
    try {
      const c = JSON.parse(v.value);
      const dynamic = !!c.filterSpec;
      out.push({ id: c.id, name: c.name, dynamic, editable: !dynamic, apps: dynamic ? [] : [...new Set(c.added || [])] });
    } catch { /* skip malformed */ }
  }
  return out;
}

export function readLoginUsers() {
  const f = path.join(STEAM_DIR, 'config', 'loginusers.vdf');
  const txt = fs.readFileSync(f, 'utf8');
  const users = [];
  const re = /"(7656\d{13})"\s*\{([^}]*)\}/g;
  let m;
  while ((m = re.exec(txt))) {
    const get = (k) => (m[2].match(new RegExp(`"${k}"\\s*"([^"]*)"`, 'i')) || [])[1];
    users.push({ steamid: m[1], accountId: toAccountId(m[1]), login: get('AccountName'), persona: get('PersonaName') });
  }
  return users;
}
