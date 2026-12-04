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

function git(cwd, args, timeout = 120000, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd, timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      // Never wait on a credential prompt; English output for --shortstat parsing.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...extraEnv },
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
// Stored branches whose start point was already checked at a given tip (per server run).
const startChecked = new Set();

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

/**
 * Who created a branch: "me" or "other". Strongest signal first:
 *  1. the first reflog entry of one of its remote-tracking refs is your push that created it;
 *  2. the local branch was created here (e.g. from HEAD or master), not checked out from <remote>/<same name>;
 *  3. otherwise the author of the branch's first own commit, counted from the parent it is closest to
 *     (the default branch or a target); with no own commit left (fully merged), its last non-merge commit.
 * git gc trims old reflog entries, which is why 3 is needed for older branches.
 */
async function ownerOf({ cwd, gitDir, local, name, refs, ref, parents, email }) {
  if (local) {
    for (const r of refs) {
      const line = (await fs.promises.readFile(path.join(gitDir, 'logs', ...r.split('/')), 'utf8').catch(() => '')).split(/\r?\n/)[0] || '';
      const [head, msg = ''] = line.split('\t');
      if (msg.startsWith('update by push') && /^0+$/.test(head.split(' ')[0] || '')) return 'me';
    }
    const created = await forkOf(gitDir, name);
    if (created) return created.from && created.from.endsWith(`/${name}`) ? 'other' : 'me';
  }
  let best = null;
  for (const p of parents) {
    const out = (await git(cwd, ['rev-list', '--count', '--first-parent', ref, `^${p}`]).catch(() => '')).trim();
    if (!/^\d+$/.test(out)) continue;
    const n = Number(out);
    if (!best || n < best.n) best = { p, n };
  }
  const out = best && best.n > 0
    ? await git(cwd, ['log', '--first-parent', '--reverse', '--format=%ae', ref, `^${best.p}`]).catch(() => '')
    : await git(cwd, ['log', '-1', '--no-merges', '--format=%ae', ref]).catch(() => '');
  const first = (out.split(/\r?\n/).find(Boolean) || '').trim().toLowerCase();
  return first && first === email.toLowerCase() ? 'me' : 'other';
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
  const refsByName = new Map(); // every remote-tracking ref per branch name (for the "created by" check)
  for (const line of (await git(cwd, ['for-each-ref', '--format=%(committerdate:unix) %(objectname) %(authoremail) %(refname)', 'refs/remotes'])).split(/\r?\n/)) {
    const [ts, sha, author, ref] = line.trim().split(' ');
    if (!ref) continue;
    const rest = ref.slice('refs/remotes/'.length);
    const r = remotes.find(x => rest.startsWith(`${x}/`));
    if (!r) continue;
    const refName = rest.slice(r.length + 1);
    if (!refsByName.has(refName)) refsByName.set(refName, []);
    refsByName.get(refName).push(ref);
    if (pushedSet ? !pushedSet.has(ref) : author.toLowerCase() !== `<${email.toLowerCase()}>`) continue;
    const b = { ts: Number(ts), sha, ref, name: refName };
    if (b.name === 'HEAD' || skip.has(b.name) || b.ts < since) continue;
    const cur = newest.get(b.name);
    if (!cur || b.ts > cur.ts) newest.set(b.name, b);
  }

  const parents = [baseRef, ...targets.map(t => t.ref)];
  const owner = (branchName, ref) => ownerOf({ cwd, gitDir, local, name: branchName, refs: refsByName.get(branchName) || [ref], ref, parents, email });

  // Where a branch starts. Walking its own first-parent line back from the tip, the first commit that is on the
  // first-parent line of the default branch or of a target is where it was cut; everything before belongs to
  // that parent (a branch cut from yap-sandbox must not "own" every sandbox commit that is not in master yet).
  // ponytail: a branch fast-forwarded into a target (no merge commit) then shows no own commits; set them by hand.
  const firstParentLines = [];
  for (const p of [{ name: baseName, ref: baseRef }, ...targets.map(t => ({ name: t.key, ref: t.ref }))]) {
    const out = await git(cwd, ['rev-list', '--first-parent', '-n', '20000', p.ref]).catch(() => '');
    firstParentLines.push({ name: p.name, set: new Set(out.split(/\r?\n/).filter(Boolean)) });
  }
  // Start point of a stored branch, best source first:
  //  1. where the branch was created on this PC (local reflog);
  //  2. the fork point stored with the branch, when it came from an import or was typed by hand
  //     (items git sync made itself are recomputed: their stored fork point may be from the old master-based sync);
  //  3. where the branch leaves the line of the default branch or a target (branchStart).
  async function startOf(branchName, ref, tip, br) {
    const created = local ? await forkOf(gitDir, branchName) : null;
    if (created && (await exists(created.sha))) return { sha: created.sha, parent: created.from && created.from !== 'HEAD' ? created.from : null };
    if (br && br.fork_point && tip) {
      const item = await store.get('items', br.item_id);
      if (item && item.summary !== 'Added by git sync') {
        const sha = (await git(cwd, ['rev-parse', '--verify', '--quiet', `${br.fork_point}^{commit}`]).catch(() => '')).trim();
        const inside = sha && await git(cwd, ['merge-base', '--is-ancestor', sha, tip]).then(() => true, () => false);
        if (inside) return { sha, parent: null, stored: true };
      }
    }
    return branchStart(ref);
  }

  async function branchStart(ref) {
    const out = await git(cwd, ['rev-list', '--first-parent', '-n', '3000', ref]).catch(() => '');
    for (const sha of out.split(/\r?\n/).filter(Boolean)) {
      const hit = firstParentLines.find(p => p.set.has(sha));
      if (hit) return { sha, parent: hit.name };
    }
    return null;
  }

  // Removes stored commits and merges of a branch that come from before its start point (from the branch it was
  // cut from). Commits after the start, and commits git no longer has, are kept.
  // Keeps only stored commits on the branch's own line (first-parent, after the start point). Removes the ones
  // from before the start (inherited from the branch it was cut from) and the ones that came in by merging
  // another branch in. Commits git does not know (typed by hand, rewritten history) are kept.
  async function dropInherited(br, start, tip) {
    // Start = tip (no own commit, e.g. fast-forwarded into a target): cannot tell, keep everything.
    if (!start || !tip || start === tip) return 0;
    const own = (await git(cwd, ['rev-list', '--first-parent', '-n', '5000', tip, `^${start}`]).catch(() => null));
    if (own === null) return 0;
    const ownList = own.split(/\r?\n/).filter(Boolean);
    const isOwn = hash => ownList.some(full => full.startsWith(String(hash).toLowerCase()));
    const known = async hash => !!hash && await git(cwd, ['cat-file', '-e', `${hash}^{commit}`]).then(() => true, () => false);
    let dropped = 0;
    const isOld = async hash => !!hash && await git(cwd, ['merge-base', '--is-ancestor', hash, start]).then(() => true, () => false);
    for (const c of idx.commits.get(br.id) || []) {
      if (!c.hash || isOwn(c.hash) || !(await known(c.hash))) continue;
      await store.remove('commits', c.id);
      dropped++;
    }
    for (const m of idx.merges.get(br.id) || []) {
      if (m.via === 'fast-forward' || !(await isOld(m.merge_commit))) continue;
      await store.remove('merges', m.id);
      dropped++;
    }
    if (dropped) {
      idx.commits.set(br.id, await store.list('commits', br.id));
      idx.merges.set(br.id, await store.list('merges', br.id));
    }
    return dropped;
  }

  const stats = { branches: 0, added: 0, updated: 0, skipped: 0 };
  for (const b of newest.values()) {
    // Already-done branches cost nothing: when the tip has not moved since the last sync, only the targets
    // that still have a commit without a value are checked; none left = the branch is skipped (no git calls).
    const known = idx.branch.get(`${name}\0${b.name}`);
    // Start point: created locally > stored (imported / by hand) > where it left its parent's line.
    const created = local ? await forkOf(gitDir, b.name) : null;
    const start = await startOf(b.name, b.ref, b.sha, known);
    const startSha = start?.sha || null;
    const startMoved = !!known && !!startSha && known.fork_point !== startSha.slice(0, 8);
    // Once per branch and tip (per server run): drop stored commits / merges from before the start point,
    // also when the start point did not change (rows left by an older sync that counted from master).
    if (known && startSha) {
      const checkKey = `${cwd}\0${known.id}\0${b.sha}`;
      if (!startChecked.has(checkKey)) {
        startChecked.add(checkKey);
        stats.updated += await dropInherited(known, startSha, b.sha);
      }
    }
    const tipSame = !!known && known.tip === b.sha.slice(0, 8) && !startMoved;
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

    // Only the branch's own line after its start point (commits merged in from other branches are not its own).
    const limit = startSha || baseRef;
    // ponytail: at most 200 commits per branch; a branch with more is almost certainly cut from another long-lived branch.
    const commits = parseLog(await git(cwd, ['log', '--first-parent', '--no-merges', '-F', '-i', `--author=${email}`, '--abbrev=8', '-n200',
      `--format=${LOG_FMT}`, '--shortstat', b.ref, `^${limit}`]));
    if (!commits.length) {
      if (known && startMoved) await store.update('branches', known.id, valid('branches', { fork_point: startSha.slice(0, 8) }, true));
      continue;
    }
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
    const forkPoint = startSha ? startSha.slice(0, 8)
      : tipSame ? known.fork_point : (await git(cwd, ['merge-base', baseRef, b.ref]).catch(() => '')).trim().slice(0, 8) || null;
    const cutFrom = created?.from && created.from !== 'HEAD' ? created.from : start?.parent || baseName;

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
        repo: name, branch: b.name, tip: b.sha.slice(0, 8), cut_parent: cutFrom, fork_point: forkPoint, owner: await owner(b.name, b.ref),
      }), item.id);
      idx.branch.set(key, br);
      stats.added++;
    } else {
      const patch = {};
      if (br.tip !== b.sha.slice(0, 8)) patch.tip = b.sha.slice(0, 8);
      // Start point found again (or corrected): parent and fork point follow it.
      if (forkPoint && br.fork_point !== forkPoint) {
        patch.fork_point = forkPoint;
        patch.cut_parent = cutFrom;
      } else if (isEmpty(br.cut_parent)) patch.cut_parent = cutFrom;
      if (isEmpty(br.owner)) patch.owner = await owner(b.name, b.ref);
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
  // Stored branches of this repo that the loop above did not visit (added earlier, imported, or by hand),
  // while they are still in the clone:
  //  - fill in "created by" once (a set value is never overwritten);
  //  - find their start point; when it differs from the stored one, drop the commits and merges from before it.
  for (const br of idx.branch.values()) {
    if (br.repo !== name || newest.has(br.branch)) continue;
    const refs = refsByName.get(br.branch);
    if (!refs?.length) continue;
    const ref = refs.find(r => r.startsWith(`refs/remotes/${remote}/`)) || refs[0];
    // Checked before at this tip and nothing to fill: skip (keeps the 5-minute sync cheap).
    const tipNow = (await git(cwd, ['rev-parse', ref]).catch(() => '')).trim();
    const cacheKey = `${cwd}\0${br.id}\0${tipNow}`;
    if (startChecked.has(cacheKey) && !isEmpty(br.owner)) continue;
    startChecked.add(cacheKey);
    const patch = {};
    if (isEmpty(br.owner)) patch.owner = await owner(br.branch, ref);
    const created = local ? await forkOf(gitDir, br.branch) : null;
    const start = await startOf(br.branch, ref, tipNow, br);
    if (start) stats.updated += await dropInherited(br, start.sha, tipNow);
    if (start && !start.stored && br.fork_point !== start.sha.slice(0, 8)) {
      patch.fork_point = start.sha.slice(0, 8);
      patch.cut_parent = created?.from && created.from !== 'HEAD' ? created.from : start.parent || br.cut_parent;
    }
    if (Object.keys(patch).length) {
      Object.assign(br, await store.update('branches', br.id, valid('branches', patch, true)));
      stats.updated++;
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

/**
 * Line-level check that a commit's changes are in `ref`, for when its patch no longer applies because the code
 * around it changed there. Per changed file:
 *  - deleted by the commit: the file must be gone in the target;
 *  - binary: the target file must be the same as after the commit;
 *  - text: every line the commit added must be in the target file, and every line it removed must not be there
 *    more often than in the file after the commit (it may still exist elsewhere in the file).
 * Lines are compared trimmed; lines with fewer than 3 visible characters ({, }, ...) are ignored.
 * ponytail: line matching, not a real diff3; a commit that only adds very common lines can match by chance.
 */
async function linesPresent(cwd, parent, full, ref) {
  const out = await git(cwd, ['diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', parent, full]).catch(() => '');
  if (!out.trim()) return false;
  const files = [];
  let cur = null;
  for (const line of out.split(/\r?\n/)) {
    const head = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (head) {
      cur = { path: head[2], added: [], removed: [], deleted: false, binary: false };
      files.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith('deleted file mode')) cur.deleted = true;
    else if (line.startsWith('Binary files')) cur.binary = true;
    else if (line.startsWith('+++') || line.startsWith('---')) continue;
    else if (line.startsWith('+')) cur.added.push(line.slice(1).trim());
    else if (line.startsWith('-')) cur.removed.push(line.slice(1).trim());
  }
  const significant = l => l.replace(/\s/g, '').length >= 3;
  const show = spec => git(cwd, ['show', spec]).then(s => s.split(/\r?\n/).map(l => l.trim()), () => null);
  const count = (lines, l) => lines.reduce((n, x) => n + (x === l ? 1 : 0), 0);
  let checked = 0;
  for (const f of files) {
    if (f.deleted) {
      if (await git(cwd, ['cat-file', '-e', `${ref}:${f.path}`]).then(() => true, () => false)) return false;
      checked++;
      continue;
    }
    if (f.binary) {
      const a = (await git(cwd, ['rev-parse', `${full}:${f.path}`]).catch(() => '')).trim();
      const b = (await git(cwd, ['rev-parse', `${ref}:${f.path}`]).catch(() => '')).trim();
      if (!a || a !== b) return false;
      checked++;
      continue;
    }
    const added = f.added.filter(significant);
    const removed = f.removed.filter(significant);
    if (!added.length && !removed.length) continue;
    const target = await show(`${ref}:${f.path}`);
    if (!target) return false;
    const after = removed.length ? (await show(`${full}:${f.path}`)) || [] : [];
    const targetSet = new Set(target);
    if (added.some(l => !targetSet.has(l))) return false;
    if (removed.some(l => count(target, l) > count(after, l))) return false;
    checked++;
  }
  return checked > 0;
}

// A commit in the target with the same title and the same files with the same added/removed counts
// (a copy that was edited a little for the target). Returns its short hash or null.
// ponytail: title + numstat match, not a content diff; two unrelated commits with both equal would match.
// filesOnly: compare only the file list (a copy edited for the target has different line counts).
async function sameCopy(cwd, full, ref, filesOnly = false) {
  const subject = (await git(cwd, ['log', '-1', '--format=%s', full]).catch(() => '')).trim();
  if (!subject) return null;
  const stat = h => git(cwd, ['show', '--numstat', '--no-renames', '--format=', h])
    .then(s => (filesOnly ? s.split(/\r?\n/).map(l => l.split('\t')[2]).filter(Boolean).sort().join('\n') : s.trim()), () => '');
  const want = await stat(full);
  if (!want) return null;
  // A GitHub squash merge keeps the title and adds " (#PR)", so compare titles without that suffix.
  const bare = s => s.replace(/ \(#\d+\)$/, '');
  const cands = (await git(cwd, ['log', ref, '--no-merges', '-n', '20', '--fixed-strings', `--grep=${bare(subject)}`, '--format=%H%x09%s']).catch(() => ''))
    .split(/\r?\n/).map(l => l.split('\t')).filter(([h, s]) => h && s && bare(s) === bare(subject));
  for (const [h, s] of cands) if (await stat(h) === want) return { hash: h.slice(0, 8), squash: s !== subject };
  return null;
}

/**
 * Checks one stored commit against its repo's target branches (or only `onlyTarget`), right now:
 *   merge        the commit itself is in the target (merged, or the branch was fast-forwarded into it);
 *   cherry-pick  a commit with the same patch is in the target (git cherry / patch-id);
 *   squash       its changes are already in the target's files although the commit is not (squash merge,
 *                manual copy): the commit's diff applies in reverse to the target, checked on a temporary
 *                index, so no working files are touched;
 *   not there    none of the above.
 * Updates the commit's status per target ("n/a" set by hand stays when the changes are not there) and adds the
 * merge record when a merge commit is found. Target branches are fetched first (remote-tracking refs only).
 */
async function checkCommit(store, commitId, onlyTarget = null) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const c = await store.get('commits', commitId);
  if (!c) throw fail(404, 'Commit not found');
  const br = await store.get('branches', c.branch_id);
  if (!br) throw fail(404, 'Branch not found');
  const repo = (await store.list('repos')).find(r => r.name === br.repo);
  if (!repo) throw fail(400, `Repo "${br.repo}" is not set up on the Repos tab`);
  const all = repo.targets || [];
  if (onlyTarget && !all.includes(onlyTarget)) throw fail(400, `"${onlyTarget}" is not a target branch of ${br.repo}`);
  const targets = onlyTarget ? [onlyTarget] : all;
  if (!targets.length) throw fail(400, `No target branches set for ${br.repo} (Repos tab)`);

  const { cwd, remote } = await prepare(repo);
  const refOf = n => (remote ? `refs/remotes/${remote}/${n}` : `refs/release-ledger/${n}`);
  const full = (await git(cwd, ['rev-parse', '--verify', '--quiet', `${c.hash}^{commit}`]).catch(() => '')).trim();
  if (!full) throw fail(404, `Commit ${c.hash} is not in the local clone of ${br.repo} (fetch or pull it first)`);

  const warnings = [];
  for (const t of targets) {
    const args = remote
      ? ['fetch', '--quiet', '--no-tags', remote, t]
      : ['fetch', '--quiet', '--no-tags', '--force', repo.url, `refs/heads/${t}:${refOf(t)}`];
    await git(cwd, args, 120000).catch(e => warnings.push(`Could not fetch ${t}, used the last fetched copy (${e.message})`));
  }

  const parent = (await git(cwd, ['rev-parse', '--verify', '--quiet', `${full}^`]).catch(() => '')).trim();
  let patchFile = null;
  const results = [];
  try {
    for (const t of targets) {
      const ref = refOf(t);
      if (!(await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).then(() => true, () => false))) {
        results.push({ target: t, via: null, how: `Branch ${t} not found` , error: true });
        continue;
      }
      if (await git(cwd, ['merge-base', '--is-ancestor', full, ref]).then(() => true, () => false)) {
        const m = await findMerge(cwd, { full, hash: c.hash }, { key: t, ref }, full).catch(() => null);
        const how = m && m.via === 'merge'
          ? `merged${m.pr ? ` by PR #${m.pr}` : ''} in ${m.merge_commit}${m.merged_at ? ` on ${m.merged_at.slice(0, 16).replace('T', ' ')}` : ''}`
          : 'the commit is in it (fast-forward / direct push)';
        results.push({ target: t, via: 'merge', how, merge: m });
        continue;
      }
      if (parent) {
        const out = await git(cwd, ['cherry', ref, full, parent]).catch(() => '');
        if (/^- /m.test(out)) {
          results.push({ target: t, via: 'cherry-pick', how: 'an equal commit is in it (cherry-picked)' });
          continue;
        }
        if (!patchFile) {
          const diff = await git(cwd, ['diff', '--binary', parent, full]);
          if (diff.trim()) {
            patchFile = path.join(os.tmpdir(), `ledger-check-${process.pid}-${Date.now()}.patch`);
            await fs.promises.writeFile(patchFile, diff);
          }
        }
        if (patchFile) {
          const index = path.join(os.tmpdir(), `ledger-check-${process.pid}-${Date.now()}.index`);
          const env = { GIT_INDEX_FILE: index };
          try {
            await git(cwd, ['read-tree', ref], 120000, env);
            const present = await git(cwd, ['apply', '--cached', '--check', '-R', patchFile], 120000, env).then(() => true, () => false);
            if (present) {
              results.push({ target: t, via: 'squash', how: 'its changes are already in it (squash merge or copied by hand)' });
              continue;
            }
          } finally {
            await fs.promises.rm(index, { force: true }).catch(() => {});
          }
        }
        const copy = await sameCopy(cwd, full, ref);
        if (copy) {
          results.push(copy.squash
            ? { target: t, via: 'squash', how: `squash-merged as ${copy.hash} (same title and files)` }
            : { target: t, via: 'cherry-pick', how: `a copy with the same title and files is in it (${copy.hash})` });
          continue;
        }
        // Same changes, different surroundings (the file changed around them in the target): compare lines.
        if (await linesPresent(cwd, parent, full, ref)) {
          results.push({ target: t, via: 'squash', how: 'its changed lines are in it (applied with other changes around them)' });
          continue;
        }
        // Last resort: same title and same files, but edited for the target (different line counts).
        const edited = await sameCopy(cwd, full, ref, true);
        if (edited) {
          results.push(edited.squash
            ? { target: t, via: 'squash', how: `squash-merged as ${edited.hash} (same title and files, edited while merging); check its diff` }
            : { target: t, via: 'cherry-pick', how: `an edited copy with the same title and files is in it (${edited.hash}); check its diff` });
          continue;
        }
      }
      results.push({ target: t, via: null, how: 'not there yet' });
    }
  } finally {
    if (patchFile) await fs.promises.rm(patchFile, { force: true }).catch(() => {});
  }

  // Store the result per target. "n/a" (not required, set by hand) is kept when the changes are not there.
  let lines = [...(c.in_targets || [])];
  for (const r of results) {
    if (r.error) continue;
    const key = `${r.target}=`;
    const cur = lines.find(x => x.startsWith(key));
    if (!r.via && cur === `${key}n/a`) continue;
    lines = lines.filter(x => !x.startsWith(key));
    if (r.via) lines.push(`${key}${r.via}`);
  }
  const updated = await store.update('commits', c.id, valid('commits', { in_targets: lines }, true));

  const merges = await store.list('merges', br.id);
  for (const r of results) {
    const m = r.merge;
    if (!m || m.via !== 'merge' || !m.merge_commit) continue;
    if (merges.some(x => x.target === m.target && String(x.merge_commit || '').slice(0, 7) === m.merge_commit.slice(0, 7))) continue;
    await store.create('merges', valid('merges', m), br.id);
  }
  return { commit: updated, results: results.map(({ merge, ...r }) => r), warnings };
}

module.exports = { GitSync, checkCommit, groupTarget, completeRepo, detectClone, normUrl, repoName, parseRemotes, parseLog, parseReflog, ticketOf, prOf };
