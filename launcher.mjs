import { fork } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = path.dirname(fileURLToPath(import.meta.url));
const store = path.join(root, '.clipper-updates');
const pointer = path.join(store, 'active.json');
const valid = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const directory = id => valid(id) ? path.join(store, id) : root;
let active = null, backup = null, child, stopping = false;
try {
  const saved = JSON.parse(await fs.readFile(pointer, 'utf8'));
  if (valid(saved.active)) active = saved.active;
  if (valid(saved.backup)) backup = saved.backup;
} catch (error) {
  if (error.code !== 'ENOENT') console.warn('Using bundled version:', error.message);
}

async function commit(id, previous) {
  const file = pointer + '.' + randomUUID();
  await fs.writeFile(file, JSON.stringify({ active: id, backup: previous }), { flag: 'wx' });
  await fs.rename(file, pointer);
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  stopping = true;
  child?.kill();
});

// Keep the existing pointer until the replacement has bound the port and
// loaded its state. An interrupted install can always start the last good copy.
function launch(id, candidate, rolledBack = false) {
  const proc = child = fork(path.join(directory(id), 'src', 'server.js'), [], {
    env: { ...process.env, CLIPPER_INSTALL_ROOT: root, CLIPPER_ROLLBACK: rolledBack ? '1' : '' },
    windowsHide: true,
  });
  let ready = false, next, committing = Promise.resolve();
  const watchdog = setTimeout(() => { if (!ready && id) proc.kill(); }, 30000);
  watchdog.unref();
  proc.on('error', error => console.error('Server failed:', error.message));
  proc.on('message', message => {
    if (message?.type === 'ready' && !ready) {
      clearTimeout(watchdog);
      ready = true;
      if (candidate || rolledBack) {
        const previous = candidate ? active : (id === active ? backup : null);
        committing = commit(id, previous).then(() => {
          active = id;
          backup = previous;
        }).catch(error => {
          console.error('Cannot activate update:', error.message);
          ready = false;
          proc.kill();
        });
      }
    }
    if (ready && message?.type === 'activate' && valid(message.id)) next = message.id;
  });
  proc.once('exit', async code => {
    clearTimeout(watchdog);
    await committing;
    if (stopping) return;
    if (code === 75 && next) return launch(next, true);
    if (!ready && id && !rolledBack) {
      console.warn('Update failed. Starting previous version.');
      return launch(candidate ? active : backup, false, true);
    }
    process.exitCode = code ?? 1;
  });
}
launch(active, false);
