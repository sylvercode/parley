import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withOpenAIAuth } from '../src/adapters/openai-auth.js';

const spy = () => { const calls = []; const f = async (url, init) => { calls.push({ url, init }); return { ok: true }; }; return { f, calls }; };

test('returns the original fetch when no Azure options are set', () => {
  const { f } = spy();
  assert.equal(withOpenAIAuth(f, {}), f);
});

test('swaps Bearer for api-key and appends api-version', async () => {
  const { f, calls } = spy();
  await withOpenAIAuth(f, { authHeader: 'api-key', apiVersion: '2024-10-21' })(
    'https://x.openai.azure.com/openai/deployments/d/audio/transcriptions',
    { headers: { Authorization: 'Bearer secret' } },
  );
  assert.equal(calls[0].url, 'https://x.openai.azure.com/openai/deployments/d/audio/transcriptions?api-version=2024-10-21');
  assert.equal(calls[0].init.headers.get('api-key'), 'secret');
  assert.equal(calls[0].init.headers.get('authorization'), null);
});

test('keeps Bearer when only api-version is set', async () => {
  const { f, calls } = spy();
  await withOpenAIAuth(f, { apiVersion: 'v1' })('https://h/models?a=1', { headers: { authorization: 'Bearer k' } });
  assert.equal(calls[0].url, 'https://h/models?a=1&api-version=v1');
  assert.equal(calls[0].init.headers.authorization, 'Bearer k');
});
