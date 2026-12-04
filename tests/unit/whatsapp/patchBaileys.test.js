import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { fileURLToPath } from 'url';
import { patchBaileys, verifyBaileysPatched } from '../../../scripts/patch-baileys.mjs';
import { encodeBinaryNode } from '@whiskeysockets/baileys/lib/WABinary/encode.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../../..');

describe('Unit Test: Baileys Pairing Patch', () => {
  it('verifies all Baileys 7.0.2 pairing & pre-login patches are applied', () => {
    const status = verifyBaileysPatched(ROOT_DIR);
    assert.equal(status.patched, true, `Missing patches: ${status.missing.join(', ')}`);
    assert.deepEqual(status.missing, []);
  });

  it('patchBaileys is idempotent when run repeatedly', () => {
    const first = patchBaileys(ROOT_DIR);
    const second = patchBaileys(ROOT_DIR);
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(second.applied.length, 0);
    assert.equal(second.alreadyPatched.length, 6);
  });

  it('encodes Buffer.alloc(1) link_code_pairing_nonce as 1-byte 0x00 instead of ascii token', () => {
    const encoded = encodeBinaryNode({
      tag: 'link_code_pairing_nonce',
      attrs: {},
      content: Buffer.alloc(1)
    });
    assert.deepEqual(encoded.subarray(-3), Buffer.from([0xfc, 0x01, 0x00]));
  });
});
