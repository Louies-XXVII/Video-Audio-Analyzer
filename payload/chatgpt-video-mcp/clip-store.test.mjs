import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClipStore } from './clip-store.mjs';

test('all authorization failures are reused across frame counts until the authorization version changes', async () => {
  const canonical = 'https://example.com/video';
  const spec = { startSeconds: 0, endSeconds: 10, frames: 1, transcript: false, maxHeight: 720 };
  const moreFrames = { ...spec, frames: 2 };
  for (const status of ['auth_required', 'auth_expired', 'authentication_required']) {
    const store = createClipStore();
    const response = { isError: true, content: [{ type: 'text', text: JSON.stringify({ status }) }] };
    await store.track(canonical, spec, Promise.resolve(response), 'authorization-v1');

    assert.strictEqual(store.find(canonical, spec, 'authorization-v1')?.response, response, status);
    assert.strictEqual(store.find(canonical, moreFrames, 'authorization-v1')?.response, response, status);
    assert.equal(store.find(canonical, spec, 'authorization-v2'), undefined, status);
    assert.equal(store.find(canonical, moreFrames, 'authorization-v2'), undefined, status);
    assert.equal(store.find(canonical, { ...moreFrames, endSeconds: 11 }, 'authorization-v1'), undefined, status);
  }
});
