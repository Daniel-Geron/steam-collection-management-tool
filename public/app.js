const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SYS = new Set(['favorite', 'hidden']);
const SHORTCUT = 1073741824;  // Steam's app type for non-Steam games added to the library
// Which Steam app types each "type" filter shows (non-Steam games are handled separately).
const TYPES = { games: [1], steam: [1], nonsteam: [], tools: [2, 4], demos: [8], music: [8192] };
const isShortcut = (g) => g.type === SHORTCUT || g.id >= 2 ** 31;
// Artwork: the tool first serves your custom grid art or Steam's local library cache,
// then the store CDN's small capsule, then its header image (newer games only have
// that one), then a lettered placeholder.
const CDN = 'https://cdn.cloudflare.steamstatic.com/steam/apps';
window.imgFail = (el) => {
  const id = el.dataset.id, step = +(el.dataset.step || 0) + 1;
  el.dataset.step = step;
  const next = id < 2 ** 31 ? [`${CDN}/${id}/capsule_184x69.jpg`, `${CDN}/${id}/header.jpg`][step - 1] : null;
  if (next) { el.src = next; return; }
  const ph = document.createElement('span'); ph.className = 'ph'; ph.textContent = (el.dataset.name || '?').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 2).toUpperCase() || '?';
  el.replaceWith(ph);
};

let S = null;          // server state
let cur = null;        // selected account id
let view = 'all';      // 'all' | 'uncat' | collection id
const sel = new Set();
let lastIdx = null;
let shown = [];        // games currently listed
let busy = false;
let lastJson = '';

// ------------------------------------------------------------ api
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
async function load() {
  const s = await api('/api/state');
  const j = JSON.stringify(s);
  if (j === lastJson) return;
  lastJson = j; S = s;
  // one-time notices from the tool (e.g. it repaired something Steam lost)
  const seen = +(store.get('noticeSeen') || 0);
  for (const l of S.log.filter((l) => l.notice && l.at > seen).reverse()) toast(l.msg, 'warn', { label: 'OK', run: () => {} });
  if (S.log[0]) store.set('noticeSeen', String(Math.max(seen, S.log[0].at)));
  if (!cur || !S.accounts.some((a) => a.accountId === cur)) cur = S.accounts[0]?.accountId;
  render();
}
async function send(ops, label, { quiet = false } = {}) {
  if (!ops.length) return;
  setBusy(true);
  try {
    const r = await api('/api/ops', { account: cur, ops });
    S = r.state; lastJson = JSON.stringify(S);
    const parts = Object.entries(r.result).map(([who, x]) => x.queued ? `${who}: queued` : `${who}: done`);
    if (!quiet) toast(`${label}. ${parts.join(' · ')}`, Object.values(r.result).some((x) => x.applied?.some((y) => !y.ok)) ? 'bad' : '');
    for (const x of Object.values(r.result)) for (const y of x.applied || []) if (!y.ok) toast(y.error, 'bad');
    render();
  } catch (e) { toast(e.message, 'bad'); }
  setBusy(false);
}
function setBusy(b) { busy = b; document.body.style.cursor = b ? 'progress' : ''; }
function toast(msg, kind = '', action) {
  const t = document.createElement('div');
  t.className = `toast ${kind}`; t.textContent = msg;
  if (action) {
    const b = document.createElement('button'); b.className = 'ghost'; b.textContent = action.label; b.style.marginLeft = '10px';
    b.onclick = () => { t.remove(); action.run(); }; t.append(b);
  }
  $('#toasts').append(t);
  setTimeout(() => t.remove(), action ? 10000 : kind === 'bad' ? 8000 : 3500);
}

// ------------------------------------------------------------ derived
const acc = () => S.accounts.find((a) => a.accountId === cur);
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
const userColls = () => acc().collections.filter((c) => !SYS.has(c.id)).sort(byName);
const orderable = () => userColls().filter((c) => !c.system);
const sysColl = (id) => acc().collections.find((c) => c.id === id) || { id, name: id === 'favorite' ? 'Favorites' : 'Hidden', apps: [], editable: true };
const collById = (id) => acc().collections.find((c) => c.id === id);
const ref = (c) => (SYS.has(c.id) ? { sysId: c.id, name: c.name } : { id: c.id, name: c.name });
function membership() {
  const m = new Map();
  for (const c of acc().collections) for (const id of c.apps) (m.get(id) || m.set(id, []).get(id)).push(c);
  return m;
}
const hiddenSet = () => new Set(sysColl('hidden').apps);
const showHidden = () => $('#showhidden').checked;
const fmtTime = (m) => (m >= 60 ? `${Math.round(m / 6) / 10}h` : m ? `${m}m` : '');

// ------------------------------------------------------------ render
function render() {
  if (!S) return;
  renderTop(); renderBanner(); renderSide(); renderList(); renderBulk();
}

function renderTop() {
  $('#accounts').innerHTML = S.accounts.map((a) => `
    <button data-acc="${a.accountId}" class="${a.accountId === cur ? 'on' : ''}" title="${a.online ? 'Logged into Steam right now' : 'Not logged in. Changes are queued'}">
      <span class="dot ${a.online ? 'live' : ''}"></span>${esc(a.persona)}
      ${a.pending.length ? `<span class="badge" title="queued changes">${a.pending.length}</span>` : ''}
    </button>`).join('');
  $('#mirror').checked = !!S.settings.mirror;
}

function renderBanner() {
  const b = $('#banner'), a = acc();
  let html = '', cls = '';
  if (S.steam === 'no-debug') { cls = 'bad'; html = `Steam is running, but without tool access (it was probably started before this tool was open). Changes are queued until Steam restarts. <button id="restart-steam">Restart Steam now</button>`; }
  else if (S.steam === 'closed') { cls = 'info'; html = `Steam isn't running. You can keep sorting. Changes are queued and applied once you start Steam (leave this window open).`; }
  else if (S.steam === 'loading') { cls = 'info'; html = `<span class="spin"></span> Steam is loading…`; }
  else if (!a.online) {
    html = `<b>${esc(a.persona)}</b> isn't the account logged into Steam right now, so changes are queued and applied automatically the next time ${esc(a.persona)} logs in while this tool is open.`;
    if (a.pending.length) html += ` <b>${a.pending.length}</b> queued. <button class="ghost" id="clear-pending">Discard queued</button>`;
    if (!a.gamesKnown) html += `<br><span class="muted">Only games already in a collection are listed until ${esc(a.persona)} has been logged in once with this tool running.</span>`;
  }
  b.className = `banner ${cls}`; b.hidden = !html; b.innerHTML = html;
}

function sideRow(c, label, count, extra = '', movable = false) {
  return `<div class="crow ${view === c ? 'on' : ''} ${extra}" data-view="${esc(c)}" data-drop="${esc(c)}" ${movable ? `draggable="true" data-coll="${esc(c)}" title="Drag to reorder"` : ''}>
    <span class="nm">${label}</span><span class="n">${count}</span>
    ${!['all', 'uncat'].includes(c) && !SYS.has(c) ? `<button class="icon more" data-more="${esc(c)}">⋯</button>` : ''}</div>`;
}
function renderSide() {
  const m = membership(), hid = hiddenSet(), games = filteredByType(acc().games).filter((g) => showHidden() || !hid.has(g.id));
  const uncat = games.filter((g) => !(m.get(g.id) || []).some((c) => !SYS.has(c.id))).length;
  $('#views').innerHTML =
    sideRow('all', 'All games', games.length) +
    sideRow('uncat', 'Not in any collection', uncat) +
    sideRow('favorite', '★ Favorites', sysColl('favorite').apps.length) +
    sideRow('hidden', 'Hidden', sysColl('hidden').apps.length);
  $('#colls').innerHTML = userColls().map((c) =>
    sideRow(c.id, `${esc(c.name || '(no name)')} ${c.dynamic ? '<span class="tag">dynamic</span>' : ''}`, c.dynamic && !acc().online && !c.apps.length ? '?' : c.apps.length, c.pending ? 'pending' : '', !c.system)).join('')
    || '<div class="muted" style="padding:10px 14px">No collections yet</div>';
}

function filteredByType(games) {
  const t = $('#type').value;
  if (t === 'all') return games;
  return games.filter((g) => isShortcut(g) ? t === 'games' || t === 'nonsteam' : g.unknown ? t !== 'nonsteam' : TYPES[t].includes(g.type));
}

function renderList() {
  const a = acc(), m = membership();
  if (view !== 'all' && view !== 'uncat' && !collById(view) && !SYS.has(view)) view = 'all';
  let games = filteredByType(a.games);
  if (view === 'uncat') games = games.filter((g) => !(m.get(g.id) || []).some((c) => !SYS.has(c.id)));
  else if (view !== 'all') { const s = new Set((collById(view) || sysColl(view)).apps); games = games.filter((g) => s.has(g.id)); }
  const hid = hiddenSet();
  if (view !== 'hidden' && !showHidden()) games = games.filter((g) => !hid.has(g.id));
  const q = $('#search').value.trim().toLowerCase();
  if (q) games = games.filter((g) => g.name.toLowerCase().includes(q) || String(g.id) === q);
  const sort = $('#sort').value;
  const cmp = {
    name: (x, y) => (x.sort || x.name).localeCompare(y.sort || y.name, undefined, { sensitivity: 'base' }),
    playtime: (x, y) => y.playtime - x.playtime,
    recent: (x, y) => y.lastPlayed - x.lastPlayed,
    purchased: (x, y) => (y.purchased || 0) - (x.purchased || 0),
    ncoll: (x, y) => (m.get(x.id)?.length || 0) - (m.get(y.id)?.length || 0),
  }[sort];
  shown = games.sort((x, y) => cmp(x, y) || x.name.localeCompare(y.name));
  const title = view === 'all' ? 'All games' : view === 'uncat' ? 'Not in any collection' : (collById(view) || sysColl(view)).name;
  $('#count').textContent = `${title}: ${shown.length} shown`;

  const list = $('#list'), top = list.scrollTop;
  if (!shown.length) { list.innerHTML = `<div class="empty">${q ? 'No games match your search.' : 'Nothing here.'}</div>`; return; }
  list.innerHTML = shown.map((g, i) => {
    const cs = (m.get(g.id) || []).slice().sort(byName);
    return `<div class="row ${sel.has(g.id) ? 'sel' : ''} ${hid.has(g.id) ? 'is-hidden' : ''}" data-i="${i}" data-id="${g.id}" draggable="true">
      <span class="chk"><input type="checkbox" ${sel.has(g.id) ? 'checked' : ''}></span>
      <div class="game"><img loading="lazy" data-id="${g.id}" data-name="${esc(g.name)}" src="/img/${cur}/${g.id}" onerror="imgFail(this)" alt="">
        <span class="t" title="${esc(g.name)}">${esc(g.name)}</span>${isShortcut(g) ? '<span class="tag ns">Non-Steam</span>' : `<button class="store" data-store="${g.id}" title="Open the Steam store page">Store ↗</button>`}</div>
      <div class="chips">${cs.map((c) => `<span class="chip ${c.id === 'favorite' ? 'fav' : c.id === 'hidden' ? 'hid' : ''}" data-c="${esc(c.id)}">${esc(c.id === 'favorite' ? '★ Favorites' : c.name)}${c.editable ? `<button data-rm="${esc(c.id)}" title="Remove from ${esc(c.name)}">×</button>` : ''}</span>`).join('')}
        <button class="addchip" data-add="${g.id}">+ collections</button>
        <button class="addchip" data-hide="${g.id}">${hid.has(g.id) ? 'unhide' : 'hide'}</button></div>
      <span class="r muted">${fmtTime(g.playtime)}</span></div>`;
  }).join('');
  list.scrollTop = top;
  $('#selall').checked = shown.length > 0 && shown.every((g) => sel.has(g.id));
}

function renderBulk() {
  for (const id of [...sel]) if (!acc().games.some((g) => g.id === id)) sel.delete(id);
  $('#bulk').hidden = !sel.size;
  $('#bulk-n').textContent = `${sel.size} selected`;
  const inColl = view !== 'all' && view !== 'uncat' && (collById(view) || sysColl(view)).editable;
  $('#bulk-move').hidden = !inColl;
  const hid = hiddenSet(), ids = [...sel];
  $('#bulk-hide').hidden = !ids.some((i) => !hid.has(i));
  $('#bulk-unhide').hidden = !ids.some((i) => hid.has(i));
  $('#bulk-out').hidden = !inColl;
}

// ------------------------------------------------------------ picker popover
function picker(anchor, { title, colls, onPick, allowNew = true, counts }) {
  const pop = $('#pop');
  pop.innerHTML = `<input type="text" placeholder="${esc(title)}"><div class="opts"></div>`;
  pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const top = r.bottom + 360 > innerHeight ? Math.max(8, r.top - 370) : r.bottom + 4;
  pop.style.top = `${top}px`; pop.style.left = `${Math.min(r.left, innerWidth - 290)}px`;
  const inp = pop.querySelector('input'), box = pop.querySelector('.opts');
  let items = [], hl = 0;
  const draw = () => {
    const q = inp.value.trim().toLowerCase();
    items = colls.filter((c) => c.name.toLowerCase().includes(q)).map((c) => ({ c }));
    if (allowNew && q && !colls.some((c) => c.name.toLowerCase() === q)) items.push({ newName: inp.value.trim() });
    hl = Math.min(hl, Math.max(0, items.length - 1));
    box.innerHTML = items.map((it, i) => it.c
      ? `<div class="opt ${i === hl ? 'hl' : ''}" data-i="${i}"><span>${esc(it.c.id === 'favorite' ? '★ Favorites' : it.c.name)}</span><span class="n">${counts ? counts(it.c) : it.c.apps.length}</span></div>`
      : `<div class="opt newc ${i === hl ? 'hl' : ''}" data-i="${i}">+ New collection “${esc(it.newName)}”</div>`).join('')
      || '<div class="muted" style="padding:8px">No collections</div>';
  };
  const pick = (i) => { const it = items[i]; if (!it) return; closePop(); onPick(it.c || { newName: it.newName }); };
  inp.oninput = () => { hl = 0; draw(); };
  inp.onkeydown = (e) => {
    if (e.key === 'ArrowDown') { hl = Math.min(hl + 1, items.length - 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { hl = Math.max(hl - 1, 0); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') pick(hl);
    else if (e.key === 'Escape') closePop();
  };
  box.onclick = (e) => { const o = e.target.closest('[data-i]'); if (o) pick(+o.dataset.i); };
  draw(); inp.focus();
}
function closePop() {
  const pop = $('#pop');
  if (pop.hidden) return;
  pop.hidden = true; pop.onclick = null; pop.onchange = null; pop.classList.remove('grid');
  if (pop._onClose) { const f = pop._onClose; pop._onClose = null; f(); }
}

// Checklist grid: every collection at once, ticked if the game(s) are in it.
// Clicking a box applies immediately; with several games, a partial box means "some of them".
function checklist(anchor, ids) {
  const pop = $('#pop');
  closePop();
  pop.onclick = null;
  const games = ids.map((id) => acc().games.find((g) => g.id === id)).filter(Boolean);
  const title = games.length === 1 ? esc(games[0].name) : `${ids.length} games selected`;
  // Local copy so rapid clicks stay consistent while requests are in flight.
  const local = new Map(editableColls().map((c) => [c.id, { c, apps: new Set(c.apps) }]));
  const label = (c) => (c.id === 'favorite' ? '★ Favorites' : c.id === 'hidden' ? 'Hidden (hide in Steam)' : c.name);
  pop.innerHTML = `<div class="ck-head"><b class="ck-title">${title}</b>
      <input type="text" id="ck-q" placeholder="Filter or type a new collection name…" autocomplete="off">
      <button class="ghost" id="ck-done">Done</button></div>
    <div class="ck-grid" id="ck-grid"></div><div id="ck-new"></div>`;
  pop.classList.add('grid'); pop.hidden = false;
  const draw = () => {
    const q = $('#ck-q').value.trim().toLowerCase();
    const grid = $('#ck-grid');
    grid.innerHTML = [...local.values()].map(({ c, apps }) => {
      const n = ids.filter((i) => apps.has(i)).length;
      const st = n === 0 ? 'off' : n === ids.length ? 'on' : 'mixed';
      const dim = q && !label(c).toLowerCase().includes(q) ? 'dim' : '';
      return `<label class="ck ${st} ${dim} ${c.id === 'favorite' ? 'fav' : ''} ${c.id === 'hidden' ? 'hidsys' : ''}" data-c="${esc(c.id)}">
        <input type="checkbox" ${st === 'on' ? 'checked' : ''} data-mixed="${st === 'mixed' ? 1 : ''}">
        <span class="nm" title="${esc(label(c))}">${esc(label(c))}</span>
        ${st === 'mixed' ? `<span class="n">${n}/${ids.length}</span>` : `<span class="n">${apps.size}</span>`}</label>`;
    }).join('');
    grid.querySelectorAll('input[data-mixed="1"]').forEach((i) => (i.indeterminate = true));
    const exact = [...local.values()].some(({ c }) => c.name.toLowerCase() === q);
    $('#ck-new').innerHTML = q && !exact
      ? `<button id="ck-create">+ Create “${esc($('#ck-q').value.trim())}” with ${ids.length === 1 ? 'this game' : `these ${ids.length} games`}</button><span class="muted"> (Enter)</span>` : '';
  };
  const toggle = (cid) => {
    const e = local.get(cid); if (!e) return;
    const allIn = ids.every((i) => e.apps.has(i));
    const add = !allIn;
    ids.forEach((i) => (add ? e.apps.add(i) : e.apps.delete(i)));
    draw();
    const coll = cid === 'hidden' ? { sysId: 'hidden', name: 'Hidden' } : ref(e.c);
    if (add && !SYS.has(cid)) recent.use(cid);
    send([{ op: add ? 'add' : 'remove', coll, appids: ids }], '', { quiet: true });
  };
  const create = () => {
    const name = $('#ck-q').value.trim(); if (!name) return;
    closePop();
    send([{ op: 'create', coll: { name }, appids: ids }], `Created “${name}”`);
  };
  pop.onchange = (e) => { const l = e.target.closest('[data-c]'); if (l) toggle(l.dataset.c); };
  pop.onclick = (e) => {
    if (e.target.id === 'ck-done') closePop();
    if (e.target.id === 'ck-create') create();
  };
  $('#ck-q').oninput = draw;
  $('#ck-q').onkeydown = (e) => {
    if (e.key === 'Escape') closePop();
    if (e.key === 'Enter') {
      const q = e.target.value.trim().toLowerCase(); if (!q) return closePop();
      const hits = [...local.values()].filter(({ c }) => label(c).toLowerCase().includes(q));
      if (hits.length === 1 || hits.some(({ c }) => c.name.toLowerCase() === q)) {
        const h = hits.find(({ c }) => c.name.toLowerCase() === q) || hits[0];
        toggle(h.c.id); e.target.value = ''; draw();
      } else if ($('#ck-create')) create();
    }
  };
  pop._onClose = () => render();
  draw();
  // Position: below the anchor if it fits, otherwise above; keep fully on screen.
  const r = anchor.getBoundingClientRect(), h = pop.offsetHeight, w = pop.offsetWidth;
  const top = r.bottom + 6 + h <= innerHeight - 8 ? r.bottom + 6 : Math.max(8, r.top - 6 - h);
  pop.style.top = `${top}px`;
  pop.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8))}px`;
  $('#ck-q').focus();
}

const editableColls = () => [sysColl('favorite'), sysColl('hidden'), ...userColls().filter((c) => c.editable)];
const target = (c) => (c.newName ? { name: c.newName } : ref(c));
const tname = (c) => c.newName || c.name;

function addTo(ids, anchor) {
  picker(anchor, { title: 'Add to collection…', colls: editableColls(), onPick: (c) => {
    send([{ op: 'add', coll: target(c), appids: ids }], `Added ${ids.length} to “${tname(c)}”`);
  } });
}
function removeFrom(ids, anchor) {
  const s = new Set(ids);
  const colls = acc().collections.filter((c) => c.editable && c.apps.some((a) => s.has(a))).sort(byName);
  picker(anchor, { title: 'Remove from collection…', colls, allowNew: false, counts: (c) => c.apps.filter((a) => s.has(a)).length, onPick: (c) => {
    send([{ op: 'remove', coll: ref(c), appids: ids }], `Removed ${ids.length} from “${c.name}”`);
  } });
}
function moveTo(ids, anchor) {
  const from = collById(view) || sysColl(view);
  picker(anchor, { title: 'Move to collection…', colls: editableColls().filter((c) => c.id !== from.id), onPick: (c) => {
    send([{ op: 'add', coll: target(c), appids: ids }, { op: 'remove', coll: ref(from), appids: ids }], `Moved ${ids.length} to “${tname(c)}”`);
    sel.clear();
  } });
}

// ------------------------------------------------------------ dialogs
function dialog(title, body, buttons) {
  return new Promise((resolve) => {
    $('#dialog').onclick = null;
    $('#dialog').innerHTML = `<h2>${esc(title)}</h2><div class="body">${body}</div><div class="foot">${buttons.map((b, i) => `<button data-b="${i}" class="${b.cls || ''}">${esc(b.label)}</button>`).join('')}</div>`;
    $('#modal').hidden = false;
    const done = (v) => { $('#modal').hidden = true; resolve(v); };
    $('#dialog').querySelector('.foot').onclick = (e) => { const b = e.target.closest('[data-b]'); if (b) done(buttons[+b.dataset.b].value ? buttons[+b.dataset.b].value() : null); };
    $('#modal').onkeydown = (e) => { if (e.key === 'Escape') done(null); if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type === 'text') { const p = buttons.find((b) => b.primary); if (p) done(p.value()); } };
    setTimeout(() => $('#dialog').querySelector('input[type=text]')?.select(), 0);
  });
}
const mirrorNote = () => S.settings.mirror ? `<p>“Keep both accounts the same” is on, so the other account will be made to match this one.</p>` : '';

async function newCollection() {
  const name = await dialog('New collection', `<input type="text" id="nc" style="width:100%" placeholder="Collection name">${mirrorNote()}`,
    [{ label: 'Cancel', cls: 'ghost' }, { label: sel.size ? `Create with ${sel.size} selected` : 'Create', primary: true, value: () => $('#nc').value.trim() }]);
  if (!name) return;
  send([{ op: 'create', coll: { name }, appids: [...sel] }], `Created “${name}”`);
}
async function renameColl(c) {
  const to = await dialog('Rename collection', `<input type="text" id="rn" style="width:100%" value="${esc(c.name)}">${mirrorNote()}`,
    [{ label: 'Cancel', cls: 'ghost' }, { label: 'Rename', primary: true, value: () => $('#rn').value.trim() }]);
  if (!to || to === c.name) return;
  send([{ op: 'rename', coll: ref(c), to }], `Renamed to “${to}”`);
}
async function deleteColl(c) {
  const ok = await dialog(`Delete “${c.name}”?`, `<p>The ${c.apps.length} games stay in your library; only the collection is removed. A backup is saved before the first change of each session.</p>${mirrorNote()}`,
    [{ label: 'Cancel', cls: 'ghost' }, { label: 'Delete', cls: 'danger', value: () => true }]);
  if (ok) { if (view === c.id) view = 'all'; send([{ op: 'delete', coll: ref(c) }], `Deleted “${c.name}”`); }
}

// Ordering: Steam always sorts collections alphabetically, so order is controlled
// by a number prefix on each name. Changing the order renumbers the names.
const PREFIX = /^\s*\d[\d.]*\s*(\)|[·:|-](?=\s)|\.(?=\s)|(?=\s{2}))\s*/;
const STYLES = { '01) ': (n, w) => `${String(n).padStart(w, '0')}) `, '1) ': (n) => `${n}) `, '01 · ': (n, w) => `${String(n).padStart(w, '0')} · `, '': () => '' };
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
const savedStyle = () => { const v = store.get('prefixStyle'); return v !== null && v in STYLES ? v : null; };
const baseName = (n) => n.replace(PREFIX, '');
function namesFor(order, style) {
  const w = Math.max(2, String(order.length).length);
  return order.map((c, i) => ({ c, from: c.name, to: STYLES[style](i + 1, w) + baseName(c.name) }));
}
// Rename ops; if any new name equals a current name, go via temporary names so they never collide.
function renameOps(changes, refOf) {
  const taken = new Set(acc().collections.map((c) => c.name));
  if (!changes.some((x) => taken.has(x.to))) return changes.map((x) => ({ op: 'rename', coll: refOf(x), to: x.to }));
  return [...changes.map((x, i) => ({ op: 'rename', coll: refOf(x), to: `~tmp${i}~ ${x.from}` })),
    ...changes.map((x, i) => ({ op: 'rename', coll: { name: `~tmp${i}~ ${x.from}` }, to: x.to }))];
}
async function applyOrder(order, style) {
  const changes = namesFor(order, style).filter((x) => x.to !== x.from);
  if (!changes.length) return toast('Already in that order');
  await send(renameOps(changes, (x) => ref(x.c)), `Reordered (${changes.length} renamed)`);
  toast('Collections reordered', '', { label: 'Undo', run: () => {
    const back = changes.map((x) => ({ from: x.to, to: x.from }));
    send(renameOps(back, (x) => ({ name: x.from })), 'Order restored');
  } });
}
// Quick moves (sidebar drag, ⋯ menu): use the remembered numbering style, or ask the first time.
function moveColl(id, toIndex) {
  const order = orderable(), from = order.findIndex((c) => c.id === id);
  if (from < 0) return;
  const [item] = order.splice(from, 1);
  order.splice(Math.max(0, Math.min(toIndex, order.length)), 0, item);
  const st = savedStyle();
  st === null ? reorder(order) : applyOrder(order, st);
}
async function moveToPosition(c) {
  const order = orderable(), at = order.findIndex((x) => x.id === c.id) + 1;
  const n = await dialog(`Move “${baseName(c.name)}”`, `<p>New position (1 = top, ${order.length} = bottom):</p><input type="text" id="mp" value="${at}" style="width:100px" inputmode="numeric">`,
    [{ label: 'Cancel', cls: 'ghost' }, { label: 'Move', primary: true, value: () => parseInt($('#mp').value, 10) }]);
  if (n > 0) moveColl(c.id, n - 1);
}

async function reorder(initial) {
  const order = Array.isArray(initial) ? initial : orderable();
  const draw = () => {
    const st = $('#rstyle').value;
    $('#ord').innerHTML = namesFor(order, st).map((x, i) =>
      `<li draggable="true" data-i="${i}"><span class="grip">⋮⋮</span><span>${esc(x.to)}</span><span class="old">${x.to === x.from ? 'unchanged' : 'was: ' + esc(x.from)}</span></li>`).join('');
  };
  const p = dialog('Order collections', `
    <p>Steam sorts collections alphabetically, so the order comes from a number at the start of each name. Drag collections into the order you want and they'll be renumbered (any old number prefix is replaced).</p>
    <p>After you pick a style here, you can also just drag collections in the sidebar or use their ⋯ menu, and they'll be renumbered the same way.</p>
    <div class="field"><span>Style</span><select id="rstyle">${Object.keys(STYLES).map((k) => `<option value="${k}" ${k === (savedStyle() ?? '01) ') ? 'selected' : ''}>${k ? esc(k) + 'Name' : 'No numbers (remove them)'}</option>`).join('')}</select></div>
    <ul class="ord" id="ord"></ul>${mirrorNote()}`,
    [{ label: 'Cancel', cls: 'ghost' }, { label: 'Apply', primary: true, value: () => $('#rstyle').value }]);
  draw();
  $('#rstyle').onchange = draw;
  const ul = $('#ord'); let from = null;
  ul.ondragstart = (e) => { from = +e.target.dataset.i; e.target.classList.add('dragging'); };
  ul.ondragover = (e) => { e.preventDefault(); const li = e.target.closest('li'); if (!li || from === null) return; const to = +li.dataset.i; if (to !== from) { order.splice(to, 0, order.splice(from, 1)[0]); from = to; draw(); ul.children[to]?.classList.add('dragging'); } };
  ul.ondragend = () => { from = null; draw(); };
  const style = await p;
  if (style === null || style === undefined) return;
  store.set('prefixStyle', style);
  applyOrder(order, style);
}

async function copyLayout() {
  const opts = (sel) => S.accounts.map((a) => `<option value="${a.accountId}" ${a.accountId === sel ? 'selected' : ''}>${esc(a.persona)}</option>`).join('');
  const other = S.accounts.find((a) => a.accountId !== cur)?.accountId;
  const r = await dialog('Copy collection layout', `
    <p>Make one account's collections match the other's. Each collection on the "From" account is created or overwritten on the "To" account with the same games (only games that account owns). Dynamic collections aren't copied. The "To" account is backed up first.</p>
    <div class="field"><span>From</span><select id="cf">${opts(cur)}</select></div>
    <div class="field"><span>To</span><select id="ct">${opts(other)}</select></div>
    <label class="line"><input type="checkbox" id="cx"> Also delete collections on the "To" account that the "From" account doesn't have</label>`,
    [{ label: 'Cancel', cls: 'ghost' }, { label: 'Copy layout', primary: true, value: () => ({ from: $('#cf').value, to: $('#ct').value, deleteExtras: $('#cx').checked }) }]);
  if (!r || r.from === r.to) return;
  setBusy(true);
  try { const x = await api('/api/copy-layout', r); S = x.state; render(); toast(x.result.queued ? 'Layout copy queued. It applies when that account logs in' : 'Layout copied'); }
  catch (e) { toast(e.message, 'bad'); }
  setBusy(false);
}

async function backups() {
  const list = await api('/api/backups');
  const rows = list.map((b, i) => `<tr><td>${esc(b.persona)}</td><td class="muted">${new Date(b.takenAt).toLocaleString()}</td><td class="muted">${b.count} collections</td><td><button class="ghost" data-restore="${i}">Restore…</button></td></tr>`).join('');
  dialog('Backups', `<p>A snapshot is saved automatically before the first change each session, and before any copy or restore. They're stored in the <b>backups</b> folder next to this tool.</p>
    ${rows ? `<table class="tbl">${rows}</table>` : '<p>No backups yet.</p>'}`, [{ label: 'Close', cls: 'ghost' }]);
  $('#dialog').onclick = async (e) => {
    const b = e.target.closest('[data-restore]'); if (!b) return;
    const bk = list[+b.dataset.restore];
    $('#modal').hidden = true;
    const r = await dialog('Restore backup', `<p>Restore ${esc(bk.persona)}'s collections from ${new Date(bk.takenAt).toLocaleString()}.</p>
      <div class="field"><span>Onto</span><select id="ra">${S.accounts.map((a) => `<option value="${a.accountId}" ${a.accountId === bk.accountId ? 'selected' : ''}>${esc(a.persona)}</option>`).join('')}</select></div>
      <label class="line"><input type="checkbox" id="rx" checked> Delete collections that weren't in the backup</label>`,
      [{ label: 'Cancel', cls: 'ghost' }, { label: 'Restore', primary: true, value: () => ({ account: $('#ra').value, file: bk.file, deleteExtras: $('#rx').checked }) }]);
    if (!r) return;
    try { const x = await api('/api/restore', r); S = x.state; render(); toast(x.result.queued ? 'Restore queued' : 'Restored'); } catch (err) { toast(err.message, 'bad'); }
  };
}

function activity() {
  dialog('Activity', S.log.length ? S.log.map((l) => `<div class="logline ${l.level || ''}"><time>${new Date(l.at).toLocaleString()}</time>${esc(l.msg)}</div>`).join('') : '<p>Nothing yet.</p>', [{ label: 'Close', cls: 'ghost' }]);
}

// ------------------------------------------------------------ events
$('#accounts').onclick = (e) => { const b = e.target.closest('[data-acc]'); if (!b) return; cur = b.dataset.acc; sel.clear(); view = 'all'; render(); };
$('#mirror').onchange = async (e) => {
  if (e.target.checked) {
    const others = S.accounts.filter((a) => a.accountId !== cur).map((a) => a.persona).join(', ');
    const ok = await dialog('Keep both accounts the same', `<p>${esc(others)} will be made an exact copy of <b>${esc(acc().persona)}</b>'s collections: same names, order and games (only games it owns). Collections it has that ${esc(acc().persona)} doesn't will be deleted. A backup is saved first.</p><p>After that, every change you make on either account is copied to the other.</p>`,
      [{ label: 'Cancel', cls: 'ghost' }, { label: `Copy ${acc().persona} to ${others}`, primary: true, value: () => true }]);
    if (!ok) { e.target.checked = false; return; }
  }
  setBusy(true);
  const x = await api('/api/settings', { mirror: e.target.checked, from: cur }).finally(() => setBusy(false)); S = x.state; render();
  toast(e.target.checked ? 'Changes now apply to both accounts' : 'Changes now apply to the selected account only'); };
$('#search').oninput = () => renderList();
$('#type').onchange = () => { store.set('type', $('#type').value); renderSide(); renderList(); };
$('#sort').onchange = () => { store.set('sort', $('#sort').value); renderList(); };
for (const k of ['type', 'sort']) { const v = store.get(k); if (v && [...$('#' + k).options].some((o) => o.value === v)) $('#' + k).value = v; }
$('#btn-new').onclick = newCollection;
$('#btn-reorder').onclick = reorder;
$('#btn-copy').onclick = copyLayout;
$('#btn-backups').onclick = backups;
$('#btn-log').onclick = activity;
$('#banner').onclick = async (e) => {
  if (e.target.id === 'clear-pending') { const x = await api('/api/pending/clear', { account: cur }); S = x.state; render(); }
  if (e.target.id === 'restart-steam') { e.target.disabled = true; e.target.textContent = 'Restarting…'; await api('/api/restart-steam', {}).catch((err) => toast(err.message, 'bad')); toast('Steam is restarting. This page updates when it is back'); }
};

document.querySelector('.side').onclick = (e) => {
  const more = e.target.closest('[data-more]');
  if (more) { e.stopPropagation(); const r = more.getBoundingClientRect(); return viewMenu(more.dataset.more, r.left, r.bottom + 4); }
  const row = e.target.closest('[data-view]');
  if (row) { view = row.dataset.view; lastIdx = null; $('#list').scrollTop = 0; render(); }
};

$('#list').onclick = (e) => {
  const row = e.target.closest('.row'); if (!row) return;
  const id = +row.dataset.id, i = +row.dataset.i;
  const rm = e.target.closest('[data-rm]');
  if (rm) { const c = acc().collections.find((c) => c.id === rm.dataset.rm); const g = shown[i];
    return send([{ op: 'remove', coll: ref(c), appids: [id] }], `Removed “${g.name}” from “${c.name}”`); }
  if (e.target.closest('[data-store]')) return openSteam(`steam://store/${id}`);
  if (e.target.closest('[data-hide]')) return setHidden(sel.has(id) && sel.size > 1 ? [...sel] : [id], !hiddenSet().has(id));
  if (e.target.closest('[data-add]')) return checklist(e.target, sel.has(id) && sel.size > 1 ? [...sel] : [id]);
  if (e.target.tagName === 'INPUT') e.preventDefault();
  if (e.shiftKey && lastIdx !== null) {
    const [a, b] = [Math.min(lastIdx, i), Math.max(lastIdx, i)];
    const on = !sel.has(id) || sel.has(shown[lastIdx].id);
    for (let k = a; k <= b; k++) on ? sel.add(shown[k].id) : sel.delete(shown[k].id);
  } else sel.has(id) ? sel.delete(id) : sel.add(id);
  lastIdx = i;
  renderList(); renderBulk();
};
$('#selall').onchange = (e) => { shown.forEach((g) => (e.target.checked ? sel.add(g.id) : sel.delete(g.id))); renderList(); renderBulk(); };

// drag games onto a sidebar collection
let dragIds = null;
$('#list').ondragstart = (e) => {
  const row = e.target.closest('.row'); if (!row) return;
  const id = +row.dataset.id;
  dragIds = sel.has(id) ? [...sel] : [id];
  e.dataTransfer.setData('text/plain', dragIds.join(','));
  e.dataTransfer.effectAllowed = 'copyMove';
};
const side = document.querySelector('.side');
let dragColl = null;
const clearMarks = () => side.querySelectorAll('.drop,.ins-before,.ins-after').forEach((x) => x.classList.remove('drop', 'ins-before', 'ins-after'));
side.ondragstart = (e) => {
  const r = e.target.closest('[data-coll]'); if (!r) return;
  dragColl = r.dataset.coll; e.dataTransfer.setData('text/plain', dragColl); e.dataTransfer.effectAllowed = 'move';
};
side.ondragover = (e) => {
  if (dragColl) {
    const r = e.target.closest('[data-coll]'); if (!r) return;
    e.preventDefault(); clearMarks();
    if (r.dataset.coll === dragColl) return;
    const b = r.getBoundingClientRect();
    r.classList.add(e.clientY < b.top + b.height / 2 ? 'ins-before' : 'ins-after');
    return;
  }
  const r = e.target.closest('[data-drop]'); if (!r || !dragIds) return;
  const c = collById(r.dataset.drop) || (SYS.has(r.dataset.drop) && sysColl(r.dataset.drop));
  if (!c || !c.editable) return;
  e.preventDefault();
  side.querySelectorAll('.drop').forEach((x) => x !== r && x.classList.remove('drop')); r.classList.add('drop');
};
side.ondragleave = (e) => e.target.closest?.('[data-drop]')?.classList.remove('drop');
side.ondrop = (e) => {
  e.preventDefault();
  if (dragColl) {
    const r = e.target.closest('[data-coll]'); const id = dragColl; dragColl = null;
    const before = r?.classList.contains('ins-before'); clearMarks();
    if (!r || r.dataset.coll === id) return;
    const order = orderable().filter((c) => c.id !== id);
    let at = order.findIndex((c) => c.id === r.dataset.coll); if (!before) at++;
    return moveColl(id, at);
  }
  clearMarks();
  const r = e.target.closest('[data-drop]'); if (!r || !dragIds) return;
  const c = collById(r.dataset.drop) || sysColl(r.dataset.drop);
  send([{ op: 'add', coll: ref(c), appids: dragIds }], `Added ${dragIds.length} to “${c.name}”`);
  dragIds = null;
};
document.ondragend = () => { dragIds = null; dragColl = null; clearMarks(); };

$('#bulk-add').onclick = (e) => checklist(e.currentTarget, [...sel]);
$('#bulk-move').onclick = (e) => moveTo([...sel], e.currentTarget);
$('#bulk-out').onclick = () => { const c = collById(view) || sysColl(view); const ids = [...sel]; sel.clear();
  send([{ op: 'remove', coll: ref(c), appids: ids }], `Removed ${ids.length} from “${c.name}”`); };
function setHidden(ids, hide) {
  const hid = hiddenSet();
  ids = ids.filter((i) => hid.has(i) !== hide);
  if (!ids.length) return;
  const one = ids.length === 1 ? `“${acc().games.find((g) => g.id === ids[0])?.name}”` : `${ids.length} games`;
  if (hide && !showHidden() && view !== 'hidden') ids.forEach((i) => sel.delete(i));
  send([{ op: hide ? 'add' : 'remove', coll: { sysId: 'hidden', name: 'Hidden' }, appids: ids }], hide ? `Hid ${one} in Steam` : `Unhid ${one}`);
}
$('#bulk-hide').onclick = () => setHidden([...sel], true);
$('#bulk-unhide').onclick = () => setHidden([...sel], false);
$('#showhidden').onchange = () => { renderSide(); renderList(); };
$('#bulk-clear').onclick = () => { sel.clear(); render(); };

document.addEventListener('mousedown', (e) => { if (!$('#pop').hidden && !e.target.closest('#pop')) closePop(); });
document.addEventListener('keydown', (e) => {
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && document.activeElement.type !== 'checkbox';
  if (!$('#modal').hidden) return;
  if (e.key === 'Escape') { if (!$('#pop').hidden) closePop(); else if (sel.size) { sel.clear(); render(); } else if (typing) document.activeElement.blur(); }
  if (typing) return;
  if (e.key === '/') { e.preventDefault(); $('#search').focus(); }
  if ((e.ctrlKey || e.metaKey) && e.key === 'a') { e.preventDefault(); shown.forEach((g) => sel.add(g.id)); render(); }
});

// ------------------------------------------------------------ right-click menus
const ctx = $('#ctx');
const at = (x, y) => ({ getBoundingClientRect: () => ({ left: x, right: x, top: y, bottom: y, width: 0, height: 0 }) });
// items: { label, icon, hint, run, bad, disabled, checked } | '-' | { header }
function ctxMenu(x, y, items) {
  closePop();
  items = items.filter(Boolean);
  while (items[items.length - 1] === '-') items.pop();
  ctx.innerHTML = items.map((it, i) => it === '-' ? '<div class="sep"></div>'
    : it.header ? `<div class="hdr" title="${esc(it.header)}">${esc(it.header)}</div>`
    : `<div class="mi ${it.bad ? 'bad' : ''} ${it.disabled ? 'dis' : ''}" data-i="${i}"><span class="ic">${it.checked ? '✓' : it.icon || ''}</span><span class="lb">${esc(it.label)}</span>${it.hint ? `<span class="hint">${esc(it.hint)}</span>` : ''}</div>`).join('');
  ctx.hidden = false; ctx.classList.remove('in'); void ctx.offsetWidth; ctx.classList.add('in');
  const w = ctx.offsetWidth, h = ctx.offsetHeight;
  ctx.style.left = `${Math.max(6, Math.min(x, innerWidth - w - 6))}px`;
  ctx.style.top = `${y + h > innerHeight - 6 ? Math.max(6, y - h) : y}px`;
  let hl = -1;
  const opts = [...ctx.querySelectorAll('.mi:not(.dis)')];
  const mark = () => opts.forEach((o, k) => o.classList.toggle('hl', k === hl));
  ctx.onmousemove = (e) => { const m = e.target.closest('.mi:not(.dis)'); hl = opts.indexOf(m); mark(); };
  ctx.onclick = (e) => { const m = e.target.closest('[data-i]'); if (!m) return; const it = items[+m.dataset.i]; if (it.disabled) return; closeCtx(); it.run(); };
  ctx._key = (e) => {
    if (e.key === 'ArrowDown') { hl = (hl + 1) % opts.length; mark(); }
    else if (e.key === 'ArrowUp') { hl = (hl - 1 + opts.length) % opts.length; mark(); }
    else if (e.key === 'Enter' && opts[hl]) opts[hl].click();
    else if (e.key !== 'Escape') return;
    else closeCtx();
    e.preventDefault(); e.stopPropagation();
  };
}
function closeCtx() { ctx.hidden = true; ctx._key = null; }
const ctxOpen = () => !ctx.hidden;

// Open something in the Steam client (via the tool, so the browser doesn't ask each time).
const openSteam = (url) => api('/api/open', { url }).catch((e) => toast(e.message, 'bad'));
// Non-Steam games are launched by a 64-bit game id built from their app id.
const runId = (g) => (isShortcut(g) ? ((BigInt(g.id) << 32n) | 0x02000000n).toString() : String(g.id));

// Collections you used most recently, offered directly in the right-click menu.
const recent = {
  get: () => { try { return JSON.parse(store.get('recentColls') || '[]'); } catch { return []; } },
  use: (id) => store.set('recentColls', JSON.stringify([id, ...recent.get().filter((x) => x !== id)].slice(0, 5))),
};
const copyText = (t) => navigator.clipboard.writeText(t).then(() => toast('Copied'), () => toast("Couldn't copy", 'bad'));
const selectIds = (ids) => { ids.forEach((a) => sel.add(a)); render(); };

function gameMenu(x, y, id) {
  if (!sel.has(id)) { sel.clear(); sel.add(id); lastIdx = shown.findIndex((g) => g.id === id); renderList(); renderBulk(); }
  const ids = [...sel], one = ids.length === 1, g = acc().games.find((x) => x.id === id);
  const names = ids.map((i) => acc().games.find((x) => x.id === i)?.name).filter(Boolean);
  const hid = hiddenSet(), fav = new Set(sysColl('favorite').apps);
  const allFav = ids.every((i) => fav.has(i)), allHid = ids.every((i) => hid.has(i));
  const here = view !== 'all' && view !== 'uncat' ? collById(view) || sysColl(view) : null;
  const inColl = here && here.editable && !SYS.has(here.id);
  const quick = recent.get().map(collById).filter((c) => c && c.editable && !c.system && c.id !== here?.id).slice(0, 4);
  const toggleIn = (c) => {
    const all = ids.every((i) => c.apps.includes(i));
    if (!all) recent.use(c.id);
    send([{ op: all ? 'remove' : 'add', coll: ref(c), appids: ids }], all ? `Removed ${one ? `“${g.name}”` : ids.length} from “${c.name}”` : `Added ${one ? `“${g.name}”` : ids.length} to “${c.name}”`);
  };
  ctxMenu(x, y, [
    { header: one ? g.name : `${ids.length} games selected` },
    ...(one ? [
      { icon: '▶', label: 'Play', run: () => openSteam(`steam://rungameid/${runId(g)}`) },
      { icon: '◫', label: 'Show in Steam library', run: () => openSteam(`steam://nav/games/details/${g.id}`) },
      !isShortcut(g) && { icon: '⌂', label: 'Store page', run: () => openSteam(`steam://store/${g.id}`) },
      '-'] : []),
    { icon: '☰', label: 'Collections…', hint: 'dbl-click', run: () => checklist(at(x, y), ids) },
    ...quick.map((c) => ({ checked: ids.every((i) => c.apps.includes(i)), label: c.name, run: () => toggleIn(c) })),
    inColl && { icon: '⇄', label: 'Move to…', run: () => moveTo(ids, at(x, y)) },
    inColl && { icon: '−', label: `Remove from “${here.name}”`, run: () => { sel.clear(); send([{ op: 'remove', coll: ref(here), appids: ids }], `Removed ${ids.length} from “${here.name}”`); } },
    '-',
    { icon: '★', label: allFav ? 'Remove from Favorites' : 'Add to Favorites', run: () => send([{ op: allFav ? 'remove' : 'add', coll: { sysId: 'favorite', name: 'Favorites' }, appids: ids }], allFav ? 'Removed from Favorites' : 'Added to Favorites') },
    { icon: allHid ? '◉' : '◌', label: allHid ? 'Unhide' : 'Hide in Steam', run: () => setHidden(ids, !allHid) },
    '-',
    { icon: '⧉', label: one ? 'Copy name' : `Copy ${ids.length} names`, run: () => copyText(names.join('\n')) },
    { icon: '▦', label: 'Select all shown', hint: 'Ctrl+A', run: () => selectIds(shown.map((g) => g.id)) },
    sel.size > 1 && { icon: '✕', label: 'Clear selection', hint: 'Esc', run: () => { sel.clear(); render(); } },
  ]);
}

// Menu for a sidebar entry (view or collection), also used by its ⋯ button.
function viewMenu(v, x, y) {
  const open = { icon: '→', label: 'Open', run: () => { view = v; lastIdx = null; $('#list').scrollTop = 0; render(); } };
  if (v === 'all' || v === 'uncat') {
    return ctxMenu(x, y, [open, { icon: '▦', label: 'Select all shown games', run: () => { view = v; render(); selectIds(shown.map((g) => g.id)); } }]);
  }
  const c = collById(v) || sysColl(v);
  const selAll = { icon: '▦', label: `Select its ${c.apps.length} games`, run: () => selectIds(c.apps) };
  const addSel = sel.size && c.editable && { icon: '+', label: `Add ${sel.size} selected game${sel.size > 1 ? 's' : ''} here`, run: () => { if (!SYS.has(c.id)) recent.use(c.id); send([{ op: 'add', coll: ref(c), appids: [...sel] }], `Added ${sel.size} to “${c.name}”`); } };
  if (SYS.has(v) || c.system) return ctxMenu(x, y, [{ header: c.id === 'favorite' ? '★ Favorites' : c.name }, open, selAll, addSel]);
  const order = orderable(), pos = order.findIndex((x) => x.id === c.id), last = order.length - 1;
  ctxMenu(x, y, [
    { header: c.name },
    open, addSel, selAll,
    '-',
    pos > 0 && { icon: '⇈', label: 'Move to top', run: () => moveColl(c.id, 0) },
    pos > 0 && { icon: '↑', label: 'Move up', run: () => moveColl(c.id, pos - 1) },
    pos < last && { icon: '↓', label: 'Move down', run: () => moveColl(c.id, pos + 1) },
    pos < last && { icon: '⇊', label: 'Move to bottom', run: () => moveColl(c.id, last) },
    { icon: '#', label: 'Move to position…', run: () => moveToPosition(c) },
    '-',
    { icon: '✎', label: 'Rename…', run: () => renameColl(c) },
    { icon: '⧉', label: 'Copy name', run: () => copyText(c.name) },
    { icon: '🗑', label: 'Delete…', bad: true, run: () => deleteColl(c) },
  ]);
}

document.addEventListener('contextmenu', (e) => {
  // keep the normal menu (copy/paste) in text boxes
  if (e.target.closest('input[type=text], input[type=search], textarea')) return;
  e.preventDefault();
  if (!$('#modal').hidden) return;
  const chip = e.target.closest('.chip[data-c]'), row = e.target.closest('#list .row'), side = e.target.closest('.side [data-view]');
  if (chip && row) {
    const c = acc().collections.find((x) => x.id === chip.dataset.c), g = acc().games.find((x) => x.id === +row.dataset.id);
    if (!c) return;
    return ctxMenu(e.clientX, e.clientY, [{ header: c.id === 'favorite' ? '★ Favorites' : c.name },
      { icon: '→', label: 'Open collection', run: () => { view = c.id; render(); } },
      c.editable && { icon: '−', label: `Remove “${g.name}” from it`, run: () => send([{ op: 'remove', coll: ref(c), appids: [g.id] }], `Removed “${g.name}” from “${c.name}”`) }]);
  }
  if (row) return gameMenu(e.clientX, e.clientY, +row.dataset.id);
  if (side) return viewMenu(side.dataset.view, e.clientX, e.clientY);
  closeCtx();
});
document.addEventListener('mousedown', (e) => { if (ctxOpen() && !e.target.closest('#ctx')) closeCtx(); }, true);
document.addEventListener('keydown', (e) => { if (ctxOpen() && ctx._key) ctx._key(e); }, true);
addEventListener('blur', closeCtx);
addEventListener('resize', closeCtx);
document.addEventListener('scroll', closeCtx, true);
$('#list').ondblclick = (e) => {
  const row = e.target.closest('.row'); if (!row || e.target.closest('button, input')) return;
  const id = +row.dataset.id;
  checklist(at(e.clientX, e.clientY), sel.has(id) && sel.size > 1 ? [...sel] : [id]);
};

// Tell the tool the window is still open (it quits a while after it's closed).
setInterval(() => api('/api/ping', {}).catch(() => {}), 20000);

// keep in sync with Steam (and with changes made in the Steam client itself)
setInterval(() => { if (!busy && document.visibilityState === 'visible' && $('#pop').hidden && !ctxOpen() && $('#modal').hidden && !dragIds && !dragColl) load().catch(() => {}); }, 5000);
load().catch((e) => toast(`Can't reach the tool: ${e.message}`, 'bad'));
