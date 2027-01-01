import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { ROOT } from '../src/ffprobe.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { cleanupUpdates } from '../src/update-cleanup.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(ROOT, 'test', 'clipper-cleanup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = path.join(root, '.clipper-updates');
  await fs.mkdir(store);
  const file = name => path.join(store, name);
  const save = (active, backup) => fs.writeFile(file('active.json'), JSON.stringify({ active, backup }));
  async function add(name = 'deadlock-tiktok-clipper') {
    const id = randomUUID();
    await fs.mkdir(file(id));
    await fs.writeFile(path.join(file(id), 'package.json'), JSON.stringify({ name }));
    return id;
  }
  return { root, store, file, save, add };
}

test('successive updates retain the running copy, rollback and original installation', async t => {
  const { root, store, file, save, add } = await fixture(t);
  const keep = ['launcher.mjs', 'data', 'bin', 'output'];
  for (const name of keep) await fs.writeFile(path.join(root, name), 'untouched');
  let active = null;
  for (let i = 0; i < 5; i++) {
    const next = await add();
    await save(next, active);
    await cleanupUpdates(root, file(next));
    assert.deepEqual((await fs.readdir(store)).sort(), ['active.json', next, active].filter(Boolean).sort());
    active = next;
  }
  for (const name of keep) assert.equal(await fs.readFile(path.join(root, name), 'utf8'), 'untouched');
});

test('rollback removes failed copy, interrupted extraction, ZIP and temporary pointer only', async t => {
  const { root, store, file, save, add } = await fixture(t);
  const interrupted = randomUUID();
  await fs.mkdir(file(interrupted));
  await fs.mkdir(path.join(file(interrupted), 'src'));
  await fs.writeFile(file(interrupted + '.zip'), 'partial');
  const tmp = file('active.json.' + randomUUID());
  await fs.writeFile(tmp, 'partial');
  await fs.utimes(tmp, 1, 1);
  const fresh = 'active.json.' + randomUUID();
  await fs.writeFile(file(fresh), 'pending');
  await add();
  const foreign = await add('other');
  await fs.writeFile(file('notes.zip'), 'unrelated');
  await fs.mkdir(file('user'));
  await save(null, null);
  await cleanupUpdates(root, root);
  assert.deepEqual((await fs.readdir(store)).sort(), ['active.json', fresh, foreign, 'notes.zip', 'user'].sort());
});

test('older launcher can commit after ready without losing the previous version', async t => {
  const { root, store, file, save, add } = await fixture(t);
  const old = await add(), previous = await add(), current = await add();
  await save(previous, old);
  let signal;
  const ready = new Promise(resolve => { signal = resolve; });
  const cleaning = cleanupUpdates(root, file(current), { ready: signal });
  await ready;
  const tmp = file('pending');
  await fs.writeFile(tmp, JSON.stringify({ active: current, backup: previous }));
  await fs.rename(tmp, file('active.json'));
  await cleaning;
  assert.deepEqual((await fs.readdir(store)).sort(), ['active.json', current, previous].sort());
});

test('missing, corrupt or inconsistent activation state never authorizes deletion', async t => {
  const { root, file, save, add } = await fixture(t);
  const a = await add(), b = await add(), c = await add();
  await cleanupUpdates(root, file(a));
  await fs.writeFile(file('active.json'), '{');
  await assert.rejects(cleanupUpdates(root, file(a)), SyntaxError);
  await save(a, '../bad');
  await cleanupUpdates(root, file(a));
  await save(b, null);
  await cleanupUpdates(root, file(a));
  for (const id of [a, b, c]) await fs.access(file(id));
});

test('cleanup skips linked version folders and linked update stores', async t => {
  const { root, store, file, save, add } = await fixture(t);
  const id = await add();
  const link = file(randomUUID());
  await fs.symlink(file(id), link, 'junction');
  await save(id, null);
  await cleanupUpdates(root, file(id));
  assert.ok((await fs.lstat(link)).isSymbolicLink());
  const stale = await add();
  const real = path.join(root, 'other');
  await fs.rename(store, real);
  await fs.symlink(real, store, 'junction');
  await cleanupUpdates(root, file(id));
  await fs.access(file(stale));
});
