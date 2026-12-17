import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPair, SignJWT } from 'jose';
import { hasAccess } from '../src/access.js';

test('only signed psm application tokens grant access', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const getKey = async () => publicKey;
  const claims = {
    iss: 'https://soterlabs.cloudflareaccess.com',
    aud: ['cce82f46cde94e2b8b47b858d009602c5c02197cb33fa0606ce8d0f1bf769659'],
    type: 'app',
    exp: Math.floor(Date.now() / 1000) + 60,
  };
  const sign = (changes = {}) =>
    new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: 'RS256' }).sign(privateKey);

  const valid = await sign();
  assert.ok(await hasAccess(valid, getKey));
  assert.ok(!(await hasAccess(undefined, getKey)));
  assert.ok(!(await hasAccess(valid, async () => (await generateKeyPair('RS256')).publicKey)));
  for (const changes of [{ aud: ['other'] }, { iss: 'other' }, { type: 'meta' }, { exp: 1 }, { exp: undefined }]) {
    assert.ok(!(await hasAccess(await sign(changes), getKey)));
  }
});
