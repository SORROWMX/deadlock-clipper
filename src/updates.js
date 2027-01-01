import { createHash, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { INSTALL_ROOT, ROOT } from './ffprobe.js';

export const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
export const RELEASES = 'https://github.com/SORROWMX/deadlock-clipper/releases';
export const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAs9xevRWVFTpzeOCvhG1usmDRA3H+AObXE1JgADV8OVw=
-----END PUBLIC KEY-----`;
export const portable = Boolean(process.send && process.env.CLIPPER_INSTALL_ROOT &&
  !existsSync(path.join(INSTALL_ROOT, '.git')) && process.platform === 'win32');
const maxBytes = 16 * 1024 * 1024;
const semver = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;

export function newer(a, b) {
  if (!semver.test(a) || !semver.test(b)) throw new Error('Некорректная версия.');
  const right = b.split('.').map(Number);
  for (const [i, n] of a.split('.').map(Number).entries()) {
    if (n !== right[i]) return n > right[i];
  }
  return false;
}

export function readManifest({ payload, signature }, key = PUBLIC_KEY) {
  if (typeof payload !== 'string' || typeof signature !== 'string' ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64'))) {
    throw new Error('Подпись релиза недействительна.');
  }
  const m = JSON.parse(payload);
  if (m.product !== 'deadlock-clipper-lite' || typeof m.version !== 'string' || !semver.test(m.version) ||
      !Number.isSafeInteger(m.size) || m.size < 1 || m.size > maxBytes || !/^[a-f0-9]{64}$/.test(m.sha256) ||
      typeof m.notes !== 'string') throw new Error('Некорректные данные релиза.');
  return m;
}

export function checkArchive(bytes, manifest) {
  if (bytes.length !== manifest.size || createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) {
    throw new Error('Контрольная сумма архива не совпала.');
  }
}

async function download(url, limit, timeout) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), cache: 'no-store' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('GitHub вернул HTTP ' + response.status);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    if ((size += chunk.length) > limit) throw new Error('Превышен размер файла обновления.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

let cached, pending;
export async function latest(force = false, timeout = 15000) {
  const age = Date.now() - (cached?.at || 0);
  if (age < (force ? 10000 : 3600000)) return cached.manifest;
  if (!pending) pending = download(RELEASES + '/latest/download/update.json', 65536, timeout)
    .then(bytes => {
      const manifest = readManifest(JSON.parse(bytes.toString('utf8')));
      cached = { at: Date.now(), manifest };
      return manifest;
    }).finally(() => { pending = null; });
  return pending;
}

export async function stageUpdate(version, { automatic = false } = {}) {
  if (!portable) throw new Error('Для обновления запустите установленную сборку через start.bat.');
  const m = await latest(true);
  if (m.version !== version || !newer(version, VERSION)) throw new Error('Проверьте версию ещё раз.');
  const bytes = await download(RELEASES + '/download/v' + version + '/DeadlockClipper-lite.zip', m.size, automatic ? 15000 : 90000);
  checkArchive(bytes, m);
  const id = randomUUID();
  const store = path.join(INSTALL_ROOT, '.clipper-updates');
  const folder = path.join(store, id);
  const archive = folder + '.zip';
  await fs.mkdir(store, { recursive: true });
  await fs.mkdir(folder);
  try {
    await fs.writeFile(archive, bytes, { flag: 'wx' });
    await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath $env:CLIPPER_ZIP -DestinationPath $env:CLIPPER_STAGE"],
      { windowsHide: true, timeout: 60000, env: { ...process.env, CLIPPER_ZIP: archive, CLIPPER_STAGE: folder } });
    const pkg = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'));
    if (pkg.version !== version || pkg.name !== 'deadlock-tiktok-clipper') throw new Error('Неверная версия в архиве.');
    for (const name of ['src/server.js', 'public/app.js', 'public/index.html', 'public/styles.css']) {
      await fs.access(path.join(folder, name));
    }
    return id;
  } catch (error) {
    await fs.rm(folder, { recursive: true, force: true });
    throw error;
  } finally { await fs.unlink(archive).catch(() => {}); }
}
