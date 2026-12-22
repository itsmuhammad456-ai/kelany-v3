/**
 * Bounded login rate limit: 10 failed attempts per (IP + username)
 * inside 15 minutes earns a 60-second pause, then the counter resets.
 * Deliberately NOT a permanent lockout — the manager who mistypes at
 * the night desk waits a minute, never forever, and an attacker on a
 * different IP cannot lock the manager's own IP out. A successful
 * login clears the counter. In-memory (per instance on serverless):
 * best-effort slowing on top of bcrypt, not the only defence.
 */
export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_BLOCK_MS = 60 * 1000;
const MAX_KEYS = 10000;

interface Entry { failures: number[]; blockedUntil: number }

export class LoginRateLimiter {
  private map = new Map<string, Entry>();

  private key(ip: string, username: string): string {
    return `${ip || 'unknown'}|${String(username || '').trim().toLowerCase()}`;
  }

  /** Seconds to wait, or 0 when the attempt may proceed. */
  retryAfterSeconds(ip: string, username: string, now = Date.now()): number {
    const e = this.map.get(this.key(ip, username));
    if (!e) return 0;
    if (e.blockedUntil > now) return Math.ceil((e.blockedUntil - now) / 1000);
    e.failures = e.failures.filter((t) => now - t < LOGIN_WINDOW_MS);
    if (e.failures.length === 0) this.map.delete(this.key(ip, username));
    return 0;
  }

  recordFailure(ip: string, username: string, now = Date.now()): void {
    const k = this.key(ip, username);
    if (this.map.size >= MAX_KEYS && !this.map.has(k)) {
      // Bounded memory: drop the oldest entry rather than grow forever.
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    const e = this.map.get(k) || { failures: [], blockedUntil: 0 };
    e.failures = e.failures.filter((t) => now - t < LOGIN_WINDOW_MS);
    e.failures.push(now);
    if (e.failures.length >= LOGIN_MAX_FAILURES) {
      e.blockedUntil = now + LOGIN_BLOCK_MS;
      e.failures = [];
    }
    this.map.set(k, e);
  }

  recordSuccess(ip: string, username: string): void {
    this.map.delete(this.key(ip, username));
  }
}

export const loginRateLimiter = new LoginRateLimiter();
