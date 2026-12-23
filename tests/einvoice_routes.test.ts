import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * E-invoice ETA-format routes — fresh seed, own DB.
 * Issue from booking folio -> detail -> ETA JSON -> credit note
 * (linked, capped, original untouched) -> search. Tax opt-in:
 * seed folio tax is whatever it is; assertions reconcile numbers
 * instead of assuming a rate.
 */

async function bootFresh() {
  const dbPath = path.resolve(`./data/kelany-einvoice-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
    }
  };
  return { baseUrl, close };
}

type Api = (p: string, o?: { method?: string; token?: string; body?: unknown }) => Promise<{ status: number; json: any }>;
function makeApi(baseUrl: string): Api {
  return async (p, o = {}) => {
    const headers: Record<string, string> = {};
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    let body: string | undefined;
    if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
    const res = await fetch(baseUrl + p, { method: o.method || 'GET', headers, body });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json };
  };
}

test('e-invoice: issue, detail, ETA JSON, credit note cap, search', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'manager', password: 'Kelany@2026' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const token = login.json.token as string;

    // Find a seeded booking with POSTED folio charges; if none, create charges directly.
    const db = getDb();
    let row = db.prepare(
      `SELECT bk.id, bk.booking_number FROM bookings bk
       WHERE EXISTS (SELECT 1 FROM folio_charges fc WHERE fc.booking_id = bk.id AND fc.status = 'POSTED')
       ORDER BY bk.id LIMIT 1`
    ).get() as { id: number; booking_number: string } | undefined;
    if (!row) {
      const bk = db.prepare('SELECT id, booking_number, property_id, primary_guest_id FROM bookings ORDER BY id LIMIT 1').get() as any;
      assert.ok(bk, 'seed must have a booking');
      const ins = db.prepare(
        `INSERT INTO folio_charges (property_id, booking_id, guest_id, charge_type, description, quantity, unit_price, tax_amount, total_amount, charge_date, status)
         VALUES (?, ?, ?, 'ROOM', 'غرفة اختبار', 2, 1000, 280, 2280, date('now'), 'POSTED')`
      );
      ins.run(bk.property_id, bk.id, bk.primary_guest_id);
      row = bk;
    }
    assert.ok(row);

    const gen = await api('/api/invoices/generate', {
      method: 'POST', token,
      body: { bookingNumber: row!.booking_number, receiverType: 'B', receiverName: 'شركة اختبار', receiverTaxId: '123-456-789' }
    });
    assert.equal(gen.status, 201, JSON.stringify(gen.json));
    assert.match(gen.json.invoiceNumber, /^INV-\d{4}-\d{4}$/);
    assert.match(gen.json.disclaimerAr, /الربط الرسمي/);
    const invId = gen.json.invoiceId as number;
    const total = gen.json.total as number;
    assert.ok(total > 0);

    const detail = await api(`/api/invoices/${invId}`, { token });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.invoice.receiver_type, 'B');
    assert.equal(detail.json.invoice.receiver_tax_id, '123-456-789');
    assert.ok(detail.json.invoice.amount_in_words.includes('لا غير'));
    assert.ok(detail.json.invoice.internal_uuid.length > 10);
    assert.ok(detail.json.lines.length >= 1);
    // subtotal + tax == total (piastre)
    const inv = detail.json.invoice;
    assert.ok(Math.abs(inv.subtotal + inv.tax_amount - inv.total_amount) < 0.005);
    assert.ok(detail.json.etaWarnings.some((w: string) => w.includes('توقيع إلكتروني')));

    const eta = await api(`/api/invoices/${invId}/eta-json`, { token });
    assert.equal(eta.status, 200);
    assert.equal(eta.json.document.documentType, 'i');
    assert.equal(eta.json.document.internalID, gen.json.invoiceNumber);
    assert.equal(eta.json.document._kelany.submittedToEta, false);
    assert.equal(eta.json.document.signatures, undefined);

    // Credit note without reason -> 400 Arabic
    const noReason = await api(`/api/invoices/${invId}/credit-note`, { method: 'POST', token, body: { amount: 10 } });
    assert.equal(noReason.status, 400);

    // Over-credit -> 409
    const over = await api(`/api/invoices/${invId}/credit-note`, { method: 'POST', token, body: { amount: total + 100, reason: 'اختبار تجاوز' } });
    assert.equal(over.status, 409, JSON.stringify(over.json));

    // Partial credit note, linked; original untouched
    const partial = Math.round((total / 2) * 100) / 100;
    const cn = await api(`/api/invoices/${invId}/credit-note`, { method: 'POST', token, body: { amount: partial, reason: 'تصحيح اختبار' } });
    assert.equal(cn.status, 201, JSON.stringify(cn.json));
    assert.match(cn.json.creditNoteNumber, /^CN-\d{4}-\d{4}$/);
    assert.ok(Math.abs(cn.json.remainingAfter - (total - partial)) < 0.01);

    const detail2 = await api(`/api/invoices/${invId}`, { token });
    assert.equal(detail2.json.invoice.total_amount, total, 'original never edited');
    assert.equal(detail2.json.creditNotes.length, 1);
    assert.equal(detail2.json.creditNotes[0].invoice_number, cn.json.creditNoteNumber);

    // Second credit for the rest, then nothing remains
    const cn2 = await api(`/api/invoices/${invId}/credit-note`, { method: 'POST', token, body: { reason: 'إغلاق كامل' } });
    assert.equal(cn2.status, 201, JSON.stringify(cn2.json));
    assert.ok(Math.abs(cn2.json.remainingAfter) < 0.01);
    const cn3 = await api(`/api/invoices/${invId}/credit-note`, { method: 'POST', token, body: { amount: 1, reason: 'زيادة' } });
    assert.equal(cn3.status, 409);

    // Search by receiver tax id + type filter
    const search = await api('/api/invoices?q=123-456-789', { token });
    assert.ok(search.json.invoices.some((i: any) => i.id === invId));
    const credits = await api('/api/invoices?type=c', { token });
    assert.ok(credits.json.invoices.length >= 2);
    assert.ok(credits.json.invoices.every((i: any) => i.document_type === 'c'));
    assert.ok(credits.json.invoices[0].related_invoice_number);
  } finally {
    await close();
  }
});
