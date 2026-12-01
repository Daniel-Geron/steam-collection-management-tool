// Pure in-memory version of the same operations, used to show what an
// account's collections WILL look like once its queued changes are applied.

const SYS = new Set(['favorite', 'hidden']);

export function refFor(coll) {
  return SYS.has(coll.id) ? { sysId: coll.id, name: coll.name } : { id: coll.id, name: coll.name };
}

// Strip the account-specific id so the op can be replayed on another account.
export function portable(op) {
  const o = structuredClone(op);
  if (o.coll) o.coll = o.coll.sysId ? { sysId: o.coll.sysId, name: o.coll.name } : { name: o.coll.name };
  return o;
}

function find(colls, ref) {
  if (!ref) return null;
  if (ref.id) { const c = colls.find((c) => c.id === ref.id); if (c) return c; }
  if (ref.sysId) return colls.find((c) => c.id === ref.sysId) || null;
  return colls.find((c) => c.name === ref.name) || null;
}

let tmp = 0;
export function simulate(collections, ops, owned /* Set|null */) {
  const colls = structuredClone(collections);
  const own = (ids) => (owned ? ids.filter((i) => owned.has(i)) : ids);
  for (const op of ops) {
    let c = find(colls, op.coll);
    if ((op.op === 'add' || op.op === 'create' || op.op === 'set') && !c) {
      if (op.coll?.sysId) continue;
      c = { id: `pending-${++tmp}`, name: op.coll.name, dynamic: false, editable: true, apps: [], pending: true };
      colls.push(c);
    }
    if (!c) continue;
    if (c.dynamic && ['add', 'remove', 'set', 'create'].includes(op.op)) continue;
    switch (op.op) {
      case 'add': case 'create': c.apps = [...new Set([...c.apps, ...own(op.appids || [])])]; break;
      case 'remove': { const s = new Set(op.appids); c.apps = c.apps.filter((a) => !s.has(a)); break; }
      case 'set': c.apps = [...new Set(own(op.appids || []))]; break;
      case 'rename': if (!c.id || !SYS.has(c.id)) c.name = op.to; break;
      case 'delete': if (!SYS.has(c.id)) colls.splice(colls.indexOf(c), 1); break;
    }
  }
  return colls;
}

// Steam's built-in lists (Uncategorized, Soundtracks = "type-music", …) can't be saved or renamed.
export const isSystem = (c) => !!c.system || c.id === 'uncategorized' || String(c.id).startsWith('type-');
const usable = (c) => !c.dynamic && !isSystem(c);
const key = (c) => (SYS.has(c.id) ? `sys:${c.id}` : `n:${c.name}`);
const sameSet = (set, arr) => set.size === new Set(arr).size && arr.every((a) => set.has(a));

// Ops that make `dst` match `src` exactly (same collections, names and games).
// - games the destination doesn't own are left out
// - games in a destination collection that the SOURCE account doesn't own are kept
//   (the source can't see them, so it has no opinion about them)
// - with deleteExtras, destination collections the source doesn't have are deleted
// Dynamic collections and Steam's built-in lists (Uncategorized, Soundtracks…) are skipped.
export function syncOps(src, srcOwned, dst, dstOwned, { deleteExtras = true } = {}) {
  const ops = [];
  const dmap = new Map();
  for (const d of dst.filter(usable)) if (!dmap.has(key(d))) dmap.set(key(d), d);
  const srcKeys = new Set();
  for (const c of src.filter(usable)) {
    srcKeys.add(key(c));
    const d = dmap.get(key(c));
    const want = new Set(c.apps.filter((a) => !dstOwned || dstOwned.has(a)));
    if (d && srcOwned) for (const a of d.apps) if (!srcOwned.has(a)) want.add(a);
    if (d && sameSet(want, d.apps)) continue;
    const coll = SYS.has(c.id) ? { sysId: c.id, name: c.name } : d ? { id: d.id, name: c.name } : { name: c.name };
    ops.push({ op: 'set', coll, appids: [...want] });
  }
  if (deleteExtras) {
    for (const d of dst.filter(usable)) {
      if (SYS.has(d.id) || srcKeys.has(key(d))) continue;
      ops.push({ op: 'delete', coll: { id: d.id, name: d.name } });
    }
  }
  return ops;
}

// Ops that make `target` match `source` (used for restoring backups).
export function layoutOps(source, target, { deleteExtras }) {
  const ops = [];
  const srcStatic = source.filter(usable);
  for (const c of srcStatic) ops.push({ op: 'set', coll: SYS.has(c.id) ? { sysId: c.id, name: c.name } : { name: c.name }, appids: c.apps });
  if (deleteExtras) {
    const names = new Set(srcStatic.map((c) => c.name));
    for (const t of target) {
      if (SYS.has(t.id) || !usable(t) || names.has(t.name)) continue;
      ops.push({ op: 'delete', coll: { name: t.name } });
    }
  }
  return ops;
}
