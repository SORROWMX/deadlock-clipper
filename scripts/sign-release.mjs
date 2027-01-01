import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { VERSION, readManifest } from '../src/updates.js';

if (process.argv[2] !== 'v' + VERSION) throw new Error('Release tag must match package.json');
const bytes = await readFile('dist/DeadlockClipper-lite.zip');
const key = createPrivateKey({ key: Buffer.from(process.env.CLIPPER_RELEASE_KEY, 'base64'), format: 'der', type: 'pkcs8' });
const payload = JSON.stringify({
  product: 'deadlock-clipper-lite', version: VERSION, size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  notes: (await readFile('RELEASE.md', 'utf8')).trim(),
});
const manifest = { payload, signature: sign(null, Buffer.from(payload), key).toString('base64') };
readManifest(manifest);
const output = JSON.stringify(manifest);
if (Buffer.byteLength(output) > 65536) throw new Error('Release notes too large');
await writeFile('dist/update.json', output);
