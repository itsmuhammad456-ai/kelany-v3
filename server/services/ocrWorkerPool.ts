// Pooled Tesseract workers (WP-4). Two long-lived workers (tunable via
// OCR_WORKERS), each recycled after 200 jobs (WASM memory only grows and
// the worker dictionary accumulates words), 30 s timeout per job, bounded
// queue (OCR_WORKER_QUEUE_MAX, default 10) returning a typed busy error
// instead of piling up. Language switching uses reinitialize(), never a
// new worker. Workers idle-terminate after OCR_WORKER_IDLE_MS (unref'd
// timer so it never holds the test runner / process open); call
// shutdownOcrPool() explicitly on server shutdown.
import { createWorker } from 'tesseract.js';
import { LANGUAGE_SETS, langPathForLangs, type LanguageSetId } from './ocrLanguages.ts';

export class OcrEngineError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface OcrJobResult {
  text: string;
  confidence: number;
  wordConfidences: number[];
  processingMs: number;
  languageSet: LanguageSetId;
  engine: string;
}

export interface RecognizeOptions {
  languageSet: LanguageSetId;
  /** Override the set's languages (e.g. eng-only for the MRZ crop pass). */
  langs?: string[];
  psm?: '4' | '6' | '7' | '8' | '11' | '13';
  whitelist?: string;
  timeoutMs?: number;
}

const MAX_WORKERS = Math.max(1, Number(process.env.OCR_WORKERS || 2));
const RECYCLE_AFTER = Math.max(1, Number(process.env.OCR_WORKER_RECYCLE_AFTER || 200));
const JOB_TIMEOUT_MS = Number(process.env.OCR_JOB_TIMEOUT_MS || 30_000);
const QUEUE_MAX = Math.max(1, Number(process.env.OCR_WORKER_QUEUE_MAX || 10));
const IDLE_MS = Number(process.env.OCR_WORKER_IDLE_MS || 120_000);

interface Slot {
  worker: Awaited<ReturnType<typeof createWorker>> | null;
  langsKey: string;
  /** langPath the worker was created with ('cdn' when no local cache). */
  langPathKey: string;
  jobs: number;
  pending: number;
  tail: Promise<unknown>;
}

function wordConfidencesOf(data: unknown): number[] {
  const out: number[] = [];
  const blocks = (data as { blocks?: unknown } | null)?.blocks;
  if (!Array.isArray(blocks)) return out;
  for (const b of blocks as Array<Record<string, unknown>>) {
    const paragraphs = b.paragraphs;
    if (!Array.isArray(paragraphs)) continue;
    for (const p of paragraphs as Array<Record<string, unknown>>) {
      const lines = p.lines;
      if (!Array.isArray(lines)) continue;
      for (const l of lines as Array<Record<string, unknown>>) {
        const words = l.words;
        if (!Array.isArray(words)) continue;
        for (const w of words as Array<Record<string, unknown>>) {
          if (typeof w.confidence === 'number') out.push(w.confidence);
        }
      }
    }
  }
  return out;
}

type WorkerParams = Parameters<Awaited<ReturnType<typeof createWorker>>['setParameters']>[0];

export class OcrWorkerPool {
  private slots: Slot[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;

  constructor() {
    for (let i = 0; i < MAX_WORKERS; i++) {
      this.slots.push({ worker: null, langsKey: '', langPathKey: '', jobs: 0, pending: 0, tail: Promise.resolve() });
    }
  }

  get queueDepth(): number {
    return this.slots.reduce((a, s) => a + s.pending, 0);
  }

  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(async () => {
      void await this.shutdown().catch(() => undefined);
    }, IDLE_MS);
    // Never hold the process / test runner open for the idle timer alone.
    (this.idleTimer as unknown as { unref?: () => void }).unref?.();
  }

  private async ensureWorker(slot: Slot, langs: string[], languageSet: LanguageSetId): Promise<Slot['worker']> {
    const langsKey = langs.join('+');
    const langPath = langPathForLangs(langs, LANGUAGE_SETS[languageSet].tier);
    const langPathKey = langPath || 'cdn';
    // A worker keeps the langPath it was created with: a fast-tier worker
    // cannot reinitialize into standard data (or vice versa). Recreate
    // the worker when the requested tier differs.
    if (slot.worker && slot.langPathKey !== langPathKey) {
      await this.terminateSlot(slot);
    }
    if (!slot.worker) {
      if (!langPath) {
        console.warn(`[ocr] language data for ${languageSet} not fully cached locally — using CDN default langPath`);
      } else {
        console.log(`[ocr] starting worker for ${languageSet} (${langs.join('+')}) langPath=${langPath} gzip=false cache=none`);
      }
      // gzip:true only matches the CDN (which serves .traineddata.gz).
      // Local cache files are plain .traineddata — gzip must be false
      // there, or the worker dies with ENOENT on <lang>.traineddata.gz.
      //
      // cacheMethod:'none' whenever a local langPath is set: the
      // bundled/cache dir IS the source of truth, and tesseract.js
      // checks its on-disk cache FIRST — a stale/corrupt cached pack
      // would silently override the good local files and the scan
      // would return garbage/empty text with no error (proven
      // 2026-12-04: a truncated cached ara.traineddata makes the
      // worker drop Arabic entirely and keep going). The CDN case
      // keeps the default cache (it avoids re-downloading).
      //
      // The logger used to be a no-op, which swallowed the worker's
      // own load messages. It now logs every status change, so a
      // language that fails to load is visible in the server log.
      let lastStatus = '';
      const workerLogger = (m: { status?: string; progress?: number; message?: string }) => {
        const status = String(m.status || m.message || '');
        if (!status) return;
        if (status !== lastStatus) {
          lastStatus = status;
          console.log(`[ocr worker] ${status} ${Math.round((m.progress || 0) * 100)}%`);
        }
      };
      const createWithTimeout = new Promise<never>((_resolve, reject) => {
        const t = setTimeout(
          () => reject(new OcrEngineError('OCR_ENGINE_FAILED', 'Timed out starting OCR worker (language data load)')),
          60_000
        );
        (t as unknown as { unref?: () => void }).unref?.();
      });
      slot.worker = await Promise.race([
        createWorker(langs.join('+'), 1, {
          logger: workerLogger,
          ...(langPath ? { langPath } : {}),
          cachePath: `kelany-ocr-v1-${LANGUAGE_SETS[languageSet].tier}`,
          gzip: !langPath,
          ...(langPath ? { cacheMethod: 'none' } : {})
        }),
        createWithTimeout
      ]);
      slot.langsKey = langsKey;
      slot.langPathKey = langPathKey;
      slot.jobs = 0;
      return slot.worker;
    }
    if (slot.langsKey !== langsKey) {
      await slot.worker.reinitialize(langs.join('+'), 1);
      slot.langsKey = langsKey;
    }
    return slot.worker;
  }

  private async terminateSlot(slot: Slot): Promise<void> {
    const w = slot.worker;
    slot.worker = null;
    slot.langsKey = '';
    slot.langPathKey = '';
    slot.jobs = 0;
    if (w) {
      try {
        await w.terminate();
      } catch {
        // already dead
      }
    }
  }

  async recognize(image: Buffer, opts: RecognizeOptions): Promise<OcrJobResult> {
    if (this.shuttingDown) throw new OcrEngineError('OCR_SHUTDOWN', 'OCR pool is shutting down');
    if (this.queueDepth >= QUEUE_MAX) {
      throw new OcrEngineError('OCR_BUSY', 'Too many scans in progress — please retry in a moment');
    }
    const set = LANGUAGE_SETS[opts.languageSet];
    const langs = opts.langs ?? set.langs;
    // Pick the slot with the shortest queue.
    const slot = this.slots.reduce((a, b) => (a.pending <= b.pending ? a : b));
    slot.pending++;
    const run = slot.tail.then(async () => {
      const started = Date.now();
      try {
        const worker = await this.ensureWorker(slot, langs, opts.languageSet);
        if (!worker) throw new OcrEngineError('OCR_ENGINE_FAILED', 'Could not start OCR worker');
        await worker.setParameters({
          tessedit_pageseg_mode: (opts.psm || '11') as WorkerParams['tessedit_pageseg_mode'],
          tessedit_char_whitelist: opts.whitelist || '',
          preserve_interword_spaces: '1'
        });
        const timeoutMs = opts.timeoutMs ?? JOB_TIMEOUT_MS;
        const job = worker.recognize(image);
        const timer = new Promise<never>((_resolve, reject) => {
          const t = setTimeout(() => reject(new OcrEngineError('OCR_TIMEOUT', `OCR timed out after ${timeoutMs}ms`)), timeoutMs);
          (t as unknown as { unref?: () => void }).unref?.();
        });
        const result = await Promise.race([job, timer]);
        const text = result.data.text || '';
        const confidence = result.data.confidence || 0;
        slot.jobs++;
        if (slot.jobs >= RECYCLE_AFTER) await this.terminateSlot(slot);
        return {
          text,
          confidence,
          wordConfidences: wordConfidencesOf(result.data),
          processingMs: Date.now() - started,
          languageSet: opts.languageSet,
          engine: 'tesseract.js/6.0.1/lstm'
        } satisfies OcrJobResult;
      } catch (err) {
        if (err instanceof OcrEngineError && err.code === 'OCR_TIMEOUT') {
          // A timed-out worker may be wedged — drop it so the next job gets a fresh one.
          await this.terminateSlot(slot);
        }
        if (err instanceof OcrEngineError) throw err;
        throw new OcrEngineError('OCR_ENGINE_FAILED', (err as Error).message || 'OCR engine failed');
      } finally {
        slot.pending--;
        this.armIdleTimer();
      }
    });
    // Keep the chain alive for the next job even if this one rejects.
    slot.tail = run.catch(() => undefined);
    return run;
  }

  /**
   * Spawn the first worker now (warm-up) so the first scan on a cold
   * instance does not pay worker + language-data load inside the
   * receptionist's wait. Serialised on the slot's own tail so a real
   * job queued behind it simply waits for the same worker. Never
   * throws to the caller.
   */
  async warmUp(): Promise<void> {
    const slot = this.slots[0];
    if (!slot || slot.worker) return;
    const run = slot.tail.then(async () => {
      try {
        await this.ensureWorker(slot, LANGUAGE_SETS.core.langs, 'core');
      } catch (err) {
        console.warn(`[ocr] tesseract warm-up failed (first scan will retry): ${(err as Error).message}`);
      }
    });
    slot.tail = run.catch(() => undefined);
    await run;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    await Promise.all(this.slots.map(async (s) => await this.terminateSlot(s)));
    this.shuttingDown = false;
  }
}

let pool: OcrWorkerPool | null = null;

export function getOcrPool(): OcrWorkerPool {
  if (!pool) pool = new OcrWorkerPool();
  return pool;
}

export async function shutdownOcrPool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    await p.shutdown();
  }
}
