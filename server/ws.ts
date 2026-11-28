import { WebSocketServer, WebSocket } from 'ws';
import type { Server } from 'node:http';
import { getDb } from './db/connection.ts';

interface ClientMeta {
  ws: WebSocket;
  userId?: number;
  propertyId?: number;
}

const clients = new Set<ClientMeta>();

export function setupWebSocket(server: Server): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const meta: ClientMeta = { ws };
    clients.add(meta);

    try {
      const url = new URL(req.url || '/ws', 'http://localhost');
      const token = url.searchParams.get('token');
      if (token) {
        const db = getDb();
        const session = db
          .prepare(
            `SELECT user_id, property_id FROM user_sessions
             WHERE token = ? AND revoked_at IS NULL AND expires_at > datetime('now')`
          )
          .get(token) as { user_id: number; property_id: number } | undefined;
        if (session) {
          meta.userId = session.user_id;
          meta.propertyId = session.property_id;
        }
      }
    } catch {
      // ignore invalid query
    }

    ws.send(JSON.stringify({ type: 'CONNECTED', timestamp: new Date().toISOString() }));

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'PING') {
          ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
        } else if (msg.type === 'AUTH' && msg.token) {
          const db = getDb();
          const session = db
            .prepare(
              `SELECT user_id, property_id FROM user_sessions
               WHERE token = ? AND revoked_at IS NULL AND expires_at > datetime('now')`
            )
            .get(String(msg.token)) as { user_id: number; property_id: number } | undefined;
          if (session) {
            meta.userId = session.user_id;
            meta.propertyId = session.property_id;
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

export function broadcastEvent(
  propertyId: number,
  eventType: string,
  payload: Record<string, unknown> = {}
): void {
  const message = JSON.stringify({
    type: eventType,
    propertyId,
    payload,
    timestamp: new Date().toISOString()
  });

  for (const client of clients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    if (client.propertyId !== undefined && client.propertyId !== propertyId) continue;
    try {
      client.ws.send(message);
    } catch {
      // ignore broken socket
    }
  }
}
