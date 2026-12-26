import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import { deferAfterCommit, getDb } from './db/database.ts';
import { bumpLiveVersionQuietly } from './services/liveVersionService.ts';

interface ClientMeta {
  ws: WebSocket;
  userId?: number;
  propertyId?: number;
  roleCode?: string;
}

const clients = new Set<ClientMeta>();

export function setupWebSocket(server: Server): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws) => {
    const meta: ClientMeta = { ws };
    clients.add(meta);

    // Security: no token in the URL. The client must send { type: 'AUTH', token }
    // as its first WebSocket message. Until then it receives nothing but
    // AUTH_REQUIRED, and broadcastEvent() skips unauthenticated clients.
    ws.send(JSON.stringify({ type: 'AUTH_REQUIRED', timestamp: new Date().toISOString() }));

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'PING') {
          if (!meta.userId) return;
          ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
        } else if (msg.type === 'AUTH' && msg.token) {
          const db = getDb();
          const row = (await db
            .prepare(
              `SELECT s.user_id, s.property_id, s.expires_at, r.code AS role_code
               FROM user_sessions s
               JOIN users u ON u.id = s.user_id
               JOIN roles r ON r.id = u.role_id
               WHERE s.token = ? AND s.revoked_at IS NULL`
            )
            .get(String(msg.token))) as
            | { user_id: number; property_id: number; expires_at: string | Date; role_code: string }
            | undefined;
          // Expiry is checked in JS — not datetime('now') in SQL — so
          // the check works identically on SQLite and Postgres
          // regardless of how the timestamp is stored.
          const session =
            row && new Date(row.expires_at).getTime() > Date.now() ? row : undefined;
          if (session) {
            meta.userId = session.user_id;
            meta.propertyId = session.property_id;
            // Stored at AUTH time so notification delivery can be scoped
            // to the row's audience (see broadcastNotification below).
            meta.roleCode = session.role_code;
            ws.send(JSON.stringify({ type: 'CONNECTED', timestamp: new Date().toISOString() }));
          } else {
            ws.send(JSON.stringify({ type: 'AUTH_FAILED', timestamp: new Date().toISOString() }));
          }
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on('close', () => {
      clients.delete(meta);
    });
  });

  return wss;
}

/** Money-bearing keys never ride the property-wide socket: every
 * authenticated role (buffet, housekeeping…) receives refresh events,
 * so amounts/fees/costs/variances are stripped server-side. Clients
 * refetch through their permission-scoped APIs. */
const SENSITIVE_KEY = /(amount|fee|cost|variance|balance|price|salary|total|remaining|revenue|profit|due|paid)/i;
export function sanitizeBroadcastPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload || {})) {
    if (SENSITIVE_KEY.test(k)) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v)
      ? sanitizeBroadcastPayload(v as Record<string, unknown>) : v;
  }
  return out;
}

export function broadcastEvent(
  propertyId: number,
  eventType: string,
  payload: Record<string, unknown> = {}
): void {
  // QA 2026-12-26: never broadcast from inside an uncommitted
  // transaction — a later fault/rollback left clients holding
  // events (and a moved live-version marker) for writes that
  // never landed. Deferred to after COMMIT; immediate outside a tx.
  deferAfterCommit(() => broadcastEventNow(propertyId, eventType, payload));
}

function broadcastEventNow(
  propertyId: number,
  eventType: string,
  payload: Record<string, unknown> = {}
): void {
  // DB-backed twin of this push (Vercel batch 5): socket-less clients
  // poll the counter and resync when it moves. Fire-and-forget — a
  // marker failure never breaks the mutation behind the broadcast.
  bumpLiveVersionQuietly(propertyId);
  const message = JSON.stringify({
    type: eventType,
    propertyId,
    payload: sanitizeBroadcastPayload(payload),
    timestamp: new Date().toISOString()
  });

  for (const client of clients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    // Unauthenticated clients receive no property events at all.
    if (client.propertyId === undefined) continue;
    if (client.propertyId !== propertyId) continue;
    try {
      client.ws.send(message);
    } catch {
      // ignore broken socket
    }
  }
}

export interface NotificationAudience {
  userId?: number | null;
  roleCode?: string | null;
}

/**
 * Audience-scoped notification delivery (notifications v2).
 * A client receives NOTIFICATION_CREATED only when the row targets
 * them: their user id, their role, or a hotel-wide broadcast
 * (both null). Every other authenticated client in the property is
 * skipped, so a receptionist's browser no longer receives (and
 * refreshes for) the manager's approval events.
 */
export function broadcastNotification(
  propertyId: number,
  audience: NotificationAudience,
  notification: Record<string, unknown>
): void {
  // Same after-commit rule as broadcastEvent (QA 2026-12-26).
  deferAfterCommit(() => broadcastNotificationNow(propertyId, audience, notification));
}

function broadcastNotificationNow(
  propertyId: number,
  audience: NotificationAudience,
  notification: Record<string, unknown>
): void {
  // Same DB-backed marker as broadcastEvent: a polling client
  // resyncs its bell (audience-scoped server-side) when it moves.
  bumpLiveVersionQuietly(propertyId);
  const message = JSON.stringify({
    type: 'NOTIFICATION_CREATED',
    propertyId,
    payload: { notification },
    timestamp: new Date().toISOString()
  });

  const isBroadcast = audience.userId == null && audience.roleCode == null;
  for (const client of clients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    if (client.propertyId === undefined) continue;
    if (client.propertyId !== propertyId) continue;
    if (!isBroadcast) {
      if (audience.userId != null && client.userId !== audience.userId) continue;
      if (audience.userId == null && audience.roleCode != null && client.roleCode !== audience.roleCode) continue;
    }
    try {
      client.ws.send(message);
    } catch {
      // ignore broken socket
    }
  }
}
