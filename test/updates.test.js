import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { readManifest, checkArchive, newer } from '../src/updates.js';

test('update ordering compares stable version numbers and blocks downgrade or invalid tags', () => {
  assert.ok(newer('1.10.0', '1.9.9'));
  assert.ok(!newer('1.1.0', '1.1.0'));
  assert.ok(!newer('1.9.9', '2.0.0'));
  for (const bad of ['../1.0.0', '1.2.3-beta', 'v1.2.3', '1.2.03']) {
    assert.throws(() => newer(bad, '1.0.0'));
  }
});

test('release trust requires a valid signature and the exact signed archive', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const bytes = Buffer.from('archive');
  const m = { product: 'deadlock-clipper-lite', version: '1.1.1', notes: 'test',
    size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const make = obj => {
    const payload = JSON.stringify(obj);
    return { payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') };
  };
  const data = make(m);
  assert.deepEqual(readManifest(data, publicKey), m);
  assert.throws(() => readManifest(data));
  assert.throws(() => readManifest({ ...data, payload: data.payload + ' ' }, publicKey));
  assert.throws(() => readManifest(make({ ...m, product: 'other' }), publicKey));
  checkArchive(bytes, m);
  assert.throws(() => checkArchive(Buffer.from('archivE'), m));
  assert.throws(() => checkArchive(bytes.subarray(1), m));
});
