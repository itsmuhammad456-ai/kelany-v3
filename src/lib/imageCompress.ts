import { apiFetch } from './api';

// Compress a photo client-side to ~1280px max dimension JPEG ~70%
// before upload (same rule as payment proofs: ~200KB each, Supabase
// Storage bucket later — the DB stores only the path).
//
// NOTE: deliberately duplicated from ExpensesPage.tsx's local
// compressImage() — that file carries unpushed expenses-refinement
// work, so it must not be touched; this copy is the shared one new
// code should import.
export async function compressImage(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file);
  const max = 1280;
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('تعذّر معالجة الصورة');
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('تعذّر ضغط الصورة'))), 'image/jpeg', 0.7)
  );
}

/** Compress + upload a payment-proof photo; returns the stored
 *  relative path (e.g. `payment-proofs/pay-….jpg`) and a local
 *  preview URL for the thumbnail. */
export async function uploadProofPhoto(file: File): Promise<{ path: string; previewUrl: string }> {
  const blob = await compressImage(file);
  const fd = new FormData();
  fd.append('file', blob, 'proof.jpg');
  const out = await apiFetch<{ path: string }>('/api/payments/proofs', { method: 'POST', body: fd });
  return { path: out.path, previewUrl: URL.createObjectURL(blob) };
}

/** Served URL for a stored proof path (auth-gated file endpoint). */
export function proofFileUrl(path: string): string {
  return `/api/files/${path}`;
}
