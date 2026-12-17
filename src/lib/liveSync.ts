/**
 * Live-sync controller (Vercel batch 5): WebSocket first, polling
 * safety net, never silently stale.
 *
 * Local mode: a real WebSocket server pushes events instantly. This
 * controller keeps the existing behaviour (exponential back-off
 * reconnect, AUTH_FAILED stops retrying, bell resync on connect) and
 * adds: live-view resync on REconnect (events missed while the
 * socket was down), pause while the tab is hidden, and a polling
 * fallback while the socket is down.
 *
 * Vercel mode: there is no shared socket server (instances don't
 * share memory, so a socket would look connected while silently
 * going stale, and holding one open pins a 2 GB instance against
 * the 360 GB-hours/month Hobby quota). The /ws handshake therefore
 * fails, this controller falls back to polling GET /api/live/version
 * — the DB-backed change counter every broadcast increments — and
 * resyncs the same views when the marker moves. Reception sees
 * updates within one poll interval instead of instantly; the pill
 * says so («تحديث دوري») instead of pretending to be live.
 *
 * Poll interval: 45 s. Worst-case staleness at the front desk stays
 * under a minute; cost is 80 tiny requests/hour/client (one PK
 * lookup + session check server-side), negligible Active CPU
 * against the 4 h/month Hobby quota even with several clients.
 * Polling runs ONLY while the socket is down and the tab is
 * visible — a healthy local socket means zero polling.
 *
 * Pure logic + injected timers/socket/fetch so the state machine is
 * unit-tested with fake timers (tests/live_sync.test.ts). App.tsx
 * wires the real browser deps.
 */

export type LiveState = 'connected' | 'reconnecting' | 'polling' | 'failed';

export const POLL_INTERVAL_MS = 45_000;
/** Reconnect back-off schedule, capped; ±20% jitter applied on top. */
export const WS_BACKOFF_MS = [3_500, 7_000, 15_000, 30_000];
/**
 * After this many consecutive failures without a CONNECTED, the
 * backend almost certainly has no socket server (Vercel) or is down
 * for a while: probe only every WS_SLOW_PROBE_MS instead of
 * hammering — polling carries updates meanwhile. A tab becoming
 * visible or the browser coming back online probes immediately.
 */
export const WS_FAILURES_BEFORE_SLOW = 6;
export const WS_SLOW_PROBE_MS = 300_000;
/** Failures before the pill stops saying "reconnecting…" and admits polling. */
export const WS_FAILURES_BEFORE_POLLING_LABEL = 3;

/** Delay before the next reconnect attempt. failures >= 1. */
export function reconnectDelayMs(consecutiveFailures: number, rand: number): number {
  const base =
    consecutiveFailures > WS_FAILURES_BEFORE_SLOW
      ? WS_SLOW_PROBE_MS
      : WS_BACKOFF_MS[Math.min(consecutiveFailures - 1, WS_BACKOFF_MS.length - 1)];
  return Math.round(base * (0.8 + rand * 0.4));
}

/**
 * Did the change marker move? A null previous value is the baseline
 * read (views were just fetched fresh), never a resync trigger.
 */
export function markerMoved(previous: number | null, next: number): boolean {
  return previous !== null && next !== previous;
}

export interface SocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
}

export interface LiveSyncDeps {
  wsUrl: string;
  token: string;
  /** GET /api/live/version; resolves the marker, rejects with {status}. */
  fetchVersion: () => Promise<number>;
  /** A generic live event arrived over the socket. */
  onEvent: () => void;
  /** A notification row arrived over the socket. */
  onNotification: (notification: unknown) => void;
  /** Re-fetch the notification bell (every connect + poll change). */
  onBellResync: () => void;
  /** Re-fetch live views (reconnect after a gap + poll change). */
  onViewsResync: () => void;
  onState: (state: LiveState) => void;
  createSocket?: (url: string) => SocketLike;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  random?: () => number;
}

export class LiveSyncController {
  private deps: Required<Omit<LiveSyncDeps, 'createSocket'>> & Pick<LiveSyncDeps, 'createSocket'>;
  private socket: SocketLike | null = null;
  private alive = false;
  private authFailed = false;
  private connected = false;
  private hasConnectedOnce = false;
  private failures = 0;
  private visible = true;
  private baseline: number | null = null;
  private reconnectTimer: unknown = null;
  private pollTimer: unknown = null;
  private polling = false;

  constructor(deps: LiveSyncDeps) {
    this.deps = {
      ...deps,
      setTimeoutFn: deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimeoutFn:
        deps.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      random: deps.random ?? Math.random,
    };
  }

  start(): void {
    if (this.alive) return;
    this.alive = true;
    this.connect();
  }

  stop(): void {
    this.alive = false;
    this.clearReconnect();
    this.stopPolling();
    this.socket?.close();
    this.socket = null;
    this.connected = false;
  }

  /** Tab hidden: suspend timers (an open socket stays open). Visible: catch up now. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!this.alive || this.authFailed) return;
    if (!visible) {
      this.clearReconnect();
      this.stopPolling();
      return;
    }
    if (!this.connected) {
      this.clearReconnect();
      this.connect();
      this.startPolling();
    }
  }

  /** Browser back online: same catch-up as becoming visible. */
  notifyOnline(): void {
    if (this.visible) this.setVisible(true);
  }

  private setState(state: LiveState): void {
    this.deps.onState(state);
  }

  private connect(): void {
    if (!this.alive || this.authFailed || this.connected || this.socket) return;
    if (!this.visible) return;
    this.setState(
      this.failures >= WS_FAILURES_BEFORE_POLLING_LABEL ? 'polling' : 'reconnecting'
    );
    const create =
      this.deps.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
    let ws: SocketLike;
    try {
      ws = create(this.deps.wsUrl);
    } catch {
      this.handleClose();
      return;
    }
    this.socket = ws;
    ws.onopen = () => {
      // Security: token is never put in the URL; first message is AUTH.
      try {
        ws.send(JSON.stringify({ type: 'AUTH', token: this.deps.token }));
      } catch {
        // close handler will schedule the retry
      }
    };
    ws.onmessage = (ev) => this.handleMessage(ev.data);
    ws.onclose = () => {
      if (this.socket === ws) this.socket = null;
      this.handleClose();
    };
  }

  private handleMessage(data: unknown): void {
    let msg: { type?: string; payload?: { notification?: unknown } };
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (msg.type === 'CONNECTED') {
      const isReconnect = this.hasConnectedOnce;
      this.connected = true;
      this.hasConnectedOnce = true;
      this.failures = 0;
      this.stopPolling();
      this.setState('connected');
      // Missed-event resync: bell on every connect; live views too
      // when this is a reconnect (a gap may have hidden changes).
      // A 300 s serverless close + reconnect is thus invisible.
      this.deps.onBellResync();
      if (isReconnect) this.deps.onViewsResync();
      return;
    }
    if (msg.type === 'AUTH_FAILED') {
      // Revoked/expired session: retrying (socket or polling) is
      // pointless until the user signs in again.
      this.authFailed = true;
      this.connected = false;
      this.clearReconnect();
      this.stopPolling();
      this.setState('failed');
      this.socket?.close();
      return;
    }
    if (msg.type === 'NOTIFICATION_CREATED' && msg.payload?.notification) {
      this.deps.onNotification(msg.payload.notification);
      return;
    }
    if (msg.type && msg.type !== 'PONG' && msg.type !== 'AUTH_REQUIRED') {
      this.deps.onEvent();
    }
  }

  private handleClose(): void {
    const wasConnected = this.connected;
    this.connected = false;
    if (!this.alive || this.authFailed) return;
    if (!wasConnected) this.failures += 1;
    else this.failures = 1;
    this.setState(
      this.failures >= WS_FAILURES_BEFORE_POLLING_LABEL ? 'polling' : 'reconnecting'
    );
    if (!this.visible) return;
    this.startPolling();
    this.clearReconnect();
    const delay = reconnectDelayMs(this.failures, this.deps.random());
    this.reconnectTimer = this.deps.setTimeoutFn(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      this.deps.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private startPolling(): void {
    if (this.polling || !this.alive || this.authFailed || this.connected || !this.visible) {
      return;
    }
    this.polling = true;
    void this.pollOnce();
  }

  private stopPolling(): void {
    this.polling = false;
    if (this.pollTimer !== null) {
      this.deps.clearTimeoutFn(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async pollOnce(): Promise<void> {
    if (!this.polling) return;
    try {
      const version = await this.deps.fetchVersion();
      if (!this.polling || !this.alive) return;
      if (markerMoved(this.baseline, version)) {
        this.deps.onBellResync();
        this.deps.onViewsResync();
      }
      this.baseline = version;
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      if (status === 401) {
        // Session died while polling: same terminal state as
        // AUTH_FAILED over the socket. Stop everything.
        this.authFailed = true;
        this.clearReconnect();
        this.stopPolling();
        this.setState('failed');
        this.socket?.close();
        return;
      }
      // Network blip / 5xx: keep polling; staleness stays bounded
      // by the next successful poll.
    }
    if (!this.polling || !this.alive) return;
    this.pollTimer = this.deps.setTimeoutFn(() => {
      this.pollTimer = null;
      void this.pollOnce();
    }, POLL_INTERVAL_MS);
  }
}
