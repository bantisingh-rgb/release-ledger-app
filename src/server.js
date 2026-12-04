'use strict';

const path = require('path');
const { execFile } = require('child_process');
const express = require('express');
const { SCHEMA, COLLECTIONS, UUID_RE, HttpError, isCollection, validate, ticketId, ticketUrl } = require('./schema');
const { ROOT, DEFAULT_JSON, DOCKER_PG, loadConfig, saveConfig, buildConfig, createStore } = require('./config');
const { parseLedgerText, loadLedgerFile, toFlat, toNested, countRows } = require('./import');
const { GitSync, checkCommit, groupTarget, completeRepo, normUrl } = require('./sync');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 4310;
const DEFAULT_SEED = path.resolve(ROOT, '..', '..', '.kiro', 'tasks', 'release_ledger.data.js');

let store = null;
let storeError = null;
const sync = new GitSync(() => store, { minutes: Number(process.env.SYNC_MINUTES) || 5 });
const resync = () => sync.reload().catch(e => console.error(`[sync] ${e.message}`));

const app = express();
app.disable('x-powered-by');

// Only answer requests addressed to this server, so a web page using DNS rebinding cannot drive the API.
const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `${HOST}:${PORT}`]);
app.use((req, res, next) => (allowedHosts.has(req.headers.host) ? next() : res.status(403).json({ error: 'Forbidden host' })));

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(ROOT, 'public')));

const a = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

const needStore = () => {
  if (!store) throw new HttpError(409, storeError ? `Storage is not available: ${storeError}` : 'Choose a storage first');
  return store;
};

const checkColl = c => {
  if (!isCollection(c)) throw new HttpError(404, `Unknown collection: ${c}`);
  return c;
};

const checkId = (id, what = 'id') => {
  if (!UUID_RE.test(String(id ?? ''))) throw new HttpError(400, `Invalid ${what}`);
  return id;
};

// Repo rows: one per URL; name comes from the URL and the local clone is detected when no path is given.
async function repoValue(s, value, old) {
  const url = value.url ?? old?.url;
  const dup = (await s.list('repos')).find(r => r.id !== old?.id && normUrl(r.url) === normUrl(url));
  if (dup) throw new HttpError(400, 'Check the highlighted fields', { url: 'This repo is already added' });
  return completeRepo(value, old);
}

const mustValidate = (c, body, opts) => {
  const r = validate(c, body, opts);
  if (!r.ok) throw new HttpError(400, 'Check the highlighted fields', r.errors);
  return r.value;
};

app.get('/api/status', (req, res) => {
  const { password, ...docker } = DOCKER_PG;
  res.json({
    configured: !!store,
    storage: store ? store.describe() : null,
    error: storeError,
    defaults: { jsonPath: DEFAULT_JSON, seedPath: DEFAULT_SEED, docker },
  });
});

app.get('/api/schema', (req, res) => res.json({ schema: SCHEMA, collections: COLLECTIONS }));

// Open (or switch to) a storage, optionally import the ledger file into it, then remember the choice.
app.post('/api/setup', a(async (req, res) => {
  const cfg = buildConfig(req.body);
  const next = createStore(cfg);
  let imported = null;
  try {
    await next.init();
    if (req.body.importSeed) {
      const flat = toFlat(await loadLedgerFile(String(req.body.seedPath ?? '').trim() || DEFAULT_SEED));
      await next.replaceAll(flat);
      imported = countRows(flat);
    }
  } catch (e) {
    await next.close().catch(() => {});
    throw e instanceof HttpError ? e : new HttpError(400, `Cannot open storage: ${e.message}`);
  }
  await saveConfig(cfg);
  const old = store;
  store = next;
  storeError = null;
  if (old) await old.close().catch(() => {});
  resync();
  res.json({ ok: true, storage: store.describe(), imported });
}));

app.get('/api/sync', (req, res) => res.json(sync.status()));

// Starts a sync in the background (all repos, or body.repoId); progress is read from GET /api/sync.
app.post('/api/sync', a(async (req, res) => {
  needStore();
  const id = req.body?.repoId;
  if (id) checkId(id, 'repoId');
  sync.run({ fetch: true, repoIds: id ? [id] : null }).catch(e => console.error(`[sync] ${e.message}`));
  res.status(202).json({ ok: true });
}));

app.post('/api/docker/up', a(async (req, res) => {
  const out = await new Promise(resolve => {
    execFile('docker', ['compose', 'up', '-d', '--wait'], { cwd: ROOT, timeout: 180000, windowsHide: true },
      (err, stdout, stderr) => resolve({ err, text: `${stdout}${stderr}`.trim() }));
  });
  if (out.err) {
    const msg = out.err.code === 'ENOENT' ? 'Docker was not found on PATH. Install or start Docker Desktop.' : out.text || out.err.message;
    throw new HttpError(500, msg);
  }
  res.json({ ok: true, output: out.text });
}));

// Replaces all data with the given ledger: body { text } (file contents) or { path } (file on this machine).
app.post('/api/import', a(async (req, res) => {
  const s = needStore();
  const { text, path: file } = req.body || {};
  const ledger = text ? parseLedgerText(text) : await loadLedgerFile(String(file ?? '').trim() || DEFAULT_SEED);
  const flat = toFlat(ledger);
  await s.replaceAll(flat);
  res.json({ ok: true, imported: countRows(flat) });
}));

app.get('/api/export', a(async (req, res) => {
  const nested = toNested(await needStore().exportAll());
  res.attachment('release_ledger.json').type('application/json').send(JSON.stringify(nested, null, 2));
}));

app.get('/api/export.js', a(async (req, res) => {
  const nested = toNested(await needStore().exportAll());
  res.attachment('release_ledger.data.js').type('application/javascript')
    .send(`window.LEDGER = ${JSON.stringify(nested, null, 2)};\n`);
}));

// Moves branches (their commits and merges come along) into one item. The target item gets the source items'
// tickets; source items left with no branch are removed when removeEmpty is set.
// ponytail: not one transaction; a failure halfway leaves the branches moved so far in the new item (nothing is lost).
async function moveBranches(s, ids, itemId, removeEmpty) {
  const target = await s.get('items', itemId);
  if (!target) throw new HttpError(404, 'Item not found');
  const sources = new Set();
  for (const id of ids) {
    const b = await s.get('branches', id);
    if (!b) throw new HttpError(404, 'Branch not found');
    if (b.item_id === itemId) continue;
    sources.add(b.item_id);
    await s.update('branches', id, { item_id: itemId });
  }
  // Tickets merge by id; a line with a link wins over the same id without one.
  const tickets = new Map((target.tickets || []).map(t => [ticketId(t), t]));
  const before = JSON.stringify([...tickets.values()]);
  let removed = 0;
  for (const src of sources) {
    const item = await s.get('items', src);
    for (const t of item?.tickets || []) {
      if (!tickets.has(ticketId(t)) || (ticketUrl(t) && !ticketUrl(tickets.get(ticketId(t))))) tickets.set(ticketId(t), t);
    }
    if (removeEmpty && item && !(await s.list('branches', src)).length) {
      await s.remove('items', src);
      removed++;
    }
  }
  if (JSON.stringify([...tickets.values()]) !== before) await s.update('items', itemId, { tickets: [...tickets.values()] });
  return removed;
}

// Checks one commit against its repo's target branches now (body.target = only that one) and updates its status.
app.post('/api/commits/:id/check', a(async (req, res) => {
  const s = needStore();
  const id = checkId(req.params.id);
  const target = req.body?.target == null || req.body.target === '' ? null : String(req.body.target);
  if (target !== null && !/^(?!-)(?!.*\.\.)[\w./-]{1,200}$/.test(target)) throw new HttpError(400, 'Invalid target branch');
  try {
    res.json({ ok: true, ...(await checkCommit(s, id, target)) });
  } catch (e) {
    throw e.status ? new HttpError(e.status, e.message) : e;
  }
}));

app.post('/api/branches/move', a(async (req, res) => {
  const s = needStore();
  const itemId = checkId(req.body?.itemId, 'itemId');
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!ids.length || ids.length > 500) throw new HttpError(400, 'Send 1 to 500 branch ids');
  ids.forEach(id => checkId(id, 'branch id'));
  const removed = await moveBranches(s, ids, itemId, !!req.body.removeEmpty);
  res.json({ ok: true, moved: ids.length, removed });
}));

// Groups the branches the git sync gave an item each ("Added by git sync") into related items, with the
// same rules the sync uses for new branches. Items you created or edited by hand are never removed.
app.post('/api/items/autogroup', a(async (req, res) => {
  const s = needStore();
  const [items, branches] = await Promise.all([s.list('items'), s.list('branches')]);
  const auto = new Set(items.filter(it => it.summary === 'Added by git sync').map(it => it.id));
  const live = new Set(items.map(it => it.id));
  let moved = 0;
  let removed = 0;
  for (const b of branches.filter(x => auto.has(x.item_id) && live.has(x.item_id))) {
    const target = groupTarget(b, branches, items, b.item_id, live);
    if (!target) continue;
    const from = b.item_id;
    const gone = await moveBranches(s, [b.id], target, true);
    b.item_id = target;
    moved++;
    if (gone) { live.delete(from); removed += gone; }
  }
  res.json({ ok: true, moved, removed });
}));

app.get('/api/:coll', a(async (req, res) => {
  const c = checkColl(req.params.coll);
  const parentId = req.query.parentId ? checkId(req.query.parentId, 'parentId') : null;
  res.json(await needStore().list(c, parentId));
}));

app.post('/api/:coll', a(async (req, res) => {
  const c = checkColl(req.params.coll);
  const s = needStore();
  let value = mustValidate(c, req.body);
  const parentId = SCHEMA[c].parent ? checkId(req.body.parentId, 'parentId') : null;
  if (c === 'repos') value = await repoValue(s, value);
  const row = await s.create(c, value, parentId);
  if (c === 'repos') resync();
  res.status(201).json(row);
}));

app.get('/api/:coll/:id', a(async (req, res) => {
  const c = checkColl(req.params.coll);
  const row = await needStore().get(c, checkId(req.params.id));
  if (!row) throw new HttpError(404, `${SCHEMA[c].label} not found`);
  res.json(row);
}));

app.put('/api/:coll/:id', a(async (req, res) => {
  const c = checkColl(req.params.coll);
  const s = needStore();
  const id = checkId(req.params.id);
  let value = mustValidate(c, req.body, { partial: true });
  if (c === 'repos') {
    const old = await s.get(c, id);
    if (!old) throw new HttpError(404, 'Repo not found');
    value = await repoValue(s, value, old);
  }
  const row = await s.update(c, id, value);
  if (!row) throw new HttpError(404, `${SCHEMA[c].label} not found`);
  if (c === 'repos') resync();
  res.json(row);
}));

app.delete('/api/:coll/:id', a(async (req, res) => {
  const c = checkColl(req.params.coll);
  if (!(await needStore().remove(c, checkId(req.params.id)))) throw new HttpError(404, `${SCHEMA[c].label} not found`);
  if (c === 'repos') resync();
  res.json({ ok: true });
}));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large (max 2 MB)' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Request body is not valid JSON' });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, fields: err.details });
  console.error(err);
  res.status(500).json({ error: `Server error: ${err.message}` });
});

async function boot() {
  try {
    const cfg = loadConfig();
    if (cfg) {
      const s = createStore(cfg);
      await s.init();
      store = s;
      resync();
    }
  } catch (e) {
    storeError = e.message;
    console.error(`[storage] ${e.message}`);
  }
  const server = app.listen(PORT, HOST, () => {
    console.log(`Release ledger: http://${HOST}:${PORT}  (storage: ${store ? store.describe().type : 'not chosen yet'})`);
  });
  const stop = async () => {
    sync.stop();
    server.close();
    if (store) await store.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

boot();
