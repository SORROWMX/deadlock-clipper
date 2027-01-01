import fs from 'node:fs/promises';
import path from 'node:path';
import { watch } from 'node:fs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const valid = id => id === null || (typeof id === 'string' && uuid.test(id));
const missing = error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
};

async function ownedFolder(folder, interrupted) {
  const contents = await fs.readdir(folder);
  if (!contents.length) return true;
  if (contents.some(name => !['bin', 'data', 'public', 'scripts', 'src', 'test',
    'install.bat', 'launcher.mjs', 'package.json', 'README.md', 'start.bat'].includes(name))) return false;
  const file = path.join(folder, 'package.json');
  const stat = await fs.lstat(file).catch(missing);
  if (!stat) return interrupted;
  if (!stat.isFile() || stat.size > 65536) return false;
  const pkg = JSON.parse(await fs.readFile(file, 'utf8'));
  return pkg.name === 'deadlock-tiktok-clipper';
}

// Older launchers replace active.json only after "ready". On Windows an
// open reader can block the rename. Arm the watcher before sending ready.
function activation(store) {
  return new Promise(resolve => {
    const watcher = watch(store, (event, name) => {
      if (name === 'active.json') finish(true);
    });
    const timer = setTimeout(() => finish(false), 5000);
    function finish(changed) {
      clearTimeout(timer);
      watcher.close();
      resolve(changed);
    }
    watcher.on('error', () => finish(false));
  });
}

async function readPointer(pointer) {
  const stat = await fs.lstat(pointer).catch(missing);
  if (!stat || !stat.isFile() || stat.size > 4096) return null;
  return fs.readFile(pointer, 'utf8');
}

export async function cleanupUpdates(installRoot, runningRoot, { ready, rollback } = {}) {
  const store = path.join(installRoot, '.clipper-updates');
  const running = runningRoot === installRoot ? null : path.basename(runningRoot);
  const pointer = path.join(store, 'active.json');
  let raw, changed;
  try {
    if (!valid(running) || (running && path.dirname(runningRoot) !== store)) return;
    const stat = await fs.lstat(store).catch(missing);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
    raw = await readPointer(pointer);
    if (ready && (rollback || (raw ? JSON.parse(raw).active : null) !== running)) {
      changed = activation(store);
    }
  } finally {
    ready?.();
  }
  if (changed) {
    if (!await changed) return;
    raw = await readPointer(pointer);
  }
  if (!raw) return;
  const { active, backup } = JSON.parse(raw);
  if (!valid(active) || !valid(backup) || active !== running || (active && active === backup)) return;
  const entries = await fs.readdir(store, { withFileTypes: true });
  const archives = new Set(entries.filter(e => e.isFile() && e.name.endsWith('.zip'))
    .map(e => e.name.slice(0, -4)).filter(id => uuid.test(id)));
  for (const entry of entries) {
    const { name } = entry;
    const folder = entry.isDirectory() && uuid.test(name);
    const archive = entry.isFile() && name.endsWith('.zip') && archives.has(name.slice(0, -4));
    const temp = entry.isFile() && name.startsWith('active.json.') && uuid.test(name.slice('active.json.'.length));
    if ((!folder && !archive && !temp) || name === active || name === backup) continue;
    const target = path.join(store, name);
    try {
      if (temp && Date.now() - (await fs.lstat(target)).mtimeMs < 60000) continue;
      if (folder && !(await ownedFolder(target, archives.has(name)))) continue;
      if (await fs.readFile(pointer, 'utf8') !== raw) return;
      await fs.rm(target, { recursive: folder, force: true });
    } catch (error) {
      console.warn('[update] Cannot clean', name, error.message);
    }
  }
}
