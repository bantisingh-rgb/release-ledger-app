'use strict';

// Self-check: validation, JsonStore CRUD + cascade, and an import/export round-trip of the real ledger.
// Run: npm run check
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validate } = require('../src/schema');
const { JsonStore } = require('../src/stores/jsonStore');
const { parseLedgerText, loadLedgerFile, toFlat, toNested } = require('../src/import');
const { GitSync, groupTarget, completeRepo, detectClone, normUrl, parseRemotes, parseLog, parseReflog, ticketOf, prOf } = require('../src/sync');
const { execFileSync } = require('child_process');

// Builds a tiny remote + clone, pushes a feature branch, merges it into yap-sandbox and
// cherry-picks one commit into yap-production, then checks what the sync recorded.
async function gitScenario(dir) {
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try { run(dir, '--version'); } catch { return console.log('skipped git scenario: git not found'); }
  const remote = path.join(dir, 'remote.git');
  const work = path.join(dir, 'clones', 'work');
  const URL = 'https://github.com/demo-org/demo-repo.git';
  run(dir, 'init', '--bare', '--quiet', '-b', 'master', remote);
  run(dir, 'clone', '--quiet', remote, work);
  for (const [k, v] of [['user.email', 'me@example.com'], ['user.name', 'Me'], ['commit.gpgsign', 'false']]) run(work, 'config', k, v);
  // The clone's remote reads as a GitHub URL (what the user types); git maps it to the local bare repo.
  run(work, 'config', `url.${remote.replace(/\\/g, '/')}.insteadOf`, URL);
  run(work, 'remote', 'set-url', 'origin', URL);
  const commit = (file, msg, ...extra) => {
    fs.writeFileSync(path.join(work, file), `${file}\n`);
    run(work, 'add', file);
    run(work, ...extra, 'commit', '--quiet', '-m', msg);
  };
  commit('base.txt', 'base');
  run(work, 'push', '--quiet', 'origin', 'master');
  for (const b of ['yap-sandbox', 'yap-production']) run(work, 'push', '--quiet', 'origin', `master:${b}`);
  run(work, 'fetch', '--quiet', 'origin');
  run(work, 'switch', '--quiet', '-c', 'feature/81529-demo');
  commit('a.txt', 'Add A', '-c', 'user.email=me@example.com');
  commit('b.txt', 'Add B\n\n- second line of B');
  commit('c.txt', 'Other dev', '-c', 'user.email=other@example.com', '-c', 'user.name=Other');
  run(work, 'push', '--quiet', '-u', 'origin', 'feature/81529-demo');
  const shaA = run(work, 'rev-parse', 'HEAD~2').trim();
  run(work, 'switch', '--quiet', '-c', 'sb', 'origin/yap-sandbox');
  run(work, 'merge', '--quiet', '--no-ff', '-m', 'Merge pull request #7 from me/feature/81529-demo', 'feature/81529-demo');
  run(work, 'push', '--quiet', 'origin', 'sb:yap-sandbox');
  run(work, 'switch', '--quiet', '-c', 'pr', 'origin/yap-production');
  run(work, 'cherry-pick', shaA);
  run(work, 'push', '--quiet', 'origin', 'pr:yap-production');

  const s = new JsonStore(path.join(dir, 'sync.json'));
  await s.init();
  // Only URL + targets are given; the clone is found by its remote URL.
  assert.equal(await detectClone('git@github.com:Demo-Org/demo-repo', [dir]), work);
  assert.equal(await detectClone('https://github.com/upstream-org/demo-repo.git', [dir]), work, 'clone of a fork is found too');
  const value = validate('repos', { url: URL, targets: 'yap-sandbox\nyap-production' }).value;
  // Path pinned so the check does not scan the real disk; detection itself is asserted above.
  const repo = await completeRepo({ ...value, path: work });
  assert.equal(repo.name, 'demo-repo');
  await s.create('repos', repo);
  const sync = new GitSync(() => s);
  await sync.run();
  await sync.run(); // second run must not duplicate anything
  const st = Object.values(sync.status().repos)[0];
  assert.ok(st.ok, st.error);

  const branches = await s.list('branches');
  assert.equal(branches.length, 1, 'only the feature branch (targets and base are skipped)');
  const [item] = await s.list('items');
  assert.equal(item.kind, 'ticket');
  assert.deepEqual(item.tickets, ['81529']);
  const commits = await s.list('commits', branches[0].id);
  assert.deepEqual(commits.map(c => c.message), ['Add A', 'Add B'], 'own commits only, oldest first');
  assert.deepEqual(commits.map(c => c.in_targets), [['yap-sandbox=merge', 'yap-production=cherry-pick'], ['yap-sandbox=merge']]);
  assert.equal(branches[0].repo, 'demo-repo');
  assert.equal(branches[0].owner, 'me', 'a branch you created and pushed is marked as yours');
  assert.equal(branches[0].cut_parent, 'master', 'base = default branch of the repo');
  assert.deepEqual(commits[1].changes, ['second line of B']);
  assert.equal(commits[0].files, 1);
  assert.ok(commits.every(c => c.pushed_at), 'push time read from the reflog');
  const merges = await s.list('merges', branches[0].id);
  assert.equal(merges.length, 1);
  assert.equal(merges[0].target, 'yap-sandbox');
  assert.equal(merges[0].pr, '7');

  // A manual value is never overwritten by the sync.
  await s.update('commits', commits[1].id, { in_targets: ['yap-sandbox=merge', 'yap-production=n/a'] });
  await sync.run();
  assert.deepEqual((await s.get('commits', commits[1].id)).in_targets, ['yap-sandbox=merge', 'yap-production=n/a']);
  // Every commit now has a value for every target and the tip did not move: the branch costs no git calls.
  const st3 = Object.values(sync.status().repos)[0];
  assert.equal(st3.skipped, 1, 'finished branch is skipped');
  assert.equal(st3.branches, 0);
  sync.stop();
  await s.close();
  console.log('git scenario ok');
}

const LEDGER = path.resolve(__dirname, '..', '..', '..', '.kiro', 'tasks', 'release_ledger.data.js');

(async () => {
  // Validation
  let r = validate('items', { kind: 'feature', status: 'in-progress' });
  assert.equal(r.errors.title, 'Required');
  r = validate('items', { title: 'X', kind: 'nope', status: 'done' });
  assert.match(r.errors.kind, /one of/);
  r = validate('commits', { hash: 'abc', message: 'm', files: '-1', committed_at: 'yesterday' });
  assert.ok(r.errors.files && r.errors.committed_at);
  r = validate('branches', { repo: ' r ', branch: 'b', notes: 'a\n\n b ' });
  assert.deepEqual(r.value.notes, ['a', 'b']);
  assert.equal(r.value.repo, 'r');
  r = validate('todos', { status: 'done' }, { partial: true });
  assert.ok(r.ok);
  assert.deepEqual(Object.keys(r.value), ['status']);

  // JsonStore CRUD + cascade + persistence
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-check-'));
  try {
    const file = path.join(dir, 'ledger.json');
    const s = new JsonStore(file);
    await s.init();
    const it = await s.create('items', validate('items', { title: 'T', kind: 'ticket', status: 'in-qa' }).value);
    const br = await s.create('branches', validate('branches', { repo: 'r', branch: 'b' }).value, it.id);
    const cm = await s.create('commits', validate('commits', { hash: 'h1', message: 'm' }).value, br.id);
    await assert.rejects(s.create('commits', { hash: 'x', message: 'y' }, '00000000-0000-0000-0000-000000000000'), { status: 404 });
    assert.equal((await s.list('commits', br.id)).length, 1);
    assert.deepEqual((await s.update('commits', cm.id, { in_targets: ['main=merge'] })).in_targets, ['main=merge']);
    assert.equal(await s.update('commits', 'missing', {}), null);
    assert.equal(await s.remove('items', it.id), true);
    assert.equal(await s.get('commits', cm.id), null, 'delete cascades to commits');
    assert.equal((await s.list('branches')).length, 0);
    await s.close();
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.commits[0].is_deleted, true, 'soft delete keeps the row');

    // Parsing both file shapes
    assert.equal(parseLedgerText('{"items":[]}').items.length, 0);
    assert.equal(parseLedgerText('/* c */\nwindow.LEDGER = {"items":[{"a":1}]};\n').items.length, 1);
    assert.throws(() => parseLedgerText('alert(1)'), { status: 400 });
    assert.throws(() => toFlat({ items: [{ kind: 'feature', status: 'done' }] }), { status: 400 });

    // Round-trip of the real ledger
    if (fs.existsSync(LEDGER)) {
      const orig = await loadLedgerFile(LEDGER);
      const s2 = new JsonStore(path.join(dir, 'real.json'));
      await s2.init();
      await s2.replaceAll(toFlat(orig));
      const back = toNested(await s2.exportAll());
      await s2.close();
      const shape = l => l.items.map(i => [i.title, i.branches.map(b => [b.repo, b.branch, b.commits.map(c => [c.hash, Object.values(c.in || {}).filter(Boolean).sort()]), b.merges.length])]);
      // Old env keys become the branch's real target names (taken from its own merges).
      const sample = back.items.flatMap(i => i.branches).find(b => b.merges.some(m => m.target === 'yap-sandbox') && b.commits.some(c => c.in['yap-sandbox']));
      if (sample) assert.ok(!sample.commits.some(c => 'sandbox' in c.in), 'sandbox key mapped to yap-sandbox');
      assert.deepEqual(shape(back), shape(orig));
      assert.deepEqual(back.todos.map(t => [t.title, t.waitFor?.branch ?? null]), (orig.todos || []).map(t => [t.title, t.waitFor?.branch ?? null]));
      assert.doesNotThrow(() => toFlat(back), 'export can be imported again');
      console.log(`round-trip ok: ${orig.items.length} items, ${(orig.todos || []).length} todos`);
    } else {
      console.log(`skipped round-trip: ${LEDGER} not found`);
    }

    // Not-required rules in the export: cut from the first target skips the later ones; merge commits need no target;
    // a merge record pointing at the branch's own merge commit is dropped.
    const n2 = toNested({
      items: [{ id: 'i', title: 'T', kind: 'branch', status: 'in-qa' }],
      branches: [{ id: 'b', item_id: 'i', repo: 'r', branch: 'x-sandbox', cut_parent: 'upstream/yap-sandbox' }],
      commits: [{ branch_id: 'b', hash: 'aaaaaaa1', message: 'fix', in_targets: ['yap-sandbox=merge'] },
        { branch_id: 'b', hash: 'bbbbbbb2', message: "Merge branch 'master' into x-sandbox", in_targets: [] }],
      merges: [{ branch_id: 'b', target: 'yap-sandbox', via: 'merge', merge_commit: 'bbbbbbb2' },
        { branch_id: 'b', target: 'yap-sandbox', via: 'merge', merge_commit: 'ccccccc3', pr: '9' }],
      todos: [], repos: [{ name: 'r', url: 'https://github.com/o/r', targets: ['yap-sandbox', 'yap-production'] }],
    });
    const nb = n2.items[0].branches[0];
    assert.deepEqual(nb.commits.map(c => c.in), [{ 'yap-sandbox': 'merge', 'yap-production': 'n/a' }, { 'yap-sandbox': 'n/a', 'yap-production': 'n/a' }]);
    assert.deepEqual(nb.merges.map(m => m.mergeCommit), ['ccccccc3']);

    // Branch "not required for" targets export as n/a on commits without their own value.
    const nested = toNested({
      items: [{ id: 'i', title: 'T', kind: 'branch', status: 'in-qa' }],
      branches: [{ id: 'b', item_id: 'i', repo: 'r', branch: 'x', skip_targets: ['prod'] }],
      commits: [{ branch_id: 'b', hash: 'h1', in_targets: ['sandbox=merge'] }, { branch_id: 'b', hash: 'h2', in_targets: ['prod=cherry-pick'] }],
      merges: [], todos: [], repos: [],
    });
    assert.deepEqual(nested.items[0].branches[0].commits.map(c => c.in), [{ prod: 'n/a', sandbox: 'merge' }, { prod: 'cherry-pick' }]);

    // Grouping: same branch in another repo > derived branch (longest parent) > same ticket.
    const gBranches = [
      { id: 'b1', item_id: 'A', repo: 'backend', branch: 'fix/document-expiry' },
      { id: 'b2', item_id: 'B', repo: 'backend', branch: 'fix/document-expiry-v2' },
      { id: 'b3', item_id: 'C', repo: 'admin', branch: 'feature/81529-wallet' },
    ];
    const gItems = [{ id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'T', tickets: ['64962'] }];
    assert.equal(groupTarget({ repo: 'admin', branch: 'fix/document-expiry-v2' }, gBranches, gItems), 'B', 'same name, other repo');
    assert.equal(groupTarget({ repo: 'admin', branch: 'fix/document-expiry-v2-sandbox' }, gBranches, gItems), 'B', 'longest parent wins');
    assert.equal(groupTarget({ repo: 'admin', branch: 'fix/64962-renewal' }, gBranches, gItems), 'T', 'same ticket');
    assert.equal(groupTarget({ repo: 'admin', branch: 'feature/other' }, gBranches, gItems), null);
    assert.equal(groupTarget({ repo: 'backend', branch: 'fix/document-expiry-v2' }, gBranches, gItems, 'B'), 'A', 'never its own item');

    // Several tickets per item, each with an optional link; round-trips through the old ticketLinks format.
    const tk = validate('items', { title: 'T', kind: 'feature', status: 'in-qa', tickets: '81529 https://erp.example.com/t/81529\n70679' });
    assert.ok(tk.ok, JSON.stringify(tk.errors));
    assert.equal(validate('items', { title: 'T', kind: 'feature', status: 'in-qa', tickets: '81529 not-a-link' }).ok, false);
    const tkOut = toNested({ items: [{ id: 'i', ...tk.value }], branches: [], commits: [], merges: [], todos: [], repos: [] }).items[0];
    assert.deepEqual(tkOut.tickets, ['81529', '70679']);
    assert.deepEqual(tkOut.ticketLinks, { 81529: 'https://erp.example.com/t/81529' });
    assert.deepEqual(toFlat({ items: [{ ...tkOut, branches: [] }] }).items[0].tickets, ['81529 https://erp.example.com/t/81529', '70679']);

    // Sync parsers
    const log = parseLog('\x1eabc123\x1fabc1\x1fMe\x1f2026-11-27T10:00:00+05:30\x1fSubj\x1f- one\nSigned-off-by: x\n\x1f\n 2 files changed, 5 insertions(+), 1 deletion(-)\n');
    assert.deepEqual([log[0].hash, log[0].changes, log[0].files, log[0].insertions, log[0].deletions], ['abc1', ['one'], 2, 5, 1]);
    const rl = parseReflog('b\x1forigin/x@{2026-11-27T11:00:00+05:30}\x1fupdate by push\na\x1forigin/x@{2026-11-27T10:00:00+05:30}\x1ffetch: fast-forward\n');
    assert.deepEqual(rl.map(e => [e.sha, e.push]), [['a', false], ['b', true]]);
    assert.equal(ticketOf('fix/81529-wallet'), '81529');
    assert.equal(ticketOf('feature/montypay-qr'), null);
    assert.equal(prOf('Merge pull request #123 from a/b'), '123');
    const bad = validate('repos', { url: '--upload-pack=evil', targets: 'a..b', path: '-x' });
    assert.ok(bad.errors.url && bad.errors.targets && bad.errors.path, 'git-option / range injection rejected');
    assert.equal(validate('repos', { url: 'https://github.com/a/b' }).errors.targets, 'Required');
    assert.deepEqual(validate('repos', { url: 'https://github.com/a/b', targets: 'yap-sandbox, yap-production\nmain' }).value.targets,
      ['yap-sandbox', 'yap-production', 'main']);
    for (const u of ['https://github.com/Org/Repo.git', 'git@github.com:org/repo', 'ssh://git@github.com/org/repo/', 'https://user@github.com/org/repo']) {
      assert.equal(normUrl(u), 'github.com/org/repo', u);
    }
    assert.deepEqual(parseRemotes('[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@github.com:o/r.git\n\tfetch = +refs/heads/*:refs/remotes/upstream/*\n'),
      [{ name: 'upstream', url: 'git@github.com:o/r.git' }]);

    await gitScenario(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('check ok');
})().catch(e => {
  console.error(e);
  process.exit(1);
});
