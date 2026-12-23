// Kelany HMS build fingerprint — bump on every pushed batch so the
// server log and /api/health prove WHICH build is actually running.
// (The user pulls + rebuilds + restarts; a stale server is the most
// common "it still doesn't work" cause, and this makes it visible.)
export const APP_VERSION = '2026-12-23-shift-handover-1';
