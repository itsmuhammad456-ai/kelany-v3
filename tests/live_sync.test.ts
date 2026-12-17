import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket, broadcastEvent } from '../server/ws.ts';
import {
  LiveSyncController,
  reconnectDelayMs,
  markerMoved,
  POLL_INTERVAL_MS,
  WS_SLOW_PROBE_MS,
  type LiveState,
  type SocketLike,
} from '../src/lib/liveSync.ts';

/**
 * Vercel batch 5 acceptance tests: live updates without a shared
 * WebSocket server.
 *
 * - Pure logic: reconnect back-off schedule + jitter bounds + slow
 *   probe after repeated failures; marker baseline semantics.
 * - Controller (fake timers/socket/fetch, no real sleeps): healthy
 *   socket means zero polling; drop starts polling and a moved
 *   marker resyncs bell+views; reconnect resyncs views and stops
 *   polling; a backend with no socket server (Vercel) settles into
 *   polling with rare probes; AUTH_FAILED and poll-401 are terminal;
 *   hidden tab suspends timers, visible catches up immediately.
 * - Endpoint: GET /api/live/version is authenticated, returns the
 *   per-property monotonic counter, and broadcastEvent (the same
 *   call that pushes to local sockets) moves it.
 * - Local WebSocket behaviour unchanged: real socket AUTH ->
 *   CONNECTED -> broadcast event received.
 */

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';

// ---------------------------------------------------------------- pure logic

test('1. reconnect delay: schedule, jitter bounds, slow probe', () => {
  // rand=0.5 -> jitter factor exactly 1.0
  assert.equal(reconnectDelayMs(1, 0.5), 3_500);
  assert.equal(reconnectDelayMs(2, 0.5), 7_000);
  assert.equal(reconnectDelayMs(3, 0.5), 15_000);
  assert.equal(reconnectDelayMs(4, 0.5), 30_000);
  assert.equal(reconnectDelayMs(6, 0.5), 30_000, 'cap holds through failure 6');
  assert.equal(reconnectDelayMs(7, 0.5), WS_SLOW_PROBE_MS, 'then slow probe');
  assert.equal(reconnectDelayMs(50, 0.5), WS_SLOW_PROBE_MS);
  // jitter stays within ±20%
  for (const rand of [0, 0.25, 0.75, 0.999]) {
    const d = reconnectDelayMs(1, rand);
    assert.ok(d >= 2_800 && d <= 4_200, `jitter bounds: ${d}`);
  }
});

test('2. markerMoved: baseline never resyncs, any move does', () => {
  assert.equal(markerMoved(null, 0), false);
  assert.equal(markerMoved(null, 42), false, 'first read is the baseline');
  assert.equal(markerMoved(42, 42), false);
  assert.equal(markerMoved(42, 43), true);
});

// ------------------------------------------------------------- fake harness

class FakeTimers {
  now = 0;
  private seq = 0;
  private queue = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms: number): number => {
    const id = ++this.seq;
    this.queue.set(id, { at: this.now + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.queue.delete(handle as number);
  };
  /** Fire every timer due within ms, in order, advancing the clock. */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, t] of this.queue) {
        if (t.at <= target && t.at < nextAt) {
          nextAt = t.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const t = this.queue.get(nextId)!;
      this.queue.delete(nextId);
      this.now = t.at;
      t.fn();
    }
    this.now = target;
  }
  get pending(): number {
    return this.queue.size;
  }
}

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  closed = false;
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  }
  serverOpen(): void {
    this.onopen?.();
  }
  serverMessage(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  serverClose(): void {
    this.closed = true;
    this.onclose?.();
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function makeController(opts: { version?: () => Promise<number> } = {}) {
  const timers = new FakeTimers();
  const sockets: FakeSocket[] = [];
  const calls = { event: 0, notification: 0, bell: 0, views: 0, fetchVersion: 0 };
  const states: LiveState[] = [];
  let version = 10;
  const controller = new LiveSyncController({
    wsUrl: 'ws://example.invalid/ws',
    token: 'tok',
    fetchVersion: async () => {
      calls.fetchVersion += 1;
      return opts.version ? opts.version() : version;
    },
    onEvent: () => {
      calls.event += 1;
    },
    onNotification: () => {
      calls.notification += 1;
    },
    onBellResync: () => {
      calls.bell += 1;
    },
    onViewsResync: () => {
      calls.views += 1;
    },
    onState: (s) => states.push(s),
    createSocket: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    setTimeoutFn: timers.setTimeout,
    clearTimeoutFn: timers.clearTimeout,
    random: () => 0.5,
  });
  return {
    controller,
    timers,
    sockets,
    calls,
    states,
    setVersion: (v: number) => {
      version = v;
    },
  };
}

test('3. healthy socket: connected, bell resync only, zero polling', async () => {
  const h = makeController();
  h.controller.start();
  assert.equal(h.sockets.length, 1);
  h.sockets[0].serverOpen();
  assert.match(h.sockets[0].sent[0], /"AUTH"/, 'token sent as first message, never in URL');
  h.sockets[0].serverMessage({ type: 'CONNECTED' });
  assert.equal(h.states.at(-1), 'connected');
  assert.equal(h.calls.bell, 1);
  assert.equal(h.calls.views, 0, 'first connect does not refetch views');
  h.timers.advance(10 * 60_000);
  await flush();
  assert.equal(h.calls.fetchVersion, 0, 'healthy local socket means no polling');
  // Live events flow as before.
  h.sockets[0].serverMessage({ type: 'BOOKING_UPDATED' });
  assert.equal(h.calls.event, 1);
  h.sockets[0].serverMessage({ type: 'NOTIFICATION_CREATED', payload: { notification: { id: 1 } } });
  assert.equal(h.calls.notification, 1);
  h.controller.stop();
});

test('4. drop -> polling resyncs on marker move; reconnect resyncs views, stops polling', async () => {
  const h = makeController();
  h.controller.start();
  h.sockets[0].serverOpen();
  h.sockets[0].serverMessage({ type: 'CONNECTED' });
  h.sockets[0].serverClose();
  await flush();
  assert.equal(h.states.at(-1), 'reconnecting');
  assert.equal(h.calls.fetchVersion, 1, 'polling starts on drop (baseline read)');
  assert.equal(h.calls.views, 0, 'baseline read does not resync');

  // Something changes elsewhere; next poll sees the marker move.
  h.setVersion(11);
  h.timers.advance(POLL_INTERVAL_MS);
  await flush();
  assert.equal(h.calls.bell, 2, 'bell resynced on marker move');
  assert.equal(h.calls.views, 1, 'views resynced on marker move');

  // Reconnect attempt fired during that window (3.5 s back-off);
  // complete it: views resync for the gap, polling stops.
  const sock = h.sockets.at(-1)!;
  sock.serverOpen();
  sock.serverMessage({ type: 'CONNECTED' });
  assert.equal(h.states.at(-1), 'connected');
  assert.equal(h.calls.views, 2, 'reconnect resyncs views');
  const pollsAtReconnect = h.calls.fetchVersion;
  h.timers.advance(5 * 60_000);
  await flush();
  assert.equal(h.calls.fetchVersion, pollsAtReconnect, 'polling stopped once socket healthy');
  h.controller.stop();
});

test('5. no socket server (Vercel): settles into polling, probes rarely', async () => {
  const h = makeController();
  h.controller.start();
  // Every handshake fails immediately, like /ws on Vercel.
  for (let i = 0; i < 8; i++) {
    h.sockets.at(-1)!.serverClose();
    await flush();
    h.timers.advance(WS_SLOW_PROBE_MS);
    await flush();
  }
  assert.equal(h.states.at(-1), 'polling', 'pill admits periodic updates');
  assert.ok(h.calls.fetchVersion >= 3, 'polling carries updates meanwhile');
  const socketsBefore = h.sockets.length;
  h.timers.advance(60_000);
  await flush();
  assert.equal(h.sockets.length, socketsBefore, 'no reconnect storm: next probe is minutes away');
  h.controller.stop();
  assert.equal(h.timers.pending, 0, 'stop clears every timer');
});

test('6. AUTH_FAILED and poll 401 are terminal', async () => {
  const h = makeController();
  h.controller.start();
  h.sockets[0].serverOpen();
  h.sockets[0].serverMessage({ type: 'AUTH_FAILED' });
  assert.equal(h.states.at(-1), 'failed');
  h.timers.advance(10 * 60_000);
  await flush();
  assert.equal(h.sockets.length, 1, 'no retry on revoked session');
  assert.equal(h.calls.fetchVersion, 0, 'no polling on revoked session');
  h.controller.stop();

  const err = Object.assign(new Error('unauthorized'), { status: 401 });
  const h2 = makeController({ version: async () => { throw err; } });
  h2.controller.start();
  h2.sockets[0].serverClose();
  await flush();
  assert.equal(h2.states.at(-1), 'failed', 'poll 401 ends live sync');
  h2.timers.advance(10 * 60_000);
  await flush();
  assert.equal(h2.sockets.length, 1, 'no socket retry after poll 401');
  h2.controller.stop();
});

test('7. hidden tab suspends timers; visible catches up immediately', async () => {
  const h = makeController();
  h.controller.start();
  h.sockets[0].serverClose();
  await flush();
  assert.equal(h.calls.fetchVersion, 1);
  h.controller.setVisible(false);
  h.timers.advance(10 * 60_000);
  await flush();
  assert.equal(h.calls.fetchVersion, 1, 'no polling while hidden');
  assert.equal(h.sockets.length, 1, 'no reconnect while hidden');
  h.controller.setVisible(true);
  await flush();
  assert.equal(h.sockets.length, 2, 'visible probes the socket immediately');
  assert.equal(h.calls.fetchVersion, 2, 'visible polls immediately');
  h.controller.stop();
});

// ------------------------------------------------------------ endpoint + WS

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-live-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

async function login(baseUrl: string, username: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Kelany@2026' }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const body = (await res.json()) as { token: string };
  return body.token;
}

test('8. /api/live/version: authenticated, monotonic, moved by broadcastEvent', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const anon = await fetch(`${baseUrl}/api/live/version`);
    assert.equal(anon.status, 401, 'marker endpoint requires auth');

    const token = await login(baseUrl, 'reception');
    const read = async (): Promise<number> => {
      const res = await fetch(`${baseUrl}/api/live/version`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { version: number };
      assert.equal(typeof body.version, 'number');
      return body.version;
    };
    const v0 = await read();

    const db = getDb();
    const prop = (await db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get()) as {
      id: number;
    };
    broadcastEvent(prop.id, 'BOOKING_UPDATED', {});
    broadcastEvent(prop.id, 'BOOKING_UPDATED', {});

    // Bump is fire-and-forget; wait (bounded) for it to land.
    let v1 = v0;
    for (let i = 0; i < 50 && v1 <= v0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      v1 = await read();
    }
    assert.ok(v1 > v0, `marker moved after broadcasts (${v0} -> ${v1})`);
    const v2 = await read();
    assert.ok(v2 >= v1, 'marker never goes backwards');
  } finally {
    await close();
  }
});

test('9. local WebSocket unchanged: AUTH -> CONNECTED -> broadcast received', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const token = await login(baseUrl, 'reception');
    const db = getDb();
    const prop = (await db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get()) as {
      id: number;
    };
    const wsUrl = `${baseUrl.replace('http://', 'ws://')}/ws`;
    const received: string[] = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws timeout')), 5_000);
      ws.on('open', () => ws.send(JSON.stringify({ type: 'AUTH', token })));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        received.push(msg.type);
        if (msg.type === 'CONNECTED') {
          broadcastEvent(prop.id, 'ROOM_UPDATED', {});
        }
        if (msg.type === 'ROOM_UPDATED') {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on('error', reject);
    });
    assert.deepEqual(received.slice(0, 3), ['AUTH_REQUIRED', 'CONNECTED', 'ROOM_UPDATED']);
    ws.close();
  } finally {
    await close();
  }
});
