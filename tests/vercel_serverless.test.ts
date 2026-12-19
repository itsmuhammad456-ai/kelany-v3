import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Vercel batch 1 smoke test: the serverless handler in server/vercelEntry.ts (bundled to dist-server/index.js for Vercel, see api/index.js shim)
 * must serve requests WITHOUT listen(), schedulers or WebSocket —
 * health, login, and one authenticated read — against a throwaway
 * SQLite test DB (the handler's non-Vercel fallback boot; on Vercel
 * DATABASE_URL/Postgres is mandatory).
 *
 * The handler is wrapped in a plain http server here only so the
 * test can talk HTTP to it; the handler itself never listens.
 * Env is set BEFORE the dynamic import because the handler caches
 * its app on first request and route modules resolve upload dirs
 * at import time.
 */

test('vercel serverless handler: health + login + authenticated read, no listen()', async () => {
  const dbPath = path.resolve(`./data/kelany-vercel-smoke-${Date.now()}-${process.pid}.db`);
  const prevDbUrl = process.env.DATABASE_URL;
  const prevDbPath = process.env.KELANY_DB_PATH;
  const prevVercel = process.env.VERCEL;
  delete process.env.DATABASE_URL;
  delete process.env.VERCEL;
  process.env.KELANY_DB_PATH = dbPath;

  const { default: handler } = await import('../server/vercelEntry.ts');
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as { status: string };
    assert.equal(healthBody.status, 'ok');

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Kelany@2026' }),
    });
    assert.equal(login.status, 200);
    const loginBody = (await login.json()) as { token?: string };
    assert.ok(loginBody.token, 'login returns a session token');

    const me = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(me.status, 200);
    const meBody = (await me.json()) as { user?: { username?: string } };
    assert.equal(meBody.user?.username, 'admin');

    // Unauthenticated read is still gated in serverless mode.
    const anon = await fetch(`${base}/api/auth/me`);
    assert.equal(anon.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const { closeDatabase } = await import('../server/db/connection.ts');
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(dbPath + suffix, { force: true });
    }
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    if (prevDbPath === undefined) delete process.env.KELANY_DB_PATH;
    else process.env.KELANY_DB_PATH = prevDbPath;
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
  }
});
