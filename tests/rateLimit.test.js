import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { createRateLimiter } from '../src/middleware/rateLimit.js';

test('rate limiter rejects requests after the configured limit', async t => {
  const app = express();
  app.use(createRateLimiter({ windowMs: 60_000, limit: 2 }));
  app.get('/', (req, res) => res.json({ ok: true }));

  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/`;
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(url)).status, 200);

  const limited = await fetch(url);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { message: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.' });
});
