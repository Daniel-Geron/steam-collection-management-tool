import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as steam from './lib/steam.mjs';
import { simulate, portable, layoutOps, syncOps, isSystem } from './lib/model.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5717);
const DATA = path.join(ROOT, 'data', 'state.json');
const BACKUPS = path.join(ROOT, 'backups');
// Accounts to manage, by Steam display name or login name. The first one is the
// "main" account. Set with the ACCOUNTS env var or a local config.json
// ({"accounts": ["name1", "name2"]}); by default every account that has
// logged in on this PC is shown.
let configured = process.env.ACCOUNTS ? process.env.ACCOUNTS.split(',') : [];
if (!configured.length) {
  try { configured = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).accounts || []; } catch { /* no config */ }
}
const MANAGED = configured.map((s) => String(s).trim().toLowerCase()).filter(Boolean);

fs.mkdirSync(path.dirname(DATA), { recursive: true });
fs.mkdirSync(BACKUPS, { recursive: true });

// ---------------------------------------------------------------- state
let state = { settings: { mirror: false }, accounts: {}, log: [] };
try { state = { ...state, ...JSON.parse(fs.readFileSync(DATA, 'utf8')) }; } catch { /* first run */ }
const save = () => fs.writeFileSync(DATA, JSON.stringify(state));
const acct = (id) => (state.accounts[id] ??= { games: [], collections: [], pending: [], updated: 0 });
const log = (msg, extra = {}) => {
  state.log.unshift({ at: Date.now(), msg, ...extra });
  state.log = state.log.slice(0, 200);
  console.log(new Date().toLocaleTimeString(), msg);
};

function accounts() {
  const users = steam.readLoginUsers();
  const picked = MANAGED.map((n) => users.find((u) => (u.persona || '').toLowerCase() === n || (u.login || '').toLowerCase() === n)).filter(Boolean);
  return picked.length ? picked : users;
}

// ---------------------------------------------------------------- live status
let live = { steamid: null, ready: false, readySince: 0 };
let busy = Promise.resolve();
const serial = (fn) => (busy = busy.then(fn, fn));

const isOnline = (accountId) => live.ready && live.steamid && steam.toAccountId(live.steamid) === accountId;

async function refreshLive(accountId, { afterOps = false } = {}) {
  const snap = await steam.readLive();
  if (steam.toAccountId(snap.steamid) !== accountId) return;
  const a = acct(accountId);
  a.games = snap.games; a.collections = snap.collections;
  const restored = await guardNonSteam(accountId, a, { afterOps }).catch((e) => { log(`Non-Steam check failed: ${e.message}`, { level: 'error' }); return false; });
  if (restored) {
    const again = await steam.readLive();
    a.games = again.games; a.collections = again.collections;
    await guardNonSteam(accountId, a, { afterOps: true });
  }
  a.updated = Date.now();
  save();
}

// Steam keeps which collections non-Steam games are in only in a local file
// (localconfig.vdf), not in Steam Cloud, and it loses that file when it's closed
// in the middle of saving it (a PC restart or crash). So the tool keeps its own
// copy, and if the non-Steam games suddenly drop out of their collections it puts
// them back. Changes made through the tool update the copy instead.
const nsFile = (id) => path.join(ROOT, 'data', `nonsteam-${id}.json`);
function nsMap(colls) {
  const m = {};
  for (const c of colls) {
    if (c.dynamic || isSystem(c)) continue;
    const ids = c.apps.filter((x) => x >= 2 ** 31);
    if (ids.length) m[c.id] = ids;
  }
  return m;
}
const nsCount = (m) => Object.values(m).reduce((n, ids) => n + ids.length, 0);
async function guardNonSteam(accountId, a, { afterOps }) {
  const now = nsMap(a.collections);
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(nsFile(accountId), 'utf8')); } catch { /* none yet */ }
  const had = saved ? nsCount(saved.map) : 0, has = nsCount(now);
  const lost = saved && had >= 10 && has < had * 0.3;
  if (lost && !afterOps) {
    const exists = new Set(a.games.map((g) => g.id));
    const ops = [];
    for (const [cid, ids] of Object.entries(saved.map)) {
      const c = a.collections.find((x) => x.id === cid);
      if (!c) continue;
      const add = ids.filter((i) => exists.has(i) && !c.apps.includes(i));
      if (add.length) ops.push({ op: 'add', coll: cid === 'favorite' || cid === 'hidden' ? { sysId: cid, name: c.name } : { id: cid, name: c.name }, appids: add });
    }
    if (ops.length) {
      const persona = accounts().find((x) => x.accountId === accountId)?.persona || accountId;
      backup(accountId, persona, a.collections, 'before-nonsteam-restore', true);
      const res = await steam.applyLive(ops);
      const n = ops.reduce((k, o, i) => k + (res[i]?.ok ? o.appids.length : 0), 0);
      log(`Steam lost which collections ${persona}'s non-Steam games were in (it does this when it's closed while saving, e.g. by a PC restart). Put ${n} back.`, { level: 'warn', notice: true });
      return true;
    }
  }
  if (!lost || afterOps) fs.writeFileSync(nsFile(accountId), JSON.stringify({ at: Date.now(), map: now }));
  return false;
}

const backedUp = new Set();
function backup(accountId, persona, collections, reason, force = false) {
  if (!force && backedUp.has(accountId)) return;
  backedUp.add(accountId);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = `${stamp}_${persona}_${reason}.json`;
  fs.writeFileSync(path.join(BACKUPS, file), JSON.stringify({ accountId, persona, takenAt: Date.now(), reason, collections }, null, 1));
  log(`Backed up ${persona}'s collections (${file})`);
}

async function applyNow(accountId, persona, ops) {
  if (!ops.length) return [];
  await refreshLive(accountId);
  backup(accountId, persona, acct(accountId).collections, 'before-changes');
  const res = await steam.applyLive(ops);
  const failed = res.map((r, i) => (!r.ok ? { op: ops[i], error: r.error } : null)).filter(Boolean);
  const skipped = res.reduce((n, r) => n + (r.skipped || 0), 0);
  failed.forEach((f) => log(`${persona}: couldn't ${f.op.op} "${f.op.coll?.name}": ${f.error}`, { level: 'error' }));
  if (skipped) log(`${persona}: skipped ${skipped} game(s) this account doesn't own`);
  await refreshLive(accountId, { afterOps: true });
  return res;
}

const ownedSet = (v) => (v.gamesKnown ? new Set(v.games.map((g) => g.id)) : null);

// Make `toId` match `fromId`. Applied now if `toId` is logged in, otherwise remembered
// and done right after it next logs in (always computed from the latest state then).
async function syncAccount(fromId, toId, { deleteExtras = true } = {}) {
  const accs = accounts();
  const src = accs.find((x) => x.accountId === fromId), dst = accs.find((x) => x.accountId === toId);
  if (!isOnline(toId)) {
    acct(toId).syncFrom = { from: fromId, deleteExtras }; save();
    return { queued: 1 };
  }
  await refreshLive(toId);
  const sv = view(fromId), dv = view(toId);
  const ops = syncOps(sv.collections, ownedSet(sv), dv.collections, ownedSet(dv), { deleteExtras });
  if (!ops.length) return { applied: [] };
  log(`Making ${dst.persona} match ${src.persona} (${ops.length} change(s))…`);
  return { applied: await applyNow(toId, dst.persona, ops) };
}

async function applyOrQueue(accountId, persona, ops) {
  if (isOnline(accountId)) return { applied: await applyNow(accountId, persona, ops) };
  const a = acct(accountId);
  a.pending.push(...ops.map((o) => ({ ...portable(o), queuedAt: Date.now() })));
  save();
  return { queued: ops.length };
}

let steamProc = { running: false, checked: 0 };
async function poll() {
  steam.ensureDebugFlag();
  const u = await steam.currentUser();
  if (!u && Date.now() - steamProc.checked > 10000) steamProc = { running: steam.steamRunning(), checked: Date.now() };
  if (u) steamProc = { running: true, checked: Date.now() };
  const prev = live.steamid;
  live.steamid = u?.steamid || null;
  if (!u?.ready) { live.ready = false; live.readySince = 0; return; }
  if (!live.ready || prev !== live.steamid) { live.ready = true; live.readySince = Date.now(); }
  const id = steam.toAccountId(live.steamid);
  const who = accounts().find((x) => x.accountId === id);
  if (!who) return;
  // Give Steam a few seconds after login to finish syncing collections from the cloud.
  if (Date.now() - live.readySince < 8000) return;
  const a = acct(id);
  if (!a.pending.length && !a.syncFrom) {
    if (Date.now() - a.updated > 60000) await refreshLive(id).catch(() => {});
    return;
  }
  if (a.pending.length) {
    const ops = a.pending.map(({ queuedAt, ...o }) => o);
    log(`${who.persona} is logged in, applying ${ops.length} queued change(s)…`);
    a.pending = []; save();
    try { await applyNow(id, who.persona, ops); log(`Applied queued changes to ${who.persona}`); }
    catch (e) { a.pending.unshift(...ops); save(); log(`Couldn't apply queued changes to ${who.persona}: ${e.message}`, { level: 'error' }); return; }
  }
  if (a.syncFrom) {
    const { from, deleteExtras } = a.syncFrom;
    a.syncFrom = null; save();
    try { await syncAccount(from, id, { deleteExtras }); log(`${who.persona} now matches ${accounts().find((x) => x.accountId === from)?.persona}`); }
    catch (e) { a.syncFrom = { from, deleteExtras }; save(); log(`Couldn't sync ${who.persona}: ${e.message}`, { level: 'error' }); }
  }
}
setInterval(() => serial(poll).catch(() => {}), 3000);

// ---------------------------------------------------------------- views
function view(accountId) {
  const a = acct(accountId);
  const online = isOnline(accountId);
  let base = online || a.updated ? a.collections : [];
  if (!online) {
    // The file on disk is what Steam last synced; prefer it if it's newer than our cache.
    try {
      const mtime = fs.statSync(steam.collectionFile(accountId)).mtimeMs;
      if (!a.updated || mtime > a.updated) {
        const fileColls = steam.readCollectionsFromFile(accountId);
        // keep last-known contents of dynamic collections from the cache
        base = fileColls.map((c) => (c.dynamic ? a.collections.find((x) => x.id === c.id) || c : c));
      }
    } catch { /* no file */ }
  }
  let games = a.games;
  if (!games.length) {
    // Never seen this account logged in: build the list from collections + other accounts' names.
    const names = new Map();
    for (const o of Object.values(state.accounts)) for (const g of o.games) names.set(g.id, g);
    const ids = new Set(base.flatMap((c) => c.apps));
    games = [...ids].map((id) => names.get(id) ? { ...names.get(id), playtime: 0, lastPlayed: 0 } : { id, name: `App ${id}`, sort: `App ${id}`, type: 1, playtime: 0, lastPlayed: 0, unknown: true });
  }
  const owned = a.games.length ? new Set(a.games.map((g) => g.id)) : null;
  let collections = online ? base : simulate(base, a.pending, owned);
  let pending = a.pending;
  if (!online && a.syncFrom && a.syncFrom.from !== accountId && !viewing.has(accountId)) {
    // Preview what the queued sync will do.
    viewing.add(accountId);
    try {
      const sv = view(a.syncFrom.from);
      collections = simulate(collections, syncOps(sv.collections, ownedSet(sv), collections, owned, a.syncFrom), owned);
    } finally { viewing.delete(accountId); }
    pending = [...pending, { op: 'sync', from: a.syncFrom.from }];
  }
  collections = collections.map((c) => (isSystem(c) ? { ...c, system: true, editable: false } : c));
  return { online, games, collections, pending, gamesKnown: !!a.games.length, updated: a.updated };
}
const viewing = new Set();

async function fullState() {
  const accs = accounts();
  for (const x of accs) if (isOnline(x.accountId)) await refreshLive(x.accountId).catch(() => {});
  return {
    steam: live.ready ? 'ok' : live.steamid ? 'loading' : steamProc.running ? 'no-debug' : 'closed',
    activeAccount: live.steamid ? steam.toAccountId(live.steamid) : null,
    settings: state.settings,
    accounts: accs.map((x) => ({ ...x, ...view(x.accountId) })),
    log: state.log.slice(0, 50),
  };
}

// ---------------------------------------------------------------- http
const routes = {
  'GET /api/state': () => fullState(),

  // body: { account, ops }   (mirror setting decides whether other accounts get them too)
  'POST /api/ops': async ({ account, ops, mirror }) => {
    const accs = accounts();
    const main = accs.find((x) => x.accountId === account);
    if (!main) throw new Error('unknown account');
    const result = { [main.persona]: await applyOrQueue(main.accountId, main.persona, ops) };
    if (mirror ?? state.settings.mirror) {
      for (const other of accs.filter((x) => x.accountId !== account)) {
        result[other.persona] = await syncAccount(main.accountId, other.accountId);
      }
    }
    return { result, state: await fullState() };
  },

  'POST /api/copy-layout': async ({ from, to, deleteExtras }) => {
    const accs = accounts();
    const src = accs.find((x) => x.accountId === from), dst = accs.find((x) => x.accountId === to);
    backup(to, dst.persona, view(to).collections, `before-copy-from-${src.persona}`, true);
    const r = await syncAccount(from, to, { deleteExtras: !!deleteExtras });
    log(`Copied ${src.persona}'s layout to ${dst.persona} (${r.queued ? 'queued until they log in' : 'applied'})`);
    return { result: r, state: await fullState() };
  },

  'POST /api/restart-steam': async () => {
    log('Restarting Steam with tool access enabled…');
    await steam.restartSteam();
    steamProc = { running: true, checked: Date.now() };
    return { ok: true };
  },

  // body: { mirror, from }  turning mirroring on makes the other account(s) match `from` right away
  'POST /api/settings': async ({ from, ...body }) => {
    const turnedOn = body.mirror && !state.settings.mirror;
    state.settings = { ...state.settings, ...body }; save();
    if (turnedOn && from) {
      for (const other of accounts().filter((x) => x.accountId !== from)) {
        backup(other.accountId, other.persona, view(other.accountId).collections, 'before-mirror-on', true);
        await syncAccount(from, other.accountId);
      }
    }
    return { state: await fullState() };
  },

  'POST /api/pending/clear': async ({ account }) => {
    acct(account).pending = []; acct(account).syncFrom = null; save();
    log('Cleared queued changes');
    return { state: await fullState() };
  },

  'GET /api/backups': () => fs.readdirSync(BACKUPS).filter((f) => f.endsWith('.json')).sort().reverse().map((f) => {
    try { const b = JSON.parse(fs.readFileSync(path.join(BACKUPS, f), 'utf8')); return { file: f, persona: b.persona, accountId: b.accountId, takenAt: b.takenAt, count: b.collections.length }; }
    catch { return null; }
  }).filter(Boolean),

  'POST /api/restore': async ({ account, file, deleteExtras }) => {
    const b = JSON.parse(fs.readFileSync(path.join(BACKUPS, path.basename(file)), 'utf8'));
    const dst = accounts().find((x) => x.accountId === account);
    const dv = view(account);
    backup(account, dst.persona, dv.collections, 'before-restore', true);
    const r = await applyOrQueue(account, dst.persona, layoutOps(b.collections, dv.collections, { deleteExtras }));
    log(`Restored backup ${file} to ${dst.persona}`);
    return { result: r, state: await fullState() };
  },
};

routes['POST /api/ping'] = () => ({ ok: true });
routes['POST /api/quit'] = () => { setTimeout(() => process.exit(0), 200); return { ok: true }; };
// Open a steam:// link (play, library page, store page) in the Steam client.
routes['POST /api/open'] = ({ url }) => {
  if (!/^steam:\/\/(rungameid|nav\/games\/details|store)\/\d+$/.test(String(url))) throw new Error('not allowed');
  exec(`start "" "${url}"`);
  return { ok: true };
};

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.json': 'application/json' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  lastSeen = Date.now();
  const route = routes[`${req.method} ${url.pathname}`];
  if (route) {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const out = await serial(() => route(body ? JSON.parse(body) : {}));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    }
    return;
  }
  // Local artwork Steam keeps for an account (custom grid images, non-Steam games)
  const img = url.pathname.match(/^\/img\/(\d+)\/(\d+)$/);
  if (img) {
    const [, acc, id] = img;
    if (!accounts().some((x) => x.accountId === acc)) return res.writeHead(404).end();
    const dir = path.join(steam.STEAM_DIR, 'userdata', acc, 'config', 'grid');
    // custom grid art first (wide, then tall), then Steam's own local library cache
    const cache = path.join(steam.STEAM_DIR, 'appcache', 'librarycache', id);
    // (wide header art; newer games keep it as library_header.jpg in a hashed subfolder)
    let dirs = [cache];
    try { dirs = [cache, ...fs.readdirSync(cache, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(cache, e.name))]; } catch { /* not cached */ }
    const cached = ['header.jpg', 'library_header.jpg'].flatMap((n) => dirs.map((d) => path.join(d, n)));
    const hit = [...[`${id}.png`, `${id}.jpg`, `${id}p.png`, `${id}p.jpg`].map((f) => path.join(dir, f)), ...cached].find((f) => fs.existsSync(f));
    if (!hit) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': hit.endsWith('.png') ? 'image/png' : 'image/jpeg', 'cache-control': 'max-age=3600' });
    return fs.createReadStream(hit).pipe(res);
  }
  const file = path.join(ROOT, 'public', url.pathname === '/' ? 'index.html' : path.normalize(url.pathname));
  if (!file.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).on('error', (e) => {
  if (e.code === 'EADDRINUSE') { console.log('Already running, opening its window.'); openWindow(); setTimeout(() => process.exit(0), 800); }
  else throw e;
}).listen(PORT, '127.0.0.1', async () => {
  console.log(`Steam Collections running at http://localhost:${PORT}`);
  await serial(poll).catch(() => {});
  if (!process.env.NO_OPEN) openWindow();
});

// ---------------------------------------------------------------- app window
// Opens the UI as its own app window (no tabs or address bar) using Chrome or
// Edge's app mode, with a separate profile so it gets its own taskbar entry and
// remembers its size and position. Falls back to the default browser.
function findBrowser() {
  const env = process.env;
  const cands = [
    env.BROWSER,
    `${env['ProgramFiles(x86)']}/Microsoft/Edge/Application/msedge.exe`,
    `${env.ProgramFiles}/Microsoft/Edge/Application/msedge.exe`,
    `${env.ProgramFiles}/Google/Chrome/Application/chrome.exe`,
    `${env['ProgramFiles(x86)']}/Google/Chrome/Application/chrome.exe`,
    `${env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
    `${env.ProgramFiles}/BraveSoftware/Brave-Browser/Application/brave.exe`,
  ];
  return cands.find((p) => p && fs.existsSync(p));
}
function openWindow() {
  const url = `http://localhost:${PORT}`;
  const exe = findBrowser();
  if (!exe) return exec(`start "" ${url}`);
  spawn(exe, [`--app=${url}`, `--user-data-dir=${path.join(ROOT, 'data', 'window')}`, '--window-size=1320,860',
    '--no-first-run', '--no-default-browser-check', '--disable-features=Translate'], { detached: true, stdio: 'ignore' }).unref();
}

// When started in the background (no console), quit a while after the window
// is closed, unless changes are still waiting for an account to log in.
let lastSeen = Date.now();
if (process.env.BACKGROUND || process.argv.includes('--background')) setInterval(() => {
  const waiting = Object.values(state.accounts).some((a) => a.pending?.length || a.syncFrom);
  if (Date.now() - lastSeen > 90000 && !waiting) { console.log('Window closed, exiting.'); process.exit(0); }
}, 15000);
