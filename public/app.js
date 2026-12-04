'use strict';

// Release ledger UI: same layout as .kiro/tasks/release_ledger.html (feature/ticket > repo > branch > commits),
// with add / edit / delete on every level and one status column per target branch you configured.

const $app = document.getElementById('app');
const $msg = document.getElementById('msg');
const dlg = document.getElementById('dlg');

let SCHEMA = null;
let STATUS = null;
let SYNC = null;
let pollTimer = null;
const state = {
  tab: 'ledger', data: null, open: new Set(),
  f: { q: '', kind: '', status: '', repo: '', target: '', tstate: '' },
  t: { q: '', sev: '', st: '', repo: '' },
};

// ---------- helpers ----------

// DOM builder. Text always goes in as text nodes, never as HTML.
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(data.error || `HTTP ${res.status}`);
    e.fields = data.fields;
    throw e;
  }
  return data;
}

function say(text, bad) {
  $msg.textContent = text;
  $msg.className = `msg show${bad ? ' bad' : ''}`;
  clearTimeout(say.t);
  say.t = setTimeout(() => { $msg.className = 'msg'; }, bad ? 9000 : 4000);
}

const fieldText = fields => (fields && !Array.isArray(fields)
  ? Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join(', ')
  : Array.isArray(fields) ? fields.slice(0, 3).map(f => `${f.where} (${Object.entries(f.fields).map(([k, v]) => `${k} ${v}`).join(', ')})`).join('; ') : '');
const errText = e => [e.message, fieldText(e.fields)].filter(Boolean).join(' - ');

const na = () => h('span', { class: 'muted' }, 'n/a');
const fmt = iso => (iso ? String(iso).replace('T', ' ').slice(0, 16) : null);
const fmtCell = iso => fmt(iso) || na();
const localTime = iso => (iso ? new Date(iso).toLocaleString() : '');
const sum = (cs, k) => cs.reduce((n, c) => n + (c[k] || 0), 0);
const lastPush = cs => cs.map(c => c.pushed_at || c.committed_at).filter(Boolean).sort().pop() || null;
const diff = cs => [h('span', { class: 'add' }, `+${sum(cs, 'insertions')}`), ' / ', h('span', { class: 'del' }, `−${sum(cs, 'deletions')}`)];
const acts = (...list) => h('div', { class: 'acts' }, list.filter(Boolean).map(([label, fn, danger, aria]) =>
  h('button', { type: 'button', class: danger ? 'danger' : null, onclick: fn, 'aria-label': aria || null }, label)));
const tb = (label, onclick, primary) => h('button', { type: 'button', class: primary ? 'tb primary' : 'tb', onclick }, label);
const sel = (label, value, options, onchange) => h('label', {}, label,
  h('select', { onchange }, options.map(o => {
    const [v, t] = Array.isArray(o) ? o : [o, o];
    return h('option', { value: v, selected: v === value }, t);
  })));

const storageLabel = s => {
  if (!s) return 'not chosen';
  if (s.type === 'json') return `JSON file · ${s.path}`;
  return `${s.type === 'docker' ? 'Docker PostgreSQL' : 'PostgreSQL'} · ${s.user}@${s.host}:${s.port}/${s.database}`;
};

// GitHub links, from the repo URL configured on the Repos tab.
const normUrl = u => String(u || '').trim().replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]+@/, '')
  .replace(/^([^/:]+):(?!\d)/, '$1/').replace(/\/+$/, '').replace(/\.git$/i, '');
const ghBase = repo => {
  const r = state.data.repos.find(x => x.name === repo);
  return r ? `https://${normUrl(r.url)}` : null;
};
const branchPath = b => b.split('/').map(encodeURIComponent).join('/');

// Ticket line = "<id>" or "<id> <link>" (same format as the server, src/schema.js).
const ticketId = line => String(line).trim().split(/\s+/)[0];
const ticketUrl = line => {
  const u = String(line).trim().split(/\s+/)[1];
  return u && /^https?:\/\//i.test(u) ? u : null;
};
const ticketLink = line => (ticketUrl(line)
  ? h('a', { href: ticketUrl(line), target: '_blank', rel: 'noopener', title: ticketUrl(line) }, ticketId(line))
  : ticketId(line));
const ghLink = (repo, path, text, cls) => {
  const base = ghBase(repo);
  return base ? h('a', { class: cls || null, href: `${base}/${path}`, target: '_blank', rel: 'noopener' }, text) : h('span', { class: cls || null }, text);
};

// ---------- boot / data ----------

async function start() {
  try {
    const [st, sc] = await Promise.all([api('GET', '/api/status'), api('GET', '/api/schema')]);
    STATUS = st;
    SCHEMA = sc.schema;
    if (st.configured) {
      [SYNC] = await Promise.all([api('GET', '/api/sync'), loadAll()]);
      if (!state.data.repos.length) state.tab = 'repos'; // first run: set up auto-sync
      renderMain();
      pollTimer = pollTimer || setInterval(pollSync, 10000);
    } else {
      renderSetup(false);
    }
  } catch (e) {
    $app.replaceChildren(h('p', { class: 'empty' }, `Cannot reach the server: ${e.message}`));
  }
}

async function loadAll() {
  const names = Object.keys(SCHEMA);
  const rows = await Promise.all(names.map(c => api('GET', `/api/${c}`)));
  state.data = Object.fromEntries(names.map((c, i) => [c, rows[i]]));
}

async function reload() {
  await loadAll();
  renderMain();
}

// ---------- derived state ----------

function groups() {
  const g = (c, key) => {
    const m = new Map();
    for (const r of state.data[c]) {
      if (!m.has(r[key])) m.set(r[key], []);
      m.get(r[key]).push(r);
    }
    return m;
  };
  AUTO_SKIP = new Map(state.data.branches.map(b => [b.id, new Set(autoSkipOf(b))]));
  SKIP = new Map(state.data.branches.map(b => [b.id, new Set([...(b.skip_targets || []), ...AUTO_SKIP.get(b.id)])]));
  const cm = g('commits', 'branch_id');
  const mg = g('merges', 'branch_id');
  // Drop merge records whose "merge commit" is one of the branch's own commits: that is the branch pulling
  // in master (or resolving a conflict), not the branch being merged into the target.
  for (const [id, list] of mg) {
    const own = new Set((cm.get(id) || []).map(c => String(c.hash).slice(0, 7)));
    mg.set(id, list.filter(m => m.via === 'fast-forward' || !own.has(String(m.merge_commit || '').slice(0, 7))));
  }
  return { br: g('branches', 'item_id'), cm, mg };
}

// commit.in_targets lines are "target=via"; via "n/a" = this commit does not need to go there.
const viaOf = (c, t) => {
  const hit = (c.in_targets || []).find(x => x.startsWith(`${t}=`));
  return hit ? hit.slice(t.length + 1) : null;
};

// Targets a branch does not need, by branch id. Rebuilt in groups():
//   SKIP = manual (branch.skip_targets) + automatic (AUTO_SKIP: branch cut from a target).
let SKIP = new Map();
let AUTO_SKIP = new Map();

// A merge commit (e.g. "Merge branch 'master' into my-branch", made while syncing or resolving conflicts)
// never has to reach a target on its own; the real commits around it do.
const isMergeCommit = c => /^Merge (branch|remote-tracking branch|pull request|commit|tag)\b/i.test(c.message || '');

// Effective status of a commit for a target: its own value first, else "n/a" when the branch skips the target
// or the commit is a merge commit.
const inOf = (c, t) => viaOf(c, t) || (SKIP.get(c.branch_id)?.has(t) || isMergeCommit(c) ? 'n/a' : null);

// A branch cut from a target (e.g. yap-sandbox) carries that target's unreleased work, so the targets listed
// after it for the repo (e.g. yap-production) are not required. Cut from the last target or a non-target
// branch (master) = every target is required.
function autoSkipOf(b) {
  const order = (state.data.repos.find(r => r.name === b.repo)?.targets) || [];
  const cut = String(b.cut_parent || '');
  const i = order.findIndex(t => cut === t || cut.endsWith(`/${t}`));
  // Only guess "not required" when the user has not set the branch's own list; an explicit choice wins.
  return i >= 0 && !(b.skip_targets || []).length && b.owner !== 'me' ? order.slice(i + 1) : [];
}

// Sets (via = 'n/a') or clears (via = null) one commit's value for one target.
async function setCommitTarget(c, t, via) {
  const rest = (c.in_targets || []).filter(x => !x.startsWith(`${t}=`));
  try {
    await api('PUT', `/api/commits/${c.id}`, { in_targets: via ? [...rest, `${t}=${via}`] : rest });
    await reload();
    say(via ? `${c.hash}: ${t} marked not required` : `${c.hash}: ${t} cleared`);
  } catch (e) {
    say(errText(e), true);
  }
}

// Small control under a branch's target cell.
function skipCtl(b, t) {
  if ((b.skip_targets || []).includes(t)) {
    return h('div', { class: 'skipctl' }, 'skipped · ',
      h('button', { type: 'button', onclick: () => toggleBranchSkip(b, t), 'aria-label': `Make ${t} required again for ${b.branch}` }, 'unskip'));
  }
  if (AUTO_SKIP.get(b.id)?.has(t)) return h('div', { class: 'skipctl', title: `Cut from ${b.cut_parent}, so it never goes to ${t}` }, `n/a · cut from ${b.cut_parent}`);
  return h('div', { class: 'skipctl' },
    h('button', { type: 'button', onclick: () => toggleBranchSkip(b, t), 'aria-label': `${b.branch} does not need to go to ${t}` }, 'skip'));
}

// Asks git now whether the commit's changes are in one target (or all) and how, then updates its status.
async function checkCommit(c, target, button) {
  if (button) {
    button.disabled = true;
    button.textContent = 'checking…';
  }
  try {
    const r = await api('POST', `/api/commits/${c.id}/check`, target ? { target } : {});
    const lines = r.results.map(x => `${x.target}: ${x.how}`);
    say(`${c.hash} · ${lines.join(' · ')}${r.warnings?.length ? ` (${r.warnings.join('; ')})` : ''}`, r.results.some(x => x.error));
    await reload();
  } catch (e) {
    say(errText(e), true);
    if (button) {
      button.disabled = false;
      button.textContent = target ? 'check' : 'Check all';
    }
  }
}

// Adds / removes a target from a branch's "not required for" list.
async function toggleBranchSkip(b, t) {
  const cur = b.skip_targets || [];
  const next = cur.includes(t) ? cur.filter(x => x !== t) : [...cur, t];
  try {
    await api('PUT', `/api/branches/${b.id}`, { skip_targets: next });
    await reload();
    say(cur.includes(t) ? `${b.branch}: ${t} is required again` : `${b.branch}: ${t} marked not required`);
  } catch (e) {
    say(errText(e), true);
  }
}

// Columns: the targets configured on the Repos tab (in that order), then any other target found in the data.
function allTargets() {
  const set = new Set();
  for (const r of state.data.repos) for (const t of r.targets || []) set.add(t);
  for (const c of state.data.commits) for (const x of c.in_targets || []) set.add(x.split('=')[0]);
  for (const m of state.data.merges) if (m.target) set.add(m.target);
  return [...set];
}

// Same rules as the old ledger: merged = every commit is there, partial = some, not = none; "n/a" = not required.
function envState(cs, t) {
  if (!cs.length) return { state: 'none', label: 'No commits' };
  const req = cs.filter(c => inOf(c, t) !== 'n/a');
  if (!req.length) return { state: 'recut', label: 'Not required' };
  const inT = req.filter(c => inOf(c, t));
  const vias = [...new Set(inT.map(c => inOf(c, t)))];
  if (inT.length === req.length && vias.length === 1 && vias[0] === 'cherry-pick') return { state: 'picked', label: 'Cherry-picked' };
  const via = vias.length && !(vias.length === 1 && vias[0] === 'merge') ? ` (${vias.join(', ')})` : '';
  if (inT.length === req.length) return { state: 'merged', label: `Merged${via}` };
  if (!inT.length) return { state: 'not', label: 'Not merged' };
  return { state: 'partial', label: `Partial ${inT.length}/${req.length}${via}` };
}
const badge = s => h('span', { class: `badge ${s.state}` }, s.label);
// Branch / repo / item rows: "Not required" commits are already left out of the count; when nothing is
// required for the target the cell stays empty (the "Not required" badge only shows on the commit itself).
const rollBadge = s => (s.state === 'recut' ? h('span', { class: 'sr' }, 'Not required') : badge(s));

// TODO: "ready" once the branch it waits for is merged into the target (empty target = any).
function todoState(t, G) {
  if (t.status === 'done' || t.status === 'dismissed') return { key: t.status, label: t.status === 'done' ? 'Done' : 'Dismissed', why: '' };
  if (!t.wait_branch) return { key: 'open', label: 'Open', why: 'No dependency' };
  const where = t.wait_target ? ` to ${t.wait_target}` : '';
  const brs = state.data.branches.filter(b => b.branch === t.wait_branch && (!t.wait_repo || b.repo === t.wait_repo));
  if (!brs.length) return { key: 'waiting', label: 'Waiting', why: `${t.wait_branch} is not in the ledger yet` };
  const hit = brs.some(b => {
    const cs = G.cm.get(b.id) || [];
    const ms = G.mg.get(b.id) || [];
    const list = t.wait_target ? [t.wait_target] : allTargets();
    // Merged = a merge into the target, or every required commit is there (at least one required).
    return list.some(x => {
      const req = cs.filter(c => inOf(c, x) !== 'n/a');
      return ms.some(m => m.target === x) || (req.length > 0 && req.every(c => inOf(c, x)));
    });
  });
  return hit ? { key: 'ready', label: 'Ready to do', why: `${t.wait_branch} is merged${where}` }
    : { key: 'waiting', label: 'Waiting', why: `${t.wait_branch} not merged${where} yet` };
}
const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

// ---------- layout ----------

function renderMain() {
  const G = groups();
  const todos = state.data.todos.map(t => ({ t, s: todoState(t, G) }));
  const ready = todos.filter(x => x.s.key === 'ready');
  const active = todos.filter(x => x.s.key !== 'done' && x.s.key !== 'dismissed').length;
  const tabs = [['ledger', 'Ledger', null], ['todo', 'TODO', active], ['repos', 'Repos', state.data.repos.length], ['settings', 'Settings', null]];
  const views = { ledger: () => ledgerView(G), todo: () => todoView(G, todos), repos: reposView, settings: settingsView };

  $app.replaceChildren(
    h('header', { class: 'top' },
      h('div', {},
        h('h1', {}, 'Release Ledger'),
        h('p', {}, 'Feature / ticket → repo → branch with its commits · ', storageLabel(STATUS.storage))),
      h('div', { class: 'sync' },
        h('span', { id: 'syncInfo', 'aria-live': 'polite' }, syncText()),
        state.data.repos.length ? h('button', { type: 'button', onclick: () => syncNow() }, '↻ Sync now') : null)),
    ready.length ? h('div', { class: 'alert', role: 'alert' },
      h('span', { 'aria-hidden': 'true' }, '⚠'),
      h('span', {}, `${ready.length} TODO${ready.length > 1 ? 's are' : ' is'} ready to do. Next: ${ready[0].t.title}`),
      h('button', { type: 'button', onclick: () => { state.tab = 'todo'; renderMain(); } }, 'View TODOs')) : null,
    h('nav', { class: 'tabs', role: 'tablist', 'aria-label': 'Ledger views' }, tabs.map(([k, label, n]) => h('button', {
      type: 'button', role: 'tab', 'aria-selected': String(state.tab === k),
      onclick: () => { state.tab = k; renderMain(); },
    }, label, n === null ? null : h('span', { class: `cnt${k === 'todo' && ready.length ? ' hot' : ''}` }, String(n))))),
    h('main', {}, views[state.tab]()));
}

// ---------- Ledger tab ----------

const VIEW_KEY = 'ledger.groupBy';
// Settings > Show: "mine" (default) hides branches git sync marked as created by someone else.
const WHO_KEY = 'ledger.show';
const showWho = () => (localStorage.getItem(WHO_KEY) === 'all' ? 'all' : 'mine');
const visibleBranches = (G, itemId) => {
  const brs = G.br.get(itemId) || [];
  return showWho() === 'all' ? brs : brs.filter(b => b.owner !== 'other');
};

function ledgerView(G) {
  const tbody = h('tbody');
  const stats = { items: h('b', {}, '0'), branches: h('b', {}, '0'), commits: h('b', {}, '0') };
  const repoNames = [...new Set(state.data.branches.map(b => b.repo).filter(Boolean))].sort();
  const f = state.f;
  const targets = allTargets();
  const COLS = 8 + targets.length;
  const thead = h('thead', {}, h('tr', {},
    h('th', { scope: 'col', style: 'width:40px' }, h('span', { class: 'sr' }, 'Expand')),
    h('th', { scope: 'col' }, 'Feature / Ticket / Repo'),
    h('th', { scope: 'col' }, 'Cut From'),
    h('th', { scope: 'col' }, 'Branches'),
    h('th', { scope: 'col' }, 'Commits'),
    h('th', { scope: 'col' }, 'Diff'),
    targets.map(t => h('th', { scope: 'col' }, t)),
    h('th', { scope: 'col' }, 'Last push'),
    h('th', { scope: 'col' }, 'Status')));

  const toggle = id => { state.open.has(id) ? state.open.delete(id) : state.open.add(id); draw(); };
  const exp = (id, label) => h('button', { type: 'button', class: 'exp', 'aria-expanded': String(state.open.has(id)), 'aria-label': label, onclick: () => toggle(id) },
    state.open.has(id) ? '−' : '+');
  const cmOf = brs => brs.flatMap(b => G.cm.get(b.id) || []);
  const parents = brs => [...new Set(brs.map(b => b.cut_parent || 'n/a'))].map((p, i) => [i ? ', ' : '', h('code', {}, p)]);
  const envCells = cs => targets.map(t => h('td', {}, rollBadge(envState(cs, t))));

  // "Group by" choice, kept in this browser.
  if (!f.view) f.view = localStorage.getItem(VIEW_KEY) === 'repo' ? 'repo' : 'feature';
  // An item that is only one branch (as git sync creates it: title = branch name) is not a feature group.
  const isStandalone = (it, brs) => brs.length === 1 && it.title === brs[0].branch;

  const matches = it => {
    const brs = visibleBranches(G, it.id);
    const cs = cmOf(brs);
    if (f.kind && it.kind !== f.kind) return false;
    if (f.status && it.status !== f.status) return false;
    if (f.repo && !brs.some(b => b.repo === f.repo)) return false;
    if (f.target && f.tstate && envState(cs, f.target).state !== f.tstate) return false;
    const q = f.q.trim().toLowerCase();
    if (!q) return true;
    return [it.title, it.summary, it.owner, ...(it.tickets || []),
      ...brs.flatMap(b => [b.branch, b.repo, ...(G.cm.get(b.id) || []).flatMap(c => [c.hash, c.message, ...(c.changes || [])])])]
      .join(' ').toLowerCase().includes(q);
  };

  // opts.loose: the branch is not in a feature yet (shown under its repo). opts.feature: show its feature name.
  function branchRows(it, b, opts = {}) {
    const cs = G.cm.get(b.id) || [];
    const ms = G.mg.get(b.id) || [];
    const open = state.open.has(b.id);
    const row = h('tr', { class: `branch${opts.top ? ' top' : ''}` },
      h('td', { class: 'btoggle' }, exp(b.id, `Show commits on ${b.branch}`)),
      h('td', { class: 'name' },
        ghLink(b.repo, `tree/${branchPath(b.branch)}`, b.branch, 'mono bname'),
        opts.feature ? h('div', { class: 'muted' }, 'Feature: ', h('b', {}, it.title)) : null,
        // Standalone branches have no item row above them, so show the item's tickets here.
        opts.top && it.tickets?.length ? h('div', { class: 'muted' }, it.tickets.length > 1 ? 'Tickets: ' : 'Ticket: ',
          it.tickets.map((t, i) => [i ? ', ' : '', ticketLink(t)])) : null,
        b.notes?.length ? h('ul', { class: 'notes' }, b.notes.map(n => h('li', {}, n))) : null,
        acts(['+ Commit', () => openForm('commits', null, b.id)], ['+ Merge', () => openForm('merges', null, b.id)],
          opts.loose
            ? ['Add to feature…', () => openMove([b.id], it.id, `Add ${b.branch} to a feature`), false, `Add ${b.branch} to a feature or ticket`]
            : ['Move', () => openMove([b.id], it.id, `Move branch ${b.branch}`), false, `Move ${b.branch} to another item`],
          ['Edit', () => openForm('branches', b), false, `Edit branch ${b.branch}`], ['Delete', () => del('branches', b, b.branch), true, `Delete branch ${b.branch}`])),
      h('td', { class: 'cut' },
        h('div', {}, 'parent: ', h('code', {}, b.cut_parent || 'n/a')),
        h('div', {}, 'fork-point: ', h('code', {}, b.fork_point || 'n/a')),
        h('div', { class: 'muted' }, 'tip ', h('code', {}, b.tip || 'n/a'))),
      h('td', {}, '1'),
      h('td', {}, String(cs.length)),
      h('td', {}, diff(cs)),
      targets.map(t => h('td', {}, rollBadge(envState(cs, t)),
        h('div', {}, ms.filter(m => m.target === t).map(m => {
          // PR number when known, else the short merge commit (not the bare word "merge").
          const label = m.pr ? `PR #${m.pr}` : m.merge_commit ? `${m.via === 'merge' ? '' : `${m.via} `}${m.merge_commit.slice(0, 7)}` : m.via;
          const title = `${m.via} into ${m.target}${m.merged_at ? ` on ${fmt(m.merged_at)}` : ''}`;
          const base = ghBase(b.repo);
          const href = base && (m.pr ? `${base}/pull/${encodeURIComponent(m.pr)}` : m.merge_commit ? `${base}/commit/${encodeURIComponent(m.merge_commit)}` : null);
          return href ? h('a', { class: 'chip', href, target: '_blank', rel: 'noopener', title }, label) : h('span', { class: 'chip', title }, label);
        })), skipCtl(b, t))),
      h('td', {}, fmtCell(lastPush(cs))),
      h('td', {}, ghBase(b.repo) ? ghLink(b.repo, `pull/new/${branchPath(b.branch)}`, 'New PR') : null));
    if (!open) return [row];

    const commitTable = h('table', { class: 'commits', 'aria-label': `Commits on ${b.branch}` },
      h('thead', {}, h('tr', {},
        ['Commit', 'Message & Changes', 'Author', 'Committed', 'Pushed', 'Diff', ...targets, ''].map(x => h('th', { scope: 'col' }, x)))),
      h('tbody', {}, cs.length ? [...cs].reverse().map(c => h('tr', {},
        h('td', { class: 'mono' }, ghLink(b.repo, `commit/${encodeURIComponent(c.hash)}`, c.hash)),
        h('td', {},
          h('div', { class: 'cmsg' }, c.message),
          c.changes?.length ? h('ul', { class: 'changes' }, c.changes.map(x => h('li', {}, x))) : null),
        h('td', {}, c.author || ''),
        h('td', {}, fmtCell(c.committed_at)),
        h('td', {}, fmtCell(c.pushed_at)),
        h('td', {}, h('span', { class: 'add' }, `+${c.insertions || 0}`), ' / ', h('span', { class: 'del' }, `−${c.deletions || 0}`),
          h('div', { class: 'muted' }, `${c.files || 0} files`)),
        targets.map(t => {
          const own = viaOf(c, t);
          // Quick toggle only when the cell is empty or n/a; real merge values come from git sync or the Edit form.
          const action = own === 'n/a' ? ['Clear', () => setCommitTarget(c, t, null), false, `Clear not required for ${c.hash} on ${t}`]
            : !own && !inOf(c, t) ? ['n/a', () => setCommitTarget(c, t, 'n/a'), false, `Mark ${c.hash} not required for ${t}`] : null;
          const check = ['check', e => checkCommit(c, t, e.currentTarget), false, `Check now if ${c.hash} is in ${t}`];
          // Already there (merge, cherry-pick...) = nothing left to check.
          const there = inOf(c, t) && inOf(c, t) !== 'n/a';
          return h('td', {}, badge(envState([c], t)), acts(...(there ? [action] : [check, action]).filter(Boolean)));
        }),
        h('td', {}, acts(['Check all', e => checkCommit(c, null, e.currentTarget), false, `Check now if ${c.hash} is in each target branch`],
          ['Edit', () => openForm('commits', c), false, `Edit commit ${c.hash}`], ['Delete', () => del('commits', c, c.hash), true, `Delete commit ${c.hash}`]))))
        : h('tr', {}, h('td', { colspan: String(7 + targets.length), class: 'muted' }, 'No commits recorded.'))));

    const mergeTable = ms.length ? h('table', { class: 'commits', style: 'margin-top:10px', 'aria-label': `Merges of ${b.branch}` },
      h('thead', {}, h('tr', {}, ['Merged into', 'Via', 'PR', 'Merge commit', 'Merged at', ''].map(x => h('th', { scope: 'col' }, x)))),
      h('tbody', {}, ms.map(m => h('tr', {},
        h('td', {}, h('code', {}, m.target)),
        h('td', {}, m.via),
        h('td', {}, m.pr ? ghLink(b.repo, `pull/${encodeURIComponent(m.pr)}`, `#${m.pr}`) : na()),
        h('td', { class: 'mono' }, m.merge_commit ? ghLink(b.repo, `commit/${encodeURIComponent(m.merge_commit)}`, m.merge_commit) : na()),
        h('td', {}, fmtCell(m.merged_at)),
        h('td', {}, acts(['Edit', () => openForm('merges', m), false, `Edit merge into ${m.target}`], ['Delete', () => del('merges', m, `merge into ${m.target}`), true, `Delete merge into ${m.target}`])))))) : null;

    return [row, h('tr', { class: 'bdetail' }, h('td', { colspan: String(COLS) }, commitTable, mergeTable))];
  }

  // Repo rows under a feature. pairs: [{ it, b }] (a same-name group has one item per branch).
  // addItemId: item that "+ Branch" adds to (null = no "+ Branch").
  function repoRows(groupId, pairs, addItemId, branchOpts = {}) {
    const byRepo = new Map();
    for (const p of pairs) {
      if (f.repo && p.b.repo !== f.repo) continue;
      if (!byRepo.has(p.b.repo)) byRepo.set(p.b.repo, []);
      byRepo.get(p.b.repo).push(p);
    }
    return [...byRepo].flatMap(([repo, list]) => {
      const id = `${groupId}::${repo}`;
      const brs = list.map(p => p.b);
      const cs = cmOf(brs);
      const row = h('tr', { class: 'repo' },
        h('td', {}, exp(id, `Show branches in ${repo}`)),
        h('td', { class: 'name' }, h('span', { class: 'title' }, repo || '(no repo)'),
          addItemId ? acts(['+ Branch', () => openForm('branches', null, addItemId, { repo })]) : null),
        h('td', { class: 'cut' }, parents(brs)),
        h('td', {}, String(list.length)),
        h('td', {}, String(cs.length)),
        h('td', {}, diff(cs)),
        envCells(cs),
        h('td', {}, fmtCell(lastPush(cs))),
        h('td', {}));
      return state.open.has(id) ? [row, ...list.flatMap(p => branchRows(p.it, p.b, branchOpts))] : [row];
    });
  }

  // Standalone branches with the same name in several repos, shown together as one feature row.
  function sameNameRows(g) {
    const id = `v::${g.name}`;
    const row = h('tr', { class: 'item' },
      h('td', {}, exp(id, `Show repos for ${g.name}`)),
      h('td', {},
        h('span', { class: 'chip kind' }, 'branch'), ' ', h('span', { class: 'title' }, g.name),
        h('div', { class: 'muted' }, `Same branch in ${g.list.length} repos, not grouped yet`),
        h('div', {}, g.list.map(e => h('span', { class: 'chip' }, e.brs[0].repo))),
        acts(['Group as one feature', () => groupSameName(g)])),
      h('td', { class: 'cut' }, parents(g.brs)),
      h('td', {}, String(g.brs.length)),
      h('td', {}, String(g.cs.length)),
      h('td', {}, diff(g.cs)),
      envCells(g.cs),
      h('td', {}, fmtCell(lastPush(g.cs))),
      h('td', {}));
    if (!state.open.has(id)) return [row];
    return [row, ...repoRows(id, g.list.map(e => ({ it: e.it, b: e.brs[0] })), null, { loose: true })];
  }

  async function groupSameName(g) {
    const [keep, ...rest] = g.list;
    if (!confirm(`Group "${g.name}" from ${g.list.length} repos into one feature?\n\nThe branches, commits and merges stay as they are; they are only moved into one item. You can rename it afterwards with Edit.`)) return;
    try {
      await api('POST', '/api/branches/move', { ids: rest.map(e => e.brs[0].id), itemId: keep.it.id, removeEmpty: true });
      state.open.add(keep.it.id);
      await reload();
      say(`"${g.name}" is now one feature with ${g.list.length} repos`);
    } catch (e) {
      say(errText(e), true);
    }
  }

  // Top-level repo row for branches shown by repo (not in a feature, or "Repo → Branch" view).
  function repoBlockRows({ repo, list, cs }) {
    const id = `top::${repo}`;
    const row = h('tr', { class: 'item repotop' },
      h('td', {}, exp(id, `Show branches in ${repo}`)),
      h('td', {},
        h('span', { class: 'chip kind' }, 'repo'), ' ', h('span', { class: 'title' }, repo || '(no repo)'),
        h('div', { class: 'muted' }, f.view === 'repo' ? 'All branches in this repo' : 'Branches not in a feature yet')),
      h('td', { class: 'cut' }, parents(list.map(e => e.b))),
      h('td', {}, String(list.length)),
      h('td', {}, String(cs.length)),
      h('td', {}, diff(cs)),
      envCells(cs),
      h('td', {}, fmtCell(lastPush(cs))),
      h('td', {}));
    if (!state.open.has(id)) return [row];
    return [row, ...list.flatMap(e => branchRows(e.it, e.b, { top: true, loose: e.loose, feature: !e.loose }))];
  }

  const byActivity = (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0); // latest activity first

  function draw() {
    const entries = state.data.items.filter(matches)
      .map(it => ({ it, brs: visibleBranches(G, it.id) }))
      // An item whose branches are all someone else's is hidden too (an item with no branch yet stays).
      .filter(x => x.brs.length || !(G.br.get(x.it.id) || []).length)
      .map(x => ({ ...x, cs: cmOf(x.brs), at: lastPush(cmOf(x.brs)) || x.it.created_at || '', loose: isStandalone(x.it, x.brs) }));

    // Feature view: real groups as items, same-name standalone branches across repos as one row,
    // the remaining standalone branches by repo. Repo view: every branch by repo.
    const sameName = [];
    const inSameName = new Set();
    if (f.view !== 'repo') {
      const byName = new Map();
      for (const e of entries.filter(x => x.loose)) {
        const n = e.brs[0].branch;
        if (!byName.has(n)) byName.set(n, []);
        byName.get(n).push(e);
      }
      for (const [name, list] of byName) {
        if (new Set(list.map(e => e.brs[0].repo)).size < 2) continue;
        const brs = list.map(e => e.brs[0]);
        const cs = cmOf(brs);
        sameName.push({ sameName: true, name, list, brs, cs, at: lastPush(cs) || '' });
        list.forEach(e => inSameName.add(e.it.id));
      }
    }
    const items = (f.view === 'repo' ? [] : [...entries.filter(x => !x.loose), ...sameName]).sort(byActivity);
    const byRepo = new Map();
    for (const x of f.view === 'repo' ? entries : entries.filter(e => e.loose && !inSameName.has(e.it.id))) {
      for (const b of x.brs) {
        if (f.repo && b.repo !== f.repo) continue;
        const cs = G.cm.get(b.id) || [];
        if (!byRepo.has(b.repo)) byRepo.set(b.repo, []);
        byRepo.get(b.repo).push({ it: x.it, b, loose: x.loose, at: lastPush(cs) || b.created_at || '' });
      }
    }
    const repoBlocks = [...byRepo].map(([repo, list]) => {
      const cs = cmOf(list.map(e => e.b));
      return { repo, list: list.sort(byActivity), cs, at: lastPush(cs) || '' };
    }).sort(byActivity);

    const section = text => h('tr', { class: 'section' }, h('td', { colspan: String(COLS) }, text));
    const rows = [
      ...items.flatMap(x => (x.sameName ? sameNameRows(x) : itemRows(x))),
      ...(items.length && repoBlocks.length ? [section('Branches not in a feature, by repo')] : []),
      ...repoBlocks.flatMap(repoBlockRows),
    ];
    tbody.replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: String(COLS), class: 'empty' },
      state.data.items.length ? 'No entries match the filters.' : 'Nothing here yet. Add a repo on the Repos tab and push a branch, or add an item.'))]));
    const loneBranches = repoBlocks.reduce((n, r) => n + r.list.length, 0);
    stats.items.textContent = String(items.length);
    stats.branches.textContent = String(items.reduce((n, x) => n + x.brs.length, 0) + loneBranches);
    stats.commits.textContent = String(items.reduce((n, x) => n + x.cs.length, 0) + repoBlocks.reduce((n, r) => n + r.cs.length, 0));
  }

  function itemRows({ it, brs, cs }) {
    {
      const repos = [...new Set(brs.map(b => b.repo))];
      const row = h('tr', { class: 'item' },
        h('td', {}, exp(it.id, `Show repos for ${it.title}`)),
        h('td', {},
          h('span', { class: 'chip kind' }, it.kind), ' ', h('span', { class: 'title' }, it.title),
          it.tickets?.length ? h('div', { class: 'muted' }, it.tickets.length > 1 ? 'Tickets: ' : 'Ticket: ',
            it.tickets.map((t, i) => [i ? ', ' : '', ticketLink(t)])) : null,
          it.summary ? h('div', { class: 'muted' }, it.summary) : null,
          h('div', {}, repos.map(r => h('span', { class: 'chip' }, r)), h('span', { class: 'muted' }, it.owner || '')),
          acts(['Edit', () => openForm('items', it)], ['+ Branch', () => openForm('branches', null, it.id)],
            brs.length ? ['Group into…', () => openMove(brs.map(b => b.id), it.id, `Group "${it.title}" into another item`)] : null,
            ['Delete', () => del('items', it, it.title), true])),
        h('td', { class: 'cut' }, parents(brs)),
        h('td', {}, String(brs.length)),
        h('td', {}, String(cs.length)),
        h('td', {}, diff(cs)),
        envCells(cs),
        h('td', {}, fmtCell(lastPush(cs))),
        h('td', {}, h('span', { class: `badge st-${it.status}` }, it.status)));
      return state.open.has(it.id) ? [row, ...repoRows(it.id, brs.map(b => ({ it, b })), it.id)] : [row];
    }
  }

  const setF = k => e => { f[k] = e.target.value; draw(); };
  const statusOpts = SCHEMA.items.fields.find(x => x.name === 'status').options;
  const kindOpts = SCHEMA.items.fields.find(x => x.name === 'kind').options;
  draw();
  return h('section', { role: 'tabpanel' },
    h('div', { class: 'toolbar', role: 'search' },
      sel('Group by', f.view, [['feature', 'Feature → Repo → Branch'], ['repo', 'Repo → Branch']], e => {
        f.view = e.target.value;
        localStorage.setItem(VIEW_KEY, f.view);
        draw();
      }),
      h('label', {}, 'Search', h('input', { type: 'search', placeholder: 'Feature, ticket, branch, hash, message...', 'aria-label': 'Search the ledger', value: f.q, oninput: setF('q') })),
      sel('Kind', f.kind, [['', 'All'], ...kindOpts], setF('kind')),
      sel('Status', f.status, [['', 'All'], ...statusOpts], setF('status')),
      sel('Repo', f.repo, [['', 'All'], ...repoNames], setF('repo')),
      sel('Target', f.target, [['', 'Any'], ...targets], setF('target')),
      sel('Target state', f.tstate, [['', 'Any'], ['merged', 'Merged'], ['picked', 'Cherry-picked'], ['partial', 'Partial'], ['not', 'Not merged']], setF('tstate')),
      tb('Expand all', () => {
        for (const it of state.data.items) {
          state.open.add(it.id);
          for (const b of G.br.get(it.id) || []) state.open.add(`${it.id}::${b.repo}`);
        }
        for (const r of repoNames) state.open.add(`top::${r}`);
        for (const b of state.data.branches) {
          state.open.add(`v::${b.branch}`);
          state.open.add(`v::${b.branch}::${b.repo}`);
        }
        draw();
      }),
      tb('Collapse all', () => { state.open.clear(); draw(); }),
      state.data.items.some(i => i.summary === 'Added by git sync') ? tb('Auto-group', autoGroup) : null,
      tb('+ New item', () => openForm('items'), true),
      h('div', { class: 'stats', 'aria-live': 'polite' },
        showWho() === 'mine' ? h('span', {}, 'Only your branches · ', h('a', { href: '#', onclick: e => { e.preventDefault(); state.tab = 'settings'; renderMain(); } }, 'change')) : null,
        h('span', {}, 'Items ', stats.items), h('span', {}, 'Branches ', stats.branches), h('span', {}, 'Commits ', stats.commits))),
    h('div', { class: 'wrap' }, h('table', {}, thead, tbody)));
}

// ---------- TODO tab ----------

function todoView(G, todos) {
  const tbody = h('tbody');
  const t = state.t;
  const n = k => todos.filter(x => x.s.key === k).length;
  const repoNames = [...new Set(state.data.todos.map(x => x.repo).filter(Boolean))].sort();
  const sorted = [...todos].sort((a, b) =>
    (['done', 'dismissed'].includes(a.s.key)) - (['done', 'dismissed'].includes(b.s.key)) ||
    (b.s.key === 'ready') - (a.s.key === 'ready') ||
    (SEV_ORDER[a.t.severity] ?? 9) - (SEV_ORDER[b.t.severity] ?? 9) ||
    String(a.t.added_at || '').localeCompare(String(b.t.added_at || '')));

  function draw() {
    const q = t.q.trim().toLowerCase();
    const rows = sorted.filter(({ t: x, s }) =>
      (!t.sev || x.severity === t.sev) && (!t.repo || x.repo === t.repo) &&
      (t.st === 'all' || (t.st === '' ? !['done', 'dismissed'].includes(s.key) : s.key === t.st)) &&
      (!q || [x.title, x.detail, x.repo, x.branch, x.wait_branch].join(' ').toLowerCase().includes(q)));
    tbody.replaceChildren(...(rows.length ? rows.map(({ t: x, s }) => h('tr', { class: `todo ${s.key}` },
      h('td', {}, h('span', { class: `badge sev-${x.severity}` }, x.severity)),
      h('td', {},
        h('div', { class: 'title' }, x.title),
        x.detail ? h('div', { class: 'muted tdetail' }, x.detail) : null,
        acts(x.status === 'open' ? ['Mark done', () => setTodo(x, 'done')] : ['Reopen', () => setTodo(x, 'open')],
          ['Edit', () => openForm('todos', x)], ['Delete', () => del('todos', x, x.title), true])),
      h('td', { class: 'cut' }, x.repo ? h('div', {}, x.repo) : null, x.branch ? h('code', {}, x.branch) : null),
      h('td', {}, h('span', { class: `badge tstate-${s.key}` }, s.label), s.why ? h('div', { class: 'muted' }, s.why) : null),
      h('td', {}, fmtCell(x.added_at))))
      : [h('tr', {}, h('td', { colspan: '5', class: 'empty' }, 'No TODOs match the filters.'))]));
  }
  const setT = k => e => { t[k] = e.target.value; draw(); };
  draw();
  return h('section', { role: 'tabpanel' },
    h('div', { class: 'toolbar', role: 'search' },
      h('label', {}, 'Search', h('input', { type: 'search', placeholder: 'Title, detail, repo, branch...', 'aria-label': 'Search TODOs', value: t.q, oninput: setT('q') })),
      sel('Severity', t.sev, [['', 'All'], 'critical', 'high', 'medium', 'low'], setT('sev')),
      sel('State', t.st, [['', 'Active (not done)'], ['ready', 'Ready to do'], ['waiting', 'Waiting'], ['open', 'Open'], ['done', 'Done'], ['dismissed', 'Dismissed'], ['all', 'All']], setT('st')),
      sel('Repo', t.repo, [['', 'All'], ...repoNames], setT('repo')),
      tb('+ New TODO', () => openForm('todos'), true),
      h('div', { class: 'stats', 'aria-live': 'polite' },
        h('span', {}, 'Ready ', h('b', {}, String(n('ready')))), h('span', {}, 'Waiting ', h('b', {}, String(n('waiting')))),
        h('span', {}, 'Open ', h('b', {}, String(n('open')))), h('span', {}, 'Done ', h('b', {}, String(n('done') + n('dismissed')))))),
    h('div', { class: 'wrap' }, h('table', {},
      h('thead', {}, h('tr', {},
        h('th', { scope: 'col', style: 'width:90px' }, 'Severity'), h('th', { scope: 'col' }, 'TODO'),
        h('th', { scope: 'col' }, 'Implement in'), h('th', { scope: 'col' }, 'State'), h('th', { scope: 'col' }, 'Added'))),
      tbody)),
    h('p', { class: 'hint' }, 'A TODO that waits for a branch turns red ("Ready to do") and raises the banner on every tab once that branch is merged into the chosen target branch.'));
}

async function setTodo(t, status) {
  try {
    await api('PUT', `/api/todos/${t.id}`, { status });
    await reload();
    say(`TODO marked ${status}`);
  } catch (e) {
    say(errText(e), true);
  }
}

// ---------- Repos tab + git auto-sync ----------

function syncText() {
  if (!SYNC || !state.data.repos.length) return '';
  const failed = Object.values(SYNC.repos).filter(r => !r.ok).length;
  const base = SYNC.running ? 'Syncing…' : SYNC.lastRun ? `Synced ${localTime(SYNC.lastRun)}` : 'Not synced yet';
  return failed ? `${base} · ${failed} repo${failed > 1 ? 's' : ''} failed` : base;
}

async function syncNow(repoId) {
  try {
    await api('POST', '/api/sync', repoId ? { repoId } : {});
    SYNC = { ...SYNC, running: true };
    const el = document.getElementById('syncInfo');
    if (el) el.textContent = syncText();
    say('Sync started');
  } catch (e) {
    say(errText(e), true);
  }
}

// Picks up changes the server made on its own (after a push, or on the timer).
async function pollSync() {
  try {
    const s = await api('GET', '/api/sync');
    const changed = SYNC && s.version !== SYNC.version;
    // Do not redraw under the user's cursor; the next poll retries.
    const busy = dlg.open || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
    if (changed && busy) return;
    SYNC = s;
    if (changed) await reload();
    else {
      const el = document.getElementById('syncInfo');
      if (el) el.textContent = syncText();
    }
  } catch {
    // Server restarting; try again on the next tick.
  }
}

function reposView() {
  const repos = state.data.repos;
  return h('section', { role: 'tabpanel' },
    h('div', { class: 'card' },
      h('h2', {}, 'Auto-sync from git'),
      h('p', { class: 'gsum' }, 'Add a repo with its GitHub URL and the branches your work gets merged into. Your local clone is found automatically.'),
      h('ul', {},
        h('li', {}, 'A few seconds after you push, the branch and your commits show up in the Ledger (only your own commits).'),
        h('li', {}, `Every ${SYNC?.minutes ?? 5} minutes every commit is checked against your target branches: merged, cherry-picked, or not yet.`),
        h('li', {}, 'Entries you added by hand are matched by repo + branch and filled in, never overwritten.')),
      h('div', { style: 'margin-top:12px' }, tb('+ Add repo', () => openForm('repos'), true))),
    h('div', { class: 'wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Repo', 'Local clone', 'Target branches', 'Last sync'].map(x => h('th', { scope: 'col' }, x)))),
      h('tbody', {}, repos.length ? repos.map(r => {
        const s = SYNC?.repos?.[r.id];
        return h('tr', {},
          h('td', {},
            h('div', { class: 'title' }, r.name),
            h('div', { class: 'muted' }, h('a', { href: `https://${normUrl(r.url)}`, target: '_blank', rel: 'noopener' }, r.url)),
            acts(['↻ Sync', () => syncNow(r.id)], ['Edit', () => openForm('repos', r)], ['Delete', () => del('repos', r, r.name), true])),
          h('td', { class: 'cut' }, r.path ? h('code', {}, r.path)
            : h('span', { class: 'warnt' }, 'Not found: using a copy in data/repos (timer only)')),
          h('td', {}, (r.targets || []).map(t => h('span', { class: 'chip' }, t))),
          h('td', {}, s ? [
            h('div', { class: s.ok ? 'okt' : 'badt' }, s.ok ? `OK · ${localTime(s.at)}` : `Failed · ${localTime(s.at)}`),
            h('div', { class: 'muted' }, s.ok
              ? `${s.branches} checked · ${s.skipped || 0} done (skipped) · ${s.added} added · ${s.updated} updated · ${Math.round((s.ms || 0) / 1000)}s`
              : s.error),
            s.warnings?.length ? h('ul', { class: 'notes' }, s.warnings.map(w => h('li', {}, w))) : null,
          ] : h('span', { class: 'muted' }, 'Not synced yet')));
      }) : h('tr', {}, h('td', { colspan: '4', class: 'empty' }, 'No repos yet. Add one to start auto-sync.'))))));
}

// ---------- Settings tab ----------

function field(label, input, { required, hint } = {}) {
  return h('div', { class: 'fld' },
    h('label', { for: input.id }, label, required ? h('span', { class: 'req', 'aria-hidden': 'true' }, ' *') : null),
    input,
    hint ? h('small', {}, hint) : null);
}

function settingsView() {
  const file = h('input', { type: 'file', id: 'impFile', accept: '.js,.json' });
  const pathInp = h('input', { id: 'impPath', value: STATUS.defaults.seedPath });
  const doImport = async e => {
    const b = e.currentTarget;
    if (!confirm('Import replaces ALL current ledger data (it is soft-deleted, not erased). Repos are kept. Continue?')) return;
    b.disabled = true;
    try {
      const body = file.files[0] ? { text: await file.files[0].text() } : { path: pathInp.value };
      const r = await api('POST', '/api/import', body);
      await reload();
      say(`Imported ${r.imported.items} items, ${r.imported.branches} branches, ${r.imported.commits} commits, ${r.imported.todos} TODOs`);
    } catch (err) {
      say(errText(err), true);
    } finally {
      b.disabled = false;
    }
  };
  const link = (label, href, download) => h('a', { class: 'tb', href, download }, label);
  const others = state.data.branches.filter(b => b.owner === 'other').length;
  const whoChoice = (value, title, desc) => h('label', { class: 'choice' },
    h('input', {
      type: 'radio', name: 'show', value, checked: showWho() === value,
      onchange: () => { localStorage.setItem(WHO_KEY, value); say(value === 'all' ? 'Showing everyone\'s branches' : 'Showing only your branches'); },
    }),
    h('span', {}, h('b', {}, title), h('small', {}, desc)));
  return h('section', { role: 'tabpanel', class: 'cards' },
    h('div', { class: 'card' }, h('h2', {}, 'Show'),
      h('p', { class: 'gsum' }, 'Which branches the Ledger shows. Git sync marks each branch as created by you or by someone else; fix a wrong one with Edit on the branch (Created by).'),
      h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Show branches', style: 'grid-template-columns:repeat(2,1fr)' },
        whoChoice('mine', 'Only mine', 'Branches you created (default).'),
        whoChoice('all', 'Everyone', `Also other people's branches${others ? ` (${others} now)` : ''}.`))),
    h('div', { class: 'card' }, h('h2', {}, 'Storage'), h('p', { class: 'gsum' }, storageLabel(STATUS.storage)),
      tb('Change storage', () => renderSetup(true))),
    h('div', { class: 'card' }, h('h2', {}, 'Import'),
      h('p', { class: 'gsum' }, 'Load release_ledger.data.js or an exported .json. Pick a file, or leave it empty to read the path below.'),
      h('div', { class: 'fgrid' }, field('File', file), field('Or path on this machine', pathInp)),
      h('div', { style: 'margin-top:12px' }, tb('Import (replace all)', doImport, true))),
    h('div', { class: 'card' }, h('h2', {}, 'Export'),
      h('p', { class: 'gsum' }, 'Same format as .kiro/tasks/release_ledger.data.js.'),
      h('div', { class: 'toolbar' }, link('Download data.js', '/api/export.js', 'release_ledger.data.js'), link('Download JSON', '/api/export', 'release_ledger.json'))));
}

// ---------- Setup (first open, or Settings > Change storage) ----------

function renderSetup(canCancel) {
  const d = STATUS.defaults;
  const current = STATUS.storage?.type || 'json';
  const inp = (id, attrs) => h('input', { id, name: id, ...attrs });
  const choice = (val, title, desc) => h('label', { class: 'choice' },
    h('input', { type: 'radio', name: 'type', value: val, checked: val === current }),
    h('span', {}, h('b', {}, title), h('small', {}, desc)));

  const dockerOut = h('pre', { class: 'out', hidden: true });
  const startDocker = async e => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = 'Starting… (first run downloads the image)';
    try {
      const r = await api('POST', '/api/docker/up');
      dockerOut.textContent = r.output || 'Container is running.';
      say('Docker PostgreSQL is running');
    } catch (err) {
      dockerOut.textContent = err.message;
      say('Could not start the container', true);
    } finally {
      dockerOut.hidden = false;
      b.disabled = false;
      b.textContent = 'Start container';
    }
  };

  const submit = h('button', { type: 'submit', class: 'tb primary' }, 'Use this storage');
  const form = h('form', { class: 'card cards' },
    h('h2', {}, canCancel ? 'Change storage' : 'Where should the ledger be stored?'),
    h('p', { class: 'gsum' }, 'You can change this later in Settings.'),
    STATUS.error ? h('p', { class: 'alert', role: 'alert' }, `The saved storage could not be opened: ${STATUS.error}`) : null,
    h('div', { class: 'choices', role: 'radiogroup', 'aria-label': 'Storage' },
      choice('json', 'JSON file', 'One file on this machine. No database needed.'),
      choice('docker', 'Docker PostgreSQL', 'A PostgreSQL 16 container from this project.'),
      choice('postgres', 'PostgreSQL', 'Your own PostgreSQL server.')),
    h('div', { 'data-for': 'json', class: 'fgrid' },
      h('div', { class: 'wide' }, field('JSON file path', inp('path', { value: d.jsonPath, required: true }), { required: true, hint: 'Relative to the app folder, or an absolute path. Created if missing.' }))),
    h('div', { 'data-for': 'docker' },
      h('p', { class: 'gsum' }, `Uses ${d.docker.user}@${d.docker.host}:${d.docker.port}/${d.docker.database} from docker-compose.yml. Docker Desktop must be running.`),
      h('button', { type: 'button', class: 'tb', onclick: startDocker }, 'Start container'),
      dockerOut),
    h('div', { 'data-for': 'postgres', class: 'fgrid' },
      field('Host', inp('host', { value: 'localhost', required: true }), { required: true }),
      field('Port', inp('port', { type: 'number', min: '1', max: '65535', value: '5432', required: true }), { required: true }),
      field('Database', inp('database', { required: true }), { required: true }),
      field('User', inp('user', { value: 'postgres', required: true, autocomplete: 'username' }), { required: true }),
      field('Password', inp('password', { type: 'password', autocomplete: 'current-password' }), { hint: 'Saved in config.json on this machine.' }),
      h('label', { class: 'check' }, inp('ssl', { type: 'checkbox' }), 'Use SSL (verified certificate)')),
    h('div', { class: 'fgrid', style: 'margin-top:14px' },
      h('label', { class: 'check wide' }, inp('importSeed', { type: 'checkbox', checked: !canCancel }), 'Import an existing ledger file into this storage'),
      h('div', { class: 'wide' }, field('Ledger file', inp('seedPath', { value: d.seedPath }), { hint: 'release_ledger.data.js or an exported .json. Replaces ledger data already in the chosen storage.' }))),
    h('div', { class: 'toolbar', style: 'margin:16px 0 0; justify-content:flex-end' },
      canCancel ? tb('Cancel', () => renderMain()) : null,
      submit));

  const sync = () => {
    const t = form.elements.type.value;
    for (const box of form.querySelectorAll('[data-for]')) {
      const on = box.dataset.for === t;
      box.hidden = !on;
      for (const i of box.querySelectorAll('input')) i.disabled = !on;
    }
  };
  form.addEventListener('change', sync);

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const f = form.elements;
    const type = f.type.value;
    const body = { type, importSeed: f.importSeed.checked, seedPath: f.seedPath.value };
    if (type === 'json') body.path = f.path.value;
    if (type === 'postgres') {
      body.pg = { host: f.host.value, port: f.port.value, database: f.database.value, user: f.user.value, password: f.password.value, ssl: f.ssl.checked };
    }
    if (body.importSeed && canCancel && !confirm('Importing replaces all ledger data in the chosen storage. Continue?')) return;
    submit.disabled = true;
    try {
      const r = await api('POST', '/api/setup', body);
      say(`Storage ready: ${storageLabel(r.storage)}${r.imported ? ` · imported ${r.imported.items} items, ${r.imported.commits} commits, ${r.imported.todos} TODOs` : ''}`);
      await start();
    } catch (err) {
      say(errText(err), true);
    } finally {
      submit.disabled = false;
    }
  });

  $app.replaceChildren(
    h('header', { class: 'top' }, h('div', {}, h('h1', {}, 'Release Ledger'), h('p', {}, 'Feature / ticket → repo → branch with its commits'))),
    h('main', {}, form));
  sync();
}

// ---------- Generic form (dialog) built from the schema ----------

const VIA_OPTIONS = [['', 'Not there yet'], ['merge', 'Merged'], ['squash', 'Squash merged'], ['cherry-pick', 'Cherry-picked'],
  ['fast-forward', 'Fast-forward'], ['rebase', 'Rebased'], ['direct-push', 'Direct push'], ['n/a', 'Not required']];

// One control per target branch instead of raw "target=via" lines:
//   in_targets (commit)  -> a dropdown per target (Not there yet / Merged / Cherry-picked / ... / Not required)
//   skip_targets (branch) -> a "Not required" checkbox per target
// Returns null when no target is known yet (the plain text box is used then).
function targetPicker(f, val, branch) {
  const cur = new Map((val || []).map(x => (f.name === 'in_targets' ? [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)] : [x, true])));
  const list = [...new Set([...allTargets(), ...cur.keys()])];
  if (!list.length) return null;
  const skipped = new Set(branch?.skip_targets || []);

  if (f.name === 'skip_targets') {
    const boxes = list.map(t => [t, h('input', { type: 'checkbox', id: `f_skip_${t}`, checked: cur.has(t) })]);
    return {
      el: h('fieldset', { class: 'targets' }, h('legend', {}, f.label),
        boxes.map(([t, box]) => h('label', { class: 'check', for: box.id }, box, h('code', {}, t), h('span', { class: 'muted' }, 'not required')))),
      value: () => boxes.filter(([, box]) => box.checked).map(([t]) => t),
    };
  }

  const sels = list.map(t => {
    const v = cur.get(t) || '';
    const s = h('select', { id: `f_in_${t}` }, VIA_OPTIONS.map(([o, label]) => h('option', { value: o, selected: v === o }, label)));
    if (v && !VIA_OPTIONS.some(([o]) => o === v)) s.append(h('option', { value: v, selected: true }, v)); // keep unusual values
    return [t, s];
  });
  return {
    el: h('fieldset', { class: 'targets' }, h('legend', {}, 'Status per target branch'),
      sels.map(([t, s]) => h('div', { class: 'trow' },
        h('label', { for: s.id }, h('code', {}, t)),
        s,
        skipped.has(t) ? h('span', { class: 'muted' }, 'branch: not required') : null))),
    value: () => sels.filter(([, s]) => s.value).map(([t, s]) => `${t}=${s.value}`),
  };
}

// defaults: prefilled values for a new row (e.g. the repo when adding a branch from a repo row).
function openForm(coll, row, parentId, defaults = {}) {
  const def = SCHEMA[coll];
  const fields = def.fields.filter(f => !f.hidden); // hidden = filled by the server
  const errs = {};
  const getters = {}; // custom value readers (per-target pickers); default = form.elements[name].value
  const wide = f => f.type === 'textarea' || f.type === 'list';
  const branchOf = coll === 'commits' ? state.data.branches.find(b => b.id === (row ? row.branch_id : parentId)) : null;
  const inputs = fields.map(f => {
    const id = `f_${f.name}`;
    const val = row ? row[f.name] : defaults[f.name] ?? f.default ?? (f.type === 'enum' && f.required ? f.options[0] : null);
    if (f.name === 'in_targets' || f.name === 'skip_targets') {
      const picker = targetPicker(f, val, branchOf);
      if (picker) {
        getters[f.name] = picker.value;
        errs[f.name] = h('div', { class: 'err', id: `e_${f.name}` });
        return h('div', { class: 'fld wide' }, picker.el, f.name === 'skip_targets' ? h('small', {}, f.hint) : null, errs[f.name]);
      }
    }
    const common = { id, name: f.name, required: !!f.required, 'aria-describedby': `e_${f.name}` };
    let el;
    if (f.type === 'enum') {
      const opts = f.required ? f.options : ['', ...f.options.filter(Boolean)];
      el = h('select', common, opts.map(o => h('option', { value: o, selected: (val ?? '') === o }, o || '—')));
    } else if (wide(f)) {
      el = h('textarea', { ...common, rows: 3, value: f.type === 'list' ? (val || []).join('\n') : val ?? '' });
    } else {
      el = h('input', {
        ...common,
        type: f.type === 'int' ? 'number' : 'text',
        min: f.type === 'int' ? '0' : null,
        value: val ?? '',
        list: f.suggest ? `dl_${f.name}` : null,
        placeholder: f.type === 'datetime' ? '2026-11-27T10:30+05:30' : null,
      });
    }
    errs[f.name] = h('div', { class: 'err', id: `e_${f.name}` });
    return h('div', { class: `fld${wide(f) ? ' wide' : ''}` },
      f.type === 'datetime' ? h('button', { type: 'button', class: 'now', onclick: () => { el.value = nowIso(); } }, 'now') : null,
      h('label', { for: id }, f.label, f.required ? h('span', { class: 'req', 'aria-hidden': 'true' }, ' *') : null),
      el,
      f.suggest ? h('datalist', { id: `dl_${f.name}` }, f.suggest.map(s => h('option', { value: s }))) : null,
      f.hint ? h('small', {}, f.hint) : null,
      errs[f.name]);
  });

  // Tickets live on the branch's item (feature/ticket row); edit them here for convenience.
  const brItem = coll === 'branches' && row ? state.data.items.find(i => i.id === row.item_id) : null;
  if (brItem) {
    const tf = SCHEMA.items.fields.find(f => f.name === 'tickets');
    errs.tickets = h('div', { class: 'err', id: 'e_tickets' });
    inputs.push(h('div', { class: 'fld wide' },
      h('label', { for: 'f_tickets' }, 'Tickets'),
      h('textarea', { id: 'f_tickets', name: 'tickets', rows: 3, 'aria-describedby': 'e_tickets', value: (brItem.tickets || []).join('\n') }),
      h('small', {}, tf.hint, ' Shared by every branch in this item.'), errs.tickets));
  }

  const save = h('button', { type: 'submit', class: 'tb primary' }, 'Save');
  const form = h('form', { novalidate: true },
    h('div', { class: 'dbody' }, h('div', { class: 'fgrid' }, inputs)),
    h('div', { class: 'dfoot' }, tb('Cancel', () => dlg.close()), save));

  form.addEventListener('submit', async e => {
    e.preventDefault();
    for (const [k, el] of Object.entries(errs)) { el.textContent = ''; form.elements[k]?.removeAttribute?.('aria-invalid'); }
    const body = Object.fromEntries(fields.map(f => [f.name, getters[f.name] ? getters[f.name]() : form.elements[f.name].value]));
    save.disabled = true;
    save.textContent = coll === 'repos' ? 'Finding your clone…' : 'Saving…';
    try {
      if (row) {
        if (brItem) await api('PUT', `/api/items/${brItem.id}`, { tickets: form.elements.tickets.value });
        await api('PUT', `/api/${coll}/${row.id}`, body);
      } else await api('POST', `/api/${coll}`, { ...body, parentId });
      dlg.close();
      // Keep the new row visible: open its parents.
      if (parentId && coll === 'branches') {
        state.open.add(parentId);
        state.open.add(`${parentId}::${body.repo}`);
      } else if (parentId) {
        const b = state.data.branches.find(x => x.id === parentId);
        if (b) [b.item_id, `${b.item_id}::${b.repo}`, b.id].forEach(x => state.open.add(x));
      }
      await reload();
      say(`${def.label} saved`);
    } catch (err) {
      let first = null;
      if (err.fields && !Array.isArray(err.fields)) {
        for (const [k, v] of Object.entries(err.fields)) {
          if (!errs[k]) continue;
          errs[k].textContent = v;
          const el = form.elements[k];
          if (el?.setAttribute) {
            el.setAttribute('aria-invalid', 'true');
            first = first || el;
          }
        }
      }
      if (first) first.focus();
      say(err.message, true);
    } finally {
      save.disabled = false;
      save.textContent = 'Save';
    }
  });

  dlg.replaceChildren(
    h('div', { class: 'dhead' },
      h('h2', { id: 'dlg-title' }, `${row ? 'Edit' : 'New'} ${def.label.toLowerCase()}`),
      tb('Close', () => dlg.close())),
    form);
  dlg.showModal();
  form.elements[fields[0].name].focus();
}

// ---------- Group branches into one item (feature / ticket) ----------

// Moves the given branches into another item, or into a new one. fromItemId: the item they come from.
function openMove(branchIds, fromItemId, heading) {
  const G = groups();
  const from = state.data.items.find(i => i.id === fromItemId);
  const moving = state.data.branches.filter(b => branchIds.includes(b.id));
  const emptiesSource = (G.br.get(fromItemId) || []).every(b => branchIds.includes(b.id));
  const tickets = new Set([...(from?.tickets || []).map(ticketId), ...moving.map(b => (/(?:^|\D)(\d{5,6})(?!\d)/.exec(b.branch) || [])[1]).filter(Boolean)]);
  // Items sharing a ticket or a branch-name prefix come first as suggestions.
  const score = it => {
    if (it.id === fromItemId) return -1;
    const brs = G.br.get(it.id) || [];
    if ((it.tickets || []).some(t => tickets.has(ticketId(t)))) return 2;
    if (moving.some(m => brs.some(b => m.branch.startsWith(`${b.branch}-`) || b.branch.startsWith(`${m.branch}-`) || b.branch === m.branch))) return 1;
    return 0;
  };
  const items = state.data.items.map(it => ({ it, s: score(it) })).filter(x => x.s >= 0).sort((a, b) => b.s - a.s || a.it.title.localeCompare(b.it.title));

  const q = h('input', { type: 'search', id: 'mv_q', placeholder: 'Search items by title, ticket, branch…' });
  const list = h('div', { class: 'mvlist', role: 'radiogroup', 'aria-label': 'Target item' });
  const newTitle = h('input', { id: 'mv_new', placeholder: 'Title of the new item, e.g. #64962 Document expiry' });
  const err = h('div', { class: 'err' });
  const draw = () => {
    const s = q.value.trim().toLowerCase();
    const rows = items.filter(({ it }) => !s || [it.title, ...(it.tickets || []), ...(G.br.get(it.id) || []).map(b => b.branch)].join(' ').toLowerCase().includes(s)).slice(0, 80);
    list.replaceChildren(
      h('label', { class: 'mvrow' }, h('input', { type: 'radio', name: 'mv', value: '__new' }), h('b', {}, '+ New item'), h('span', { class: 'muted' }, 'type a title below')),
      ...rows.map(({ it, s: sc }) => h('label', { class: 'mvrow' },
        h('input', { type: 'radio', name: 'mv', value: it.id }),
        h('span', { class: 'chip kind' }, it.kind), h('span', { class: 'title' }, it.title),
        (it.tickets || []).length ? h('span', { class: 'muted' }, `#${it.tickets.map(ticketId).join(', #')}`) : null,
        h('span', { class: 'muted' }, `${(G.br.get(it.id) || []).length} branches`),
        sc > 0 ? h('span', { class: 'badge merged' }, 'suggested') : null)));
  };
  q.addEventListener('input', draw);
  draw();

  const save = h('button', { type: 'submit', class: 'tb primary' }, 'Move');
  const form = h('form', { novalidate: true },
    h('div', { class: 'dbody' },
      h('p', { class: 'gsum' }, `Moving ${moving.map(b => `${b.repo} / ${b.branch}`).join(', ')}${emptiesSource && from ? ` (all branches of "${from.title}")` : ''}. Commits and merges move with them.`),
      h('div', { class: 'fld' }, h('label', { for: 'mv_q' }, 'Into item'), q),
      list,
      h('div', { class: 'fld', style: 'margin-top:10px' }, h('label', { for: 'mv_new' }, 'New item title'), newTitle),
      err),
    h('div', { class: 'dfoot' }, tb('Cancel', () => dlg.close()), save));

  form.addEventListener('submit', async e => {
    e.preventDefault();
    err.textContent = '';
    const pick = form.querySelector('input[name=mv]:checked')?.value;
    if (!pick) { err.textContent = 'Choose an item, or "+ New item".'; return; }
    if (pick === '__new' && !newTitle.value.trim()) { err.textContent = 'Type a title for the new item.'; newTitle.focus(); return; }
    // The emptied item is removed only with your OK (an auto-added one goes without asking).
    const removeEmpty = emptiesSource && from && (from.summary === 'Added by git sync'
      || confirm(`"${from.title}" will have no branches left. Delete that item?`));
    save.disabled = true;
    try {
      let itemId = pick;
      if (pick === '__new') {
        const created = await api('POST', '/api/items', {
          title: newTitle.value.trim(), kind: tickets.size ? 'ticket' : 'feature', status: from?.status || 'in-progress',
          // Keep the source item's ticket lines (with links), plus ticket numbers found in the branch names.
          tickets: [...(from?.tickets || []), ...[...tickets].filter(t => !(from?.tickets || []).some(x => ticketId(x) === t))],
          owner: from?.owner || null,
        });
        itemId = created.id;
      }
      const r = await api('POST', '/api/branches/move', { ids: branchIds, itemId, removeEmpty });
      dlg.close();
      state.open.add(itemId);
      for (const b of moving) state.open.add(`${itemId}::${b.repo}`);
      await reload();
      say(`Moved ${r.moved} branch${r.moved === 1 ? '' : 'es'}${r.removed ? ' · empty item removed' : ''}`);
    } catch (ex) {
      err.textContent = errText(ex);
    } finally {
      save.disabled = false;
    }
  });

  dlg.replaceChildren(h('div', { class: 'dhead' }, h('h2', { id: 'dlg-title' }, heading), tb('Close', () => dlg.close())), form);
  dlg.showModal();
  q.focus();
}

async function autoGroup() {
  if (!confirm('Group the branches the git sync added (one item each) into related items?\n\nRules: same branch name in another repo, the branch it was derived from (x-v2-sandbox → x-v2), or the same ticket number. Items you made by hand are never removed.')) return;
  try {
    const r = await api('POST', '/api/items/autogroup');
    await reload();
    say(r.moved ? `Grouped ${r.moved} branch${r.moved === 1 ? '' : 'es'} · ${r.removed} empty item${r.removed === 1 ? '' : 's'} removed` : 'Nothing to group');
  } catch (e) {
    say(errText(e), true);
  }
}

// Local time with offset, e.g. 2026-11-27T10:30+05:30 (same style as the ledger file).
function nowIso() {
  const d = new Date();
  const p = n => String(Math.abs(n)).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}${off >= 0 ? '+' : '-'}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}

async function del(coll, row, name) {
  const kids = SCHEMA[coll].children.length ? ` and everything under it (${SCHEMA[coll].children.join(', ')})` : '';
  if (!confirm(`Delete ${SCHEMA[coll].label.toLowerCase()} "${name}"${kids}?`)) return;
  try {
    await api('DELETE', `/api/${coll}/${row.id}`);
    await reload();
    say(`${SCHEMA[coll].label} deleted`);
  } catch (e) {
    say(errText(e), true);
  }
}

start();
