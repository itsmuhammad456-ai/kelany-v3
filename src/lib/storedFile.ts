import { apiUrl, getStoredToken } from './api';

/**
 * Stored-file display (Vercel batch 2): expense receipts and payment
 * proofs live behind the auth-gated proxy GET /api/files/<bucket>/
 * <name> — a bare <img src> or <a href> cannot send the Bearer
 * token, so bytes are fetched and turned into an object URL (same
 * pattern as ProofThumb / OCR image views).
 */
export async function fetchStoredFileObjectUrl(storageKey: string): Promise<string> {
  const token = getStoredToken();
  const res = await fetch(apiUrl(`/api/files/${storageKey}`), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error('load failed');
  return URL.createObjectURL(await res.blob());
}

/** Open a stored file (receipt image/PDF) in a new tab, auth-gated. */
export async function openStoredFile(storageKey: string): Promise<void> {
  const url = await fetchStoredFileObjectUrl(storageKey);
  window.open(url, '_blank', 'noreferrer');
}
