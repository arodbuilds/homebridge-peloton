/** Every request gives up on a server that never answers (SPEC sections 4.1 and 4.2), against a real server on this machine. */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';

import { getMe, getWorkout } from '../dist/api/peloton-api.js';
import { AuthError, login, refresh } from '../dist/auth/peloton-auth.js';

/** Runs fn with AbortSignal.timeout shortened to 20 ms, and returns the delays it was asked for. */
async function withShortTimeouts(fn) {
  const real = globalThis.AbortSignal.timeout;
  const asked = [];
  globalThis.AbortSignal.timeout = (ms) => {
    asked.push(ms);
    return real.call(globalThis.AbortSignal, 20);
  };
  try {
    await fn();
  } finally {
    globalThis.AbortSignal.timeout = real;
  }
  return asked;
}

/** Accepts every request and then says nothing, or stops halfway through the body. */
async function silentServer(startBody) {
  const server = createServer((request, response) => {
    if (startBody) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"id":');
    }
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    fetchImpl: (url, init) => fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, init),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

for (const startBody of [false, true]) {
  describe(startBody ? 'a body that stops halfway' : 'a request nobody answers', () => {
    it('is abandoned after 10 seconds, and after 30 at the token endpoint, whose answer may carry the only live token', async () => {
      const { fetchImpl, close } = await silentServer(startBody);
      const asked = await withShortTimeouts(async () => {
        await assert.rejects(getMe('t', fetchImpl));
        await assert.rejects(getWorkout('w', 't', fetchImpl));
        await assert.rejects(login('a@example.com', 'p', fetchImpl), (error) => error instanceof AuthError && error.stage === 'authorize');
        await assert.rejects(refresh('r', fetchImpl), (error) => error instanceof AuthError && error.stage === 'refresh' && error.code === undefined);
      }).finally(close);
      assert.deepEqual(asked, [10_000, 10_000, 10_000, 30_000]);
    });
  });
}
