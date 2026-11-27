'use strict';

// Git auto-sync. Each repo is configured with only its GitHub URL and the target branches the user merges into.
// - The local clone of that URL is found automatically (any remote of the clone may point to it, e.g. a fork setup).
// - Your pushed branches (any remote of the clone, your commits only) are added to the ledger a few seconds
//   after each push (reflog watcher), and every repo is fetched + re-checked on a timer so merges show up.
// - Every commit is checked against each target branch: merged, cherry-picked, or not there yet.
// Only read-only git commands are used, plus `git fetch` (updates remote-tracking refs, never your files).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { validate, ticketId } = require('./schema');

const ROOT = path.resolve(__dirname, '..');
const REPOS_DIR = path.join(ROOT, 'data', 'repos');
// ponytail: only remote branches with a commit in the last 90 days are scanned; raise it for older history.
const DAYS = 90;
const MAX_REFLOG = 30;
const US = '\x1f';
const RS = '\x1e';
const LOG_FMT = '%x1e%H%x1f%h%x1f%an%x1f%cI%x1f%s%x1f%b%x1f';

function git(cwd, args, timeout = 120000) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      // Never wait on a credential prompt; English output for --shortstat parsing.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.code === 'ENOENT') return reject(new Error('git was not found on PATH'));
      const detail = String(stderr || err.message).trim().split(/\r?\n/).slice(-2).join(' ');
      reject(new Error(`git ${args[0]}: ${detail}`));
    });
  });
}

// --- pure helpers (covered by test/check.js) ---

// https://github.com/Org/Repo.git, git@github.com:Org/Repo, ssh://git@github.com/Org/Repo -> github.com/org/repo
const normUrl = u => String(u || '').trim().toLowerCase()
  .replace(/^[a-z+]+:\/\//, '')
  .replace(/^[^@/]+@/, '')
  .replace(/^([^/:]+):(?!\d)/, '$1/')
  .replace(/\/+$/, '')
  .replace(/\.git$/, '');

const repoName = url => (normUrl(url).split('/').pop() || 'repo').replace(/[^\w.-]/g, '-').slice(0, 100);

function parseRemotes(configText) {
  const out = [];
  let cur = null;
  for (const raw of String(configText).split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[\s*remote\s+"(.+)"\s*\]$/.exec(line);
    if (sec) { cur = sec[1]; continue; }
    if (line.startsWith('[')) { cur = null; continue; }
    const kv = /^url\s*=\s*(.+)$/i.exec(line);
    if (cur && kv) out.push({ name: cur, url: kv[1].trim() });
  }
  return out;
}

function parseLog(out) {
  return out.split(RS).slice(1).map(rec => {
    const [full, hash, author, committedAt, subject, body = '', rest = ''] = rec.split(US);
    const num = re => { const m = re.exec(rest); return m ? Number(m[1]) : 0; };
    return {
      full: full.toLowerCase(),
      hash,
      author: (author || '').slice(0, 100) || null,
      committed_at: committedAt || null,
      message: (subject || '').slice(0, 1000) || '(no subject)',
      changes: body.split(/\r?\n/)
        .map(l => l.replace(/^\s*[-*•]\s*/, '').trim())
        .filter(l => l && !/^[\w-]+-by:/i.test(l))
        .map(l => l.slice(0, 1000))
        .slice(0, 30),
      files: num(/(\d+) files? changed/),
      insertions: num(/(\d+) insertions?\(/),
      deletions: num(/(\d+) deletions?\(/),
    };
  });
}

// `git log -g --date=iso-strict --format=%H%x1f%gd%x1f%gs` -> oldest first.
function parseReflog(out) {
  return out.split(/\r?\n/).filter(Boolean).map(line => {
    const [sha, sel = '', subject = ''] = line.split(US);
    const m = /@\{(.+)\}$/.exec(sel);
    return { sha, at: m ? m[1] : null, push: /^update by push/.test(subject) };
  }).filter(e => e.at).reverse();
}

const ticketOf = name => (/(?:^|\D)(\d{5,6})(?!\d)/.exec(name) || [])[1] || null;

// Same "not required" rules as the Ledger (public/app.js isMergeCommit / autoSkipOf), so the sync does not
// keep checking targets a branch or commit never has to reach.
const isMergeCommit = c => /^Merge (branch|remote-tracking branch|pull request|commit|tag)\b/i.test(c.message || '');
function notRequired(br, order = []) {
  const cut = String(br.cut_parent || '');
  const i = order.findIndex(t => cut === t || cut.endsWith(`/${t}`));
  return new Set([...(br.skip_targets || []), ...(i >= 0 ? order.slice(i + 1) : [])]);
}

// Used only by the Ledger's "Auto-group" button (never by the sync itself).
// Which existing item a branch belongs to, so related branches land in one item (first rule that matches):
//   1. the same branch name in another repo            (feature/x in backend and admin)
//   2. the branch it was derived from, longest name    (fix/x-v2-sandbox -> fix/x-v2 -> fix/x)
//   3. an item with the same ticket number              (ticket 81529 in the name)
// selfItemId: the branch's current item, never returned. live: ids of items that still exist (optional).
function groupTarget(b, branches, items, selfItemId = null, live = null) {
  const ok = id => id && id !== selfItemId && (!live || live.has(id));
  const same = branches.find(x => x.branch === b.branch && x.repo !== b.repo && ok(x.item_id));
  if (same) return same.item_id;
  const parent = branches
    .filter(x => x.branch !== b.branch && b.branch.startsWith(`${x.branch}-`) && ok(x.item_id))
    .sort((x, y) => y.branch.length - x.branch.length)[0];
  if (parent) return parent.item_id;
  const ticket = ticketOf(b.branch);
  const byTicket = ticket && items.find(it => (it.tickets || []).map(ticketId).includes(ticket) && ok(it.id));
  return byTicket ? byTicket.id : null;
}
const prOf = subject => (/#(\d+)/.exec(subject || '') || [])[1] || null;
const isEmpty = v => v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
const targetKey = line => String(line).split('=')[0];

const valid = (c, input, partial) => {
  const r = validate(c, input, { partial });
  if (!r.ok) throw new Error(`${c}: ${Object.entries(r.errors).map(([k, e]) => `${k} ${e}`).join(', ')}`);
  return r.value;
};

// --- finding the local clone ---

async function remotesOfDir(dir) {
  try {
    let gitDir = path.join(dir, '.git');
    if ((await fs.promises.stat(gitDir)).isFile()) { // worktree / submodule: ".git" file points elsewhere
      const m = /^gitdir:\s*(.+)$/m.exec(await fs.promises.readFile(gitDir, 'utf8'));
      if (!m) return [];
      gitDir = path.resolve(dir, m[1].trim());
      const common = await fs.promises.readFile(path.join(gitDir, 'commondir'), 'utf8').catch(() => null);
      if (common) gitDir = path.resolve(gitDir, common.trim());
    }
    return parseRemotes(await fs.promises.readFile(path.join(gitDir, 'config'), 'utf8'));
  } catch {
    return [];
  }
}

const SKIP_DIRS = new Set(['node_modules', 'windows', 'program files', 'program files (x86)', 'programdata', 'appdata',
  'system volume information', 'library', 'bin', 'obj', 'build', 'dist', 'vendor', 'pods']);

// Same repo on the same host, different owner: a fork (e.g. github.com/me/x vs github.com/org/x).
const sameRepo = (a, b) => {
  const [x, y] = [normUrl(a).split('/'), normUrl(b).split('/')];
  return x[0] === y[0] && x[x.length - 1] === y[y.length - 1];
};

// Breadth-first search for a folder whose git remotes include `url` (exact), else a clone of a fork of it.
// Reads .git/config only (no git calls).
// ponytail: bounded to depth 4 and 30,000 folders per call; if a clone lives deeper, type its path in the form.
async function detectClone(url, roots) {
  const want = normUrl(url);
  const start = roots || [path.resolve(ROOT, '..', '..'), os.homedir(), path.parse(ROOT).root];
  const seen = new Set();
  let fork = null;
  let budget = 30000;
  for (const root of start) {
    let level = [path.resolve(root)];
    for (let depth = 0; depth <= 4 && level.length && budget > 0; depth++) {
      const next = [];
      for (const dir of level) {
        const key = dir.toLowerCase();
        if (seen.has(key) || budget-- <= 0) continue;
        seen.add(key);
        const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
        if (entries.some(e => e.name === '.git')) {
          const remotes = await remotesOfDir(dir);
          if (remotes.some(r => normUrl(r.url) === want)) return dir;
          if (!fork && remotes.some(r => sameRepo(r.url, url))) fork = dir;
          continue; // do not walk inside other repos
        }
        for (const e of entries) {
          const n = e.name.toLowerCase();
          if (e.isDirectory() && !n.startsWith('.') && !n.startsWith('$') && !SKIP_DIRS.has(n)) next.push(path.join(dir, e.name));
        }
      }
      level = next;
    }
  }
  return fork;
}

// Fills name (from the URL) and path (detected) before a repo row is saved.
async function completeRepo(value, old) {
  const out = { ...value };
  const url = value.url ?? old?.url;
  out.name = repoName(url);
  const urlChanged = old && value.url !== undefined && normUrl(value.url) !== normUrl(old.url);
  const pathGiven = !isEmpty(value.path) && value.path !== old?.path;
  if (!pathGiven && (urlChanged || isEmpty(value.path ?? old?.path))) out.path = await detectClone(url);
  return out;
}

// --- repo access ---

async function setRemote(dir, name, url) {
  const cur = await git(dir, ['remote', 'get-url', name]).then(s => s.trim(), () => null);
  if (cur === null) await git(dir, ['remote', 'add', name, url]);
  else if (cur !== url) await git(dir, ['remote', 'set-url', name, url]);
}

// Local clone when one was found; otherwise a bare copy in data/repos/<name> (checked on the timer only).
async function prepare(repo) {
  if (repo.path) {
    const dir = path.resolve(repo.path);
    if (!fs.existsSync(dir)) throw new Error(`Folder not found: ${dir}`);
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim();
    const urls = (await git(dir, ['config', '--get-regexp', '^remote\\..*\\.url$']).catch(() => ''))
      .split(/\r?\n/).map(l => /^remote\.(.+)\.url\s+(.+)$/.exec(l.trim())).filter(Boolean);
    const hit = urls.find(m => normUrl(m[2]) === normUrl(repo.url));
    if (hit) return { cwd: dir, gitDir, local: true, remote: hit[1] };
    // Clone of a fork only: target branches are fetched from the URL into refs/release-ledger/* (see syncRepo).
    if (urls.some(m => sameRepo(m[2], repo.url))) return { cwd: dir, gitDir, local: true, remote: null };
    throw new Error(`No remote in ${dir} points to ${repo.url} or a fork of it`);
  }
  const dir = path.join(REPOS_DIR, repo.name || repoName(repo.url));
  if (!fs.existsSync(path.join(dir, 'HEAD'))) {
    await fs.promises.mkdir(dir, { recursive: true });
    await git(dir, ['init', '--bare', '--quiet']);
  }
  await setRemote(dir, 'origin', repo.url);
  return { cwd: dir, gitDir: dir, local: false, remote: 'origin' };
}

// Name of the repo's default branch (e.g. main). `from` is a remote name or a URL.
async function defaultBranchName(cwd, from, remote) {
  if (remote) {
    const sym = await git(cwd, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]).then(s => s.trim(), () => '');
    if (sym) return sym.slice(`refs/remotes/${remote}/`.length);
  }
  const ls = await git(cwd, ['ls-remote', '--symref', from, 'HEAD'], 60000).catch(() => '');
  return (/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(ls) || [])[1] || null;
}

// Branches you pushed from this clone in the last DAYS: read straight from the reflog files
// (logs/refs/remotes/<remote>/<branch>, lines "old new who <ts> <tz>\tupdate by push").
async function pushedRefs(gitDir, since) {
  const root = path.join(gitDir, 'logs', 'refs', 'remotes');
  const out = new Set();
  const walk = async dir => {
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(p); continue; }
      const text = await fs.promises.readFile(p, 'utf8').catch(() => '');
      const hit = text.split(/\r?\n/).some(l => {
        const [head, msg = ''] = l.split('\t');
        return msg.startsWith('update by push') && Number(head.split(' ').slice(-2)[0]) >= since;
      });
      if (hit) out.add(`refs/remotes/${path.relative(root, p).split(path.sep).join('/')}`);
    }
  };
  await walk(root);
  return out;
}

// Where the local branch was created ("branch: Created from ..." = first line of logs/refs/heads/<name>).
// Commits before that point belong to the branch it was cut from, so they are not yours to track.
async function forkOf(gitDir, name) {
  const text = await fs.promises.readFile(path.join(gitDir, 'logs', 'refs', 'heads', ...name.split('/')), 'utf8').catch(() => '');
  const first = text.split(/\r?\n/)[0] || '';
  const [head, msg = ''] = first.split('\t');
  if (!msg.startsWith('branch: Created from')) return null;
  const from = msg.slice('branch: Created from'.length).trim();
  return { sha: head.split(' ')[1], from: from && from !== 'HEAD' ? from : null };
}

// Push time per commit = time of the first "update by push" reflog entry of the remote ref that contains it.
// Commits that first arrived by fetch (pushed elsewhere) stay null: unknown, not guessed.
async function pushTimes(cwd, ref, baseRef, wanted) {
  const out = await git(cwd, ['log', '-g', '--date=iso-strict', `-n${MAX_REFLOG}`, '--format=%H%x1f%gd%x1f%gs', ref]).catch(() => '');
  const entries = parseReflog(out);
  const times = new Map();
  const seen = new Set();
  for (const [i, e] of entries.entries()) {
    // The oldest entry of a capped reflog may hold commits pushed even earlier.
    const trusted = e.push && !(i === 0 && entries.length >= MAX_REFLOG);
    const shas = (await git(cwd, ['rev-list', e.sha, `^${baseRef}`]).catch(() => '')).split(/\r?\n/);
    for (const s of shas) {
      if (!wanted.has(s) || seen.has(s)) continue;
      seen.add(s);
      if (trusted) times.set(s, e.at);
    }
  }
  return times;
}

// The merge commit that brought `commit` into the target: first merge on the ancestry path that is not
// part of the branch itself (a "merge master into my branch" commit is not a merge into the target).
async function findMerge(cwd, commit, t, branchRef) {
  // (Excluding the branch with ^branchRef does not work: it also cuts the path through such inner merges.)
  const inner = new Set((await git(cwd, ['rev-list', '--merges', `${commit.full}..${branchRef}`]).catch(() => '')).split(/\r?\n/).filter(Boolean));
  const out = await git(cwd, ['log', '--ancestry-path', '--merges', '--reverse', '--abbrev=8', '--format=%H%x1f%h%x1f%cI%x1f%s',
    `${commit.full}..${t.ref}`]);
  const first = out.split(/\r?\n/).filter(Boolean).map(l => l.split(US)).find(([full]) => !inner.has(full));
  if (!first) return { target: t.key, via: 'fast-forward', pr: null, merge_commit: commit.hash, merged_at: null };
  const [, hash, at, subject] = first;
  return { target: t.key, via: 'merge', pr: prOf(subject), merge_commit: hash, merged_at: at || null };
}

async function loadIndex(store) {
  const [branches, commits, merges] = await Promise.all(['branches', 'commits', 'merges'].map(c => store.list(c)));
  const by = (rows, key) => {
    const m = new Map();
    for (const r of rows) {
      if (!m.has(r[key])) m.set(r[key], []);
      m.get(r[key]).push(r);
    }
    return m;
  };
  return {
    branch: new Map(branches.map(b => [`${b.repo}\0${b.branch}`, b])),
    commits: by(commits, 'branch_id'),
    merges: by(merges, 'branch_id'),
  };
}

async function syncRepo(store, idx, repo, { fetch, bases }) {
  const { cwd, gitDir, local, remote } = await prepare(repo);
  const name = repo.name || repoName(repo.url);
  const warnings = [];
  let fetched = false;
  if (fetch || !local) {
    try {
      await git(cwd, ['fetch', '--all', '--prune', '--quiet'], 300000);
      fetched = true;
    } catch (e) {
      if (!local) throw e;
      warnings.push(`Fetch failed, used local refs (${e.message})`);
    }
  }

  const exists = ref => git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(() => true, () => false);
  // remote = the clone's remote for the URL. null = fork-only clone: the URL's branches live in refs/release-ledger/*.
  const refOf = n => (remote ? `refs/remotes/${remote}/${n}` : `refs/release-ledger/${n}`);
  const cacheKey = `${cwd}\0${repo.url}`;
  if (!bases.has(cacheKey)) bases.set(cacheKey, await defaultBranchName(cwd, remote || repo.url, remote));
  const baseName = bases.get(cacheKey);
  if (!baseName) {
    bases.delete(cacheKey);
    throw new Error(`Default branch of ${repo.url} not found (no access, or offline?)`);
  }
  if (!remote && (fetch || !(await exists(refOf(baseName))))) {
    // Only the default + target branches of the URL, into a private ref namespace (your branches are untouched).
    const heads = new Set((await git(cwd, ['ls-remote', '--heads', repo.url], 60000)).split(/\r?\n/)
      .map(l => (l.split('\t')[1] || '').replace(/^refs\/heads\//, '')).filter(Boolean));
    const want = [baseName, ...(repo.targets || [])].filter(n => heads.has(n));
    if (want.length) await git(cwd, ['fetch', '--quiet', '--no-tags', '--force', repo.url, ...want.map(n => `refs/heads/${n}:${refOf(n)}`)], 300000);
  }
  const baseRef = refOf(baseName);
  if (!(await exists(baseRef))) throw new Error(`Default branch ${baseName} of ${repo.url} not fetched yet`);

  const targets = [];
  for (const key of repo.targets || []) {
    const ref = refOf(key);
    if (await exists(ref)) targets.push({ key, ref });
    else warnings.push(`Target ${key} not found on ${repo.url}`);
  }
  const email = (await git(cwd, ['config', 'user.email']).catch(() => '')).trim();
  if (!email) throw new Error('git config user.email is not set, so your commits cannot be picked out');

  // Your branches: in a local clone, the ones YOU pushed from it (reflog "update by push");
  // in the bare copy (no clone), the ones whose tip commit is yours. Newest copy per branch name.
  const since = Date.now() / 1000 - DAYS * 86400;
  const pushedSet = local ? await pushedRefs(gitDir, since) : null;
  const remotes = (await git(cwd, ['remote'])).split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
  const skip = new Set([baseName, ...(repo.targets || [])]);
  const newest = new Map();
  for (const line of (await git(cwd, ['for-each-ref', '--format=%(committerdate:unix) %(objectname) %(authoremail) %(refname)', 'refs/remotes'])).split(/\r?\n/)) {
    const [ts, sha, author, ref] = line.trim().split(' ');
    if (!ref) continue;
    if (pushedSet ? !pushedSet.has(ref) : author.toLowerCase() !== `<${email.toLowerCase()}>`) continue;
    const rest = ref.slice('refs/remotes/'.length);
    const r = remotes.find(x => rest.startsWith(`${x}/`));
    if (!r) continue;
    const b = { ts: Number(ts), sha, ref, name: rest.slice(r.length + 1) };
    if (b.name === 'HEAD' || skip.has(b.name) || b.ts < since) continue;
    const cur = newest.get(b.name);
    if (!cur || b.ts > cur.ts) newest.set(b.name, b);
  }

  const stats = { branches: 0, added: 0, updated: 0, skipped: 0 };
  for (const b of newest.values()) {
    // Already-done branches cost nothing: when the tip has not moved since the last sync, only the targets
    // that still have a commit without a value are checked; none left = the branch is skipped (no git calls).
    const known = idx.branch.get(`${name}\0${b.name}`);
    const tipSame = !!known && known.tip === b.sha.slice(0, 8);
    let runTargets = targets;
    if (tipSame) {
      const skip = notRequired(known, repo.targets);
      const rows = (idx.commits.get(known.id) || []).filter(c => !isMergeCommit(c));
      runTargets = targets.filter(t => !skip.has(t.key) && rows.some(c => !(c.in_targets || []).some(x => x.startsWith(`${t.key}=`))));
      if (!runTargets.length) {
        stats.skipped++;
        continue;
      }
    }

    // Exclude the default branch and, when known, everything before the local branch was created
    // (a branch cut from yap-sandbox would otherwise "own" every sandbox commit not yet in master).
    const created = local ? await forkOf(gitDir, b.name) : null;
    const fork = created && (await exists(created.sha)) ? created.sha : null;
    const limit = fork || baseRef;
    // ponytail: at most 200 commits per branch; a branch with more is almost certainly cut from another long-lived branch.
    const commits = parseLog(await git(cwd, ['log', '--no-merges', '-F', '-i', `--author=${email}`, '--abbrev=8', '-n200',
      `--format=${LOG_FMT}`, '--shortstat', b.ref, `^${baseRef}`, ...(fork ? [`^${fork}`] : [])]));
    if (!commits.length) continue;
    stats.branches++;

    // Per target: "merge" when the commit is an ancestor of it, "cherry-pick" when an equal patch is there.
    const status = new Map(commits.map(c => [c.full, {}]));
    const found = [];
    for (const t of runTargets) {
      const listed = new Map();
      for (const line of (await git(cwd, ['cherry', t.ref, b.ref, limit])).split(/\r?\n/)) {
        const m = /^([+-]) ([0-9a-f]{40,64})/.exec(line);
        if (m) listed.set(m[2], m[1]);
      }
      let newestMerged = null;
      for (const c of commits) {
        const mark = listed.get(c.full);
        const via = mark === undefined ? 'merge' : mark === '-' ? 'cherry-pick' : null;
        if (!via) continue;
        status.get(c.full)[t.key] = via;
        if (via === 'merge' && !newestMerged) newestMerged = c;
      }
      // ponytail: squash merges of several commits are not detected (no shared patch); set those by hand.
      if (newestMerged) found.push(await findMerge(cwd, newestMerged, t, b.ref));
    }
    // Push times and fork point only change when the branch moved.
    const pushed = local && !tipSame ? await pushTimes(cwd, b.ref, baseRef, new Set(commits.map(c => c.full))) : new Map();
    const forkPoint = tipSame ? known.fork_point
      : fork ? fork.slice(0, 8) : (await git(cwd, ['merge-base', baseRef, b.ref]).catch(() => '')).trim().slice(0, 8) || null;
    const cutFrom = created?.from || baseName;

    // Branch (and its item) by repo + branch name, so manual entries are reused.
    const key = `${name}\0${b.name}`;
    let br = idx.branch.get(key);
    if (!br) {
      // A new branch always gets its own item; group it by hand with Move / Group into… in the Ledger.
      const ticket = ticketOf(b.name);
      const item = await store.create('items', valid('items', {
        title: b.name, kind: ticket ? 'ticket' : 'branch', status: 'in-progress',
        tickets: ticket ? [ticket] : [], owner: commits[0].author, summary: 'Added by git sync',
      }));
      br = await store.create('branches', valid('branches', {
        repo: name, branch: b.name, tip: b.sha.slice(0, 8), cut_parent: cutFrom, fork_point: forkPoint,
      }), item.id);
      idx.branch.set(key, br);
      stats.added++;
    } else {
      const patch = {};
      if (br.tip !== b.sha.slice(0, 8)) patch.tip = b.sha.slice(0, 8);
      if (isEmpty(br.cut_parent)) patch.cut_parent = cutFrom;
      if (isEmpty(br.fork_point) && forkPoint) patch.fork_point = forkPoint;
      if (Object.keys(patch).length) {
        Object.assign(br, await store.update('branches', br.id, valid('branches', patch, true)));
        stats.updated++;
      }
    }

    // Commits: add new ones oldest first; existing ones only get empty fields / missing targets filled.
    const rows = idx.commits.get(br.id) || [];
    idx.commits.set(br.id, rows);
    for (const c of [...commits].reverse()) {
      const inTargets = Object.entries(status.get(c.full)).map(([k, via]) => `${k}=${via}`);
      const data = {
        hash: c.hash, message: c.message, author: c.author, committed_at: c.committed_at,
        pushed_at: pushed.get(c.full) || null, changes: c.changes, files: c.files,
        insertions: c.insertions, deletions: c.deletions, in_targets: inTargets,
      };
      const row = rows.find(r => r.hash && c.full.startsWith(String(r.hash).toLowerCase()));
      if (!row) {
        rows.push(await store.create('commits', valid('commits', data), br.id));
        stats.added++;
        continue;
      }
      const patch = {};
      for (const k of ['pushed_at', 'author', 'committed_at', 'changes', 'files', 'insertions', 'deletions']) {
        if (isEmpty(row[k]) && !isEmpty(data[k])) patch[k] = data[k];
      }
      const have = new Set((row.in_targets || []).map(targetKey));
      const add = inTargets.filter(x => !have.has(targetKey(x)));
      if (add.length) patch.in_targets = [...(row.in_targets || []), ...add];
      if (Object.keys(patch).length) {
        Object.assign(row, await store.update('commits', row.id, valid('commits', patch, true)));
        stats.updated++;
      }
    }

    // Merges: one row per target + merge commit; a fast-forward is only recorded if the target has no merge yet.
    const ms = idx.merges.get(br.id) || [];
    idx.merges.set(br.id, ms);
    const same = (a, x) => a && x && a.slice(0, 7) === x.slice(0, 7);
    for (const m of found) {
      if (ms.some(x => x.target === m.target && (same(x.merge_commit, m.merge_commit) || m.via === 'fast-forward'))) continue;
      ms.push(await store.create('merges', valid('merges', m), br.id));
      stats.added++;
    }
  }
  return { stats, warnings, fetched, path: local ? cwd : null };
}

class GitSync {
  constructor(getStore, { minutes = 5 } = {}) {
    this.getStore = getStore;
    this.minutes = minutes;
    this.state = { running: false, lastRun: null, version: 0, repos: {} };
    this.current = null;
    this.again = null;
    this.timer = null;
    this.watchers = [];
    this.pokes = new Map();
    this.fetchedAt = new Map();
    this.bases = new Map();
    this.gen = 0;
  }

  status() {
    return { ...this.state, minutes: this.minutes };
  }

  stop() {
    this.gen++;
    clearInterval(this.timer);
    this.timer = null;
    for (const w of this.watchers) w.close();
    this.watchers = [];
    for (const t of this.pokes.values()) clearTimeout(t);
    this.pokes.clear();
  }

  // Call after the storage or the repo list changes: resets the timer and the push watchers, then syncs.
  async reload() {
    this.stop();
    const gen = this.gen;
    const store = this.getStore();
    if (!store) return;
    const repos = await store.list('repos');
    for (const r of repos.filter(x => !x.path)) {
      const found = await detectClone(r.url);
      if (gen !== this.gen) return;
      if (found) Object.assign(r, await store.update('repos', r.id, { path: found }));
    }
    if (gen !== this.gen) return;
    for (const id of Object.keys(this.state.repos)) if (!repos.some(r => r.id === id)) delete this.state.repos[id];
    this.bases.clear();
    this.state.version++;
    if (!repos.length) return;
    this.timer = setInterval(() => this.run().catch(() => {}), this.minutes * 60000);
    this.timer.unref();
    for (const r of repos) {
      if (!r.path) continue;
      try {
        const { gitDir } = await prepare(r);
        if (gen !== this.gen) return;
        // A push rewrites logs/refs/remotes/<remote>/<branch>.
        const dir = [path.join(gitDir, 'logs', 'refs', 'remotes'), path.join(gitDir, 'logs')].find(p => fs.existsSync(p));
        if (!dir) continue;
        const w = fs.watch(dir, { recursive: true }, () => this._poke(r.id));
        w.on('error', () => {});
        this.watchers.push(w);
      } catch {
        // The error is reported per repo by run().
      }
    }
    this.run().catch(() => {});
  }

  _poke(id) {
    clearTimeout(this.pokes.get(id));
    this.pokes.set(id, setTimeout(() => {
      this.pokes.delete(id);
      // Our own fetch also writes the reflog; ignore that echo.
      if (Date.now() - (this.fetchedAt.get(id) || 0) < 5000) return;
      this.run({ fetch: false, repoIds: [id] }).catch(() => {});
    }, 3000));
  }

  // One sync at a time; requests made while running are merged into one follow-up run.
  run(opts = {}) {
    const o = { fetch: opts.fetch !== false, repoIds: opts.repoIds || null };
    if (this.current) {
      const a = this.again;
      this.again = !a ? o : {
        fetch: a.fetch || o.fetch,
        repoIds: a.repoIds && o.repoIds ? [...new Set([...a.repoIds, ...o.repoIds])] : null,
      };
      return this.current;
    }
    this.current = this._run(o).finally(() => {
      this.current = null;
      const next = this.again;
      this.again = null;
      if (next) this.run(next).catch(() => {});
    });
    return this.current;
  }

  async _run({ fetch, repoIds }) {
    const store = this.getStore();
    if (!store) return;
    this.state.running = true;
    try {
      const repos = (await store.list('repos')).filter(r => !repoIds || repoIds.includes(r.id));
      if (!repos.length) return;
      const idx = await loadIndex(store);
      for (const r of repos) {
        const t0 = Date.now();
        try {
          const res = await syncRepo(store, idx, r, { fetch, bases: this.bases });
          if (res.fetched) this.fetchedAt.set(r.id, Date.now());
          this.state.repos[r.id] = { name: r.name, at: new Date().toISOString(), ok: true, ms: Date.now() - t0, ...res.stats, warnings: res.warnings };
        } catch (e) {
          this.state.repos[r.id] = { name: r.name, at: new Date().toISOString(), ok: false, ms: Date.now() - t0, error: e.message };
        }
      }
    } finally {
      this.state.running = false;
      this.state.lastRun = new Date().toISOString();
      this.state.version++;
    }
  }
}

module.exports = { GitSync, groupTarget, completeRepo, detectClone, normUrl, repoName, parseRemotes, parseLog, parseReflog, ticketOf, prOf };
