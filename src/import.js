'use strict';

const fsp = require('fs').promises;
const { randomUUID } = require('crypto');
const { COLLECTIONS, HttpError, validate, ticketId, ticketUrl } = require('./schema');
const { normUrl } = require('./sync');

// Converts between the nested ledger used by .kiro/tasks/release_ledger.html (window.LEDGER = {...})
// and the flat rows the stores keep. Not carried over: guides, item.copy, ticketLinks, cherryPicks, todo.link.

// The data.js file is plain JSON assigned to window.LEDGER, so it is parsed, never executed.
function parseLedgerText(text) {
  const src = String(text ?? '').trim();
  let json = src;
  if (!src.startsWith('{')) {
    const m = /window\.LEDGER\s*=\s*/.exec(src);
    const end = src.lastIndexOf('}');
    if (!m || end < m.index) throw new HttpError(400, 'Not a ledger file: expected JSON or "window.LEDGER = {...};"');
    json = src.slice(m.index + m[0].length, end + 1);
  }
  let ledger;
  try {
    ledger = JSON.parse(json);
  } catch (e) {
    throw new HttpError(400, `Ledger is not valid JSON: ${e.message}`);
  }
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.items)) {
    throw new HttpError(400, 'Ledger has no "items" array');
  }
  return ledger;
}

async function loadLedgerFile(file) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (e) {
    throw new HttpError(400, `Cannot read ${file}: ${e.code || e.message}`);
  }
  return parseLedgerText(text);
}

const arr = v => (Array.isArray(v) ? v : []);
const str = v => (v === null || v === undefined ? null : String(v));

// Nested ledger -> flat rows with fresh ids. Every row is validated; any bad row fails the whole import.
function toFlat(ledger) {
  const flat = Object.fromEntries(COLLECTIONS.map(c => [c, []]));
  const errors = [];
  let t = Date.now();
  const add = (c, input, where, link) => {
    const r = validate(c, input);
    if (!r.ok) {
      errors.push({ where, fields: r.errors });
      return null;
    }
    // created_at keeps the original order when rows are listed back.
    const row = { id: randomUUID(), ...link, ...r.value, created_at: new Date(t++).toISOString() };
    flat[c].push(row);
    return row;
  };

  // Old files key commit.in and todo.waitFor by env ("sandbox"/"prod"). Each branch's own merges say which
  // target branch that env is (e.g. prod -> yap-production), so the key becomes that branch name.
  const envTargets = new Map();
  for (const it of arr(ledger.items)) {
    for (const b of arr(it?.branches)) {
      const m = new Map();
      for (const mg of arr(b?.merges)) if (mg?.env && mg?.target && !m.has(mg.env)) m.set(mg.env, mg.target);
      envTargets.set(`${b?.repo}\0${b?.branch}`, m);
    }
  }
  const targetOf = (repo, branch, env) => envTargets.get(`${repo}\0${branch}`)?.get(env) || env;

  arr(ledger.items).forEach((it, i) => {
    const where = `items[${i}] ${it?.title ?? ''}`.trim();
    const item = add('items', {
      title: it?.title, kind: it?.kind, status: it?.status, slug: it?.id,
      // Old files keep links in ticketLinks { id: url }; here a ticket line is "id url".
      tickets: arr(it?.tickets).map(t => (it?.ticketLinks?.[t] ? `${t} ${it.ticketLinks[t]}` : String(t))),
      owner: it?.owner, summary: it?.summary,
    }, where);
    if (!item) return;
    arr(it.branches).forEach((b, j) => {
      const bw = `${where} > ${b?.branch ?? `branches[${j}]`}`;
      const br = add('branches', {
        repo: b?.repo, branch: b?.branch, tip: b?.tip,
        cut_parent: b?.cutFrom?.parent, fork_point: b?.cutFrom?.forkPoint, notes: arr(b?.notes),
      }, bw, { item_id: item.id });
      if (!br) return;
      arr(b.commits).forEach((c, k) => add('commits', {
        hash: c?.hash, message: c?.message, author: c?.author,
        committed_at: c?.committedAt, pushed_at: c?.pushedAt, changes: arr(c?.changes),
        files: c?.files, insertions: c?.insertions, deletions: c?.deletions,
        in_targets: Object.entries(c?.in && typeof c.in === 'object' ? c.in : {})
          .filter(([, via]) => via).map(([env, via]) => `${targetOf(b.repo, b.branch, env)}=${via}`),
      }, `${bw} > commit ${c?.hash ?? k}`, { branch_id: br.id }));
      arr(b.merges).forEach((m, k) => add('merges', {
        target: m?.target || m?.env, via: m?.via, pr: str(m?.pr),
        merge_commit: m?.mergeCommit, merged_at: m?.mergedAt,
      }, `${bw} > merges[${k}]`, { branch_id: br.id }));
    });
  });

  arr(ledger.todos).forEach((td, i) => add('todos', {
    title: td?.title, severity: td?.severity || 'medium', status: td?.status || 'open', detail: td?.detail,
    repo: td?.repo, branch: td?.branch,
    wait_repo: td?.waitFor?.repo, wait_branch: td?.waitFor?.branch,
    wait_target: td?.waitFor?.env && td.waitFor.env !== 'any' ? targetOf(td.waitFor.repo, td.waitFor.branch, td.waitFor.env) : null,
    added_at: td?.createdAt,
  }, `todos[${i}] ${td?.title ?? ''}`.trim()));

  if (errors.length) throw new HttpError(400, `Import stopped: ${errors.length} invalid row(s), nothing was changed`, errors.slice(0, 50));
  return flat;
}

const groupBy = (rows, key) => {
  const m = new Map();
  for (const r of rows || []) {
    if (!m.has(r[key])) m.set(r[key], []);
    m.get(r[key]).push(r);
  }
  return m;
};

const prOut = pr => (pr && /^\d+$/.test(pr) ? Number(pr) : pr || null);
// Keep in sync with public/app.js (isMergeCommit / autoSkipOf).
const isMergeCommit = c => /^Merge (branch|remote-tracking branch|pull request|commit|tag)\b/i.test(c.message || '');
const inMap = list => Object.fromEntries((list || []).map(x => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]));

// Flat rows -> nested ledger in the release_ledger.html format. Its env columns are the target branches in use.
function toNested(flat) {
  const branches = groupBy(flat.branches, 'item_id');
  const commits = groupBy(flat.commits, 'branch_id');
  const merges = groupBy(flat.merges, 'branch_id');
  const repos = {};
  const targets = new Set();
  for (const r of flat.repos || []) for (const t of r.targets || []) targets.add(t);
  for (const c of flat.commits || []) for (const k of Object.keys(inMap(c.in_targets))) targets.add(k);
  for (const b of flat.branches || []) for (const t of b.skip_targets || []) targets.add(t);
  const repoTargets = new Map((flat.repos || []).map(r => [r.name, r.targets || []]));
  const autoSkip = b => {
    const order = repoTargets.get(b.repo) || [];
    const cut = String(b.cut_parent || '');
    const i = order.findIndex(t => cut === t || cut.endsWith(`/${t}`));
    return i >= 0 ? order.slice(i + 1) : [];
  };
  for (const m of flat.merges || []) if (m.target) targets.add(m.target);

  const items = (flat.items || []).map(it => ({
    id: it.slug || it.id,
    kind: it.kind,
    title: it.title,
    tickets: (it.tickets || []).map(ticketId),
    ticketLinks: Object.fromEntries((it.tickets || []).filter(ticketUrl).map(t => [ticketId(t), ticketUrl(t)])),
    owner: it.owner,
    status: it.status,
    summary: it.summary,
    branches: (branches.get(it.id) || []).map(b => {
      if (b.repo && !repos[b.repo]) repos[b.repo] = { label: b.repo };
      return {
        repo: b.repo,
        branch: b.branch,
        tip: b.tip,
        cutFrom: { parent: b.cut_parent, forkPoint: b.fork_point },
        // Skip records whose merge commit is one of the branch's own commits (branch pulling in master), as in the UI.
        merges: (merges.get(b.id) || []).filter(m => m.via === 'fast-forward'
          || !(commits.get(b.id) || []).some(c => String(c.hash).slice(0, 7) === String(m.merge_commit || '').slice(0, 7))).map(m => ({
          env: m.target, target: m.target, via: m.via, pr: prOut(m.pr), mergeCommit: m.merge_commit, mergedAt: m.merged_at,
        })),
        commits: (commits.get(b.id) || []).map(c => ({
          hash: c.hash, author: c.author, committedAt: c.committed_at, pushedAt: c.pushed_at, message: c.message,
          changes: c.changes || [], files: c.files, insertions: c.insertions, deletions: c.deletions,
          // Not-required targets show as n/a on each commit that has no value there (same rules as the UI):
          // the branch's own skip list, targets after the target it was cut from, and every target for merge commits.
          in: {
            ...Object.fromEntries([...(isMergeCommit(c) ? [...targets] : []), ...(b.skip_targets || []), ...autoSkip(b)].map(t => [t, 'n/a'])),
            ...inMap(c.in_targets),
          },
          cherryPicks: [],
        })),
        notes: b.notes || [],
      };
    }),
  }));

  const todos = (flat.todos || []).map(t => ({
    id: t.id,
    title: t.title,
    detail: t.detail,
    severity: t.severity,
    status: t.status,
    repo: t.repo,
    branch: t.branch,
    waitFor: t.wait_branch ? { repo: t.wait_repo, branch: t.wait_branch, env: t.wait_target || 'any' } : null,
    createdAt: t.added_at,
  }));

  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    // The viewer links <github>/<repo>; taken from the first configured repo's owner.
    github: flat.repos?.[0]?.url ? `https://${normUrl(flat.repos[0].url).split('/').slice(0, -1).join('/')}` : null,
    repos,
    envs: [...targets].map(t => ({ key: t, label: t, targets: [t] })),
    todos,
    items,
  };
}

const countRows = flat => Object.fromEntries(COLLECTIONS.map(c => [c, (flat[c] || []).length]));

module.exports = { parseLedgerText, loadLedgerFile, toFlat, toNested, countRows };
