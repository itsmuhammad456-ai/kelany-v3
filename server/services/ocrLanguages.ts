// On-demand OCR language sets (WP-5). Language data priority:
// 1. BUNDLED with the repo: server/assets/tessdata/<tier>/ (eng+ara fast
//    ship in git, so a fresh pull works with zero downloads — this is what
//    makes ID/passport scans work on a machine whose data/tessdata/ is empty).
// 2. On-disk cache: data/tessdata/<tier>/ (gitignored, never committed),
//    filled on demand by ensureLanguageData (GitHub raw, jsDelivr fallback).
// 3. Only if neither has the full set does tesseract fall back to its CDN
//    default — and that fallback is logged loudly, never a silent downgrade
//    to English-only.
// Sizes (on disk, .traineddata): fast eng 4.11 MB, ara 1.43 MB,
// chi_sim 2.47 MB, chi_tra ~2.5 MB; standard eng 15.4 MB, ara 12.6 MB,
// chi_sim 13.1 MB, chi_tra 13 MB.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type LanguageSetId = 'core' | 'core-accurate' | 'cjk-sim' | 'cjk-tra' | 'cjk-accurate';

export interface LanguageSet {
  id: LanguageSetId;
  langs: string[];
  tier: 'fast' | 'standard';
  description: string;
}

export const LANGUAGE_SETS: Record<LanguageSetId, LanguageSet> = {
  core: { id: 'core', langs: ['eng', 'ara'], tier: 'fast', description: 'English + Arabic (fast)' },
  'core-accurate': { id: 'core-accurate', langs: ['eng', 'ara'], tier: 'standard', description: 'English + Arabic (standard accuracy)' },
  'cjk-sim': { id: 'cjk-sim', langs: ['eng', 'chi_sim'], tier: 'fast', description: 'English + Simplified Chinese (fast)' },
  'cjk-tra': { id: 'cjk-tra', langs: ['eng', 'chi_tra'], tier: 'fast', description: 'English + Traditional Chinese (fast)' },
  'cjk-accurate': { id: 'cjk-accurate', langs: ['eng', 'chi_sim'], tier: 'standard', description: 'English + Simplified Chinese (standard accuracy)' }
};

export function tessdataDir(tier: 'fast' | 'standard' = 'fast'): string {
  return path.resolve(process.env.KELANY_TESSDATA_DIR || `./data/tessdata/${tier}`);
}

/**
 * Exact on-disk sizes (bytes) of the repo-bundled fast language packs.
 * A size mismatch means the file on disk is NOT the shipped pack
 * (corrupt / truncated / replaced) — the bundled dir is then treated as
 * incomplete and the scan falls back to the cache/CDN instead of running
 * Tesseract on a corrupt model. A corrupt model fails SILENTLY: the
 * worker loads what it can (or nothing) and returns garbage/empty text
 * with no error, which is exactly the "0% confidence, all fields empty"
 * symptom seen on a perfect photo (2026-12-04). Sizes are the pinned
 * tessdata_fast packs shipped in server/assets/tessdata/fast/.
 */
export const BUNDLED_FAST_SIZES: Record<string, number> = { eng: 4113088, ara: 1432056 };

/**
 * Repo-bundled language data: server/assets/tessdata/<tier>/, shipped in
 * git (fast eng+ara only, ~5.5 MB). Resolved relative to this module file,
 * never to the working directory, so it works from any cwd and on a fresh
 * pull with an empty data/tessdata/ and no network at all.
 */
export function bundledTessdataDir(tier: 'fast' | 'standard' = 'fast'): string {
  return fileURLToPath(new URL(`../assets/tessdata/${tier}`, import.meta.url));
}

function downloadUrls(lang: string, tier: 'fast' | 'standard'): string[] {
  const repo = tier === 'fast' ? 'tessdata_fast' : 'tessdata';
  return [
    `https://raw.githubusercontent.com/tesseract-ocr/${repo}/main/${lang}.traineddata`,
    `https://cdn.jsdelivr.net/gh/tesseract-ocr/${repo}@main/${lang}.traineddata`
  ];
}

export interface EnsureLanguageResult {
  setId: LanguageSetId;
  langs: string[];
  cached: string[];
  downloaded: string[];
  missing: string[];
  /** bytes on disk per language (0 when missing) */
  sizes: Record<string, number>;
}

/** Ensure every pack of a set is on disk; download what is missing. */
export async function ensureLanguageData(setId: LanguageSetId): Promise<EnsureLanguageResult> {
  const set = LANGUAGE_SETS[setId];
  const dir = tessdataDir(set.tier);
  fs.mkdirSync(dir, { recursive: true });
  const cached: string[] = [];
  const downloaded: string[] = [];
  const missing: string[] = [];
  const sizes: Record<string, number> = {};
  for (const lang of set.langs) {
    const file = path.join(dir, `${lang}.traineddata`);
    if (fs.existsSync(file) && fs.statSync(file).size > 100_000) {
      cached.push(lang);
      sizes[lang] = fs.statSync(file).size;
      continue;
    }
    let ok = false;
    for (const url of downloadUrls(lang, set.tier)) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
        if (!res.ok) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100_000) continue;
        fs.writeFileSync(file, buf);
        downloaded.push(lang);
        sizes[lang] = buf.length;
        ok = true;
        break;
      } catch {
        // try the next mirror
      }
    }
    if (!ok) {
      missing.push(lang);
      sizes[lang] = 0;
    }
  }
  return { setId, langs: set.langs, cached, downloaded, missing, sizes };
}

/** On-disk size (bytes) of each language set — 0 for packs not cached. */
export function languageSetSizes(): Record<LanguageSetId, { bytes: number; present: string[]; missing: string[] }> {
  const out = {} as Record<LanguageSetId, { bytes: number; present: string[]; missing: string[] }>;
  for (const [id, set] of Object.entries(LANGUAGE_SETS) as Array<[LanguageSetId, LanguageSet]>) {
    const dir = tessdataDir(set.tier);
    let bytes = 0;
    const present: string[] = [];
    const missing: string[] = [];
    for (const lang of set.langs) {
      const file = path.join(dir, `${lang}.traineddata`);
      if (fs.existsSync(file)) {
        bytes += fs.statSync(file).size;
        present.push(lang);
      } else {
        missing.push(lang);
      }
    }
    out[id] = { bytes, present, missing };
  }
  return out;
}

/**
 * Pick the smallest language set for a scan. The client sends a
 * document-type / language hint; the server decides. Arabic is always
 * paired with English; Chinese is always paired with English; ara+chi
 * are never loaded together (no document needs both).
 */
export function pickLanguageSet(opts: {
  languageHint?: string;
  issuingState?: string;
  mode?: 'fast' | 'accurate';
  textHasCjk?: boolean;
}): LanguageSetId {
  const hint = (opts.languageHint || '').toLowerCase();
  const accurate = opts.mode === 'accurate';
  if (hint === 'chi_tra' || opts.issuingState === 'TWN' || opts.issuingState === 'HKG' || opts.issuingState === 'MAC') {
    return accurate ? 'cjk-accurate' : 'cjk-tra';
  }
  if (hint === 'chi_sim' || hint === 'chi' || hint === 'zh' || opts.issuingState === 'CHN' || opts.textHasCjk) {
    return accurate ? 'cjk-accurate' : 'cjk-sim';
  }
  return accurate ? 'core-accurate' : 'core';
}

/** langPath to pass to createWorker, or undefined when the set is in neither the bundled data nor the cache (CDN default). */
export function langPathForSet(setId: LanguageSetId): string | undefined {
  const set = LANGUAGE_SETS[setId];
  return langPathForLangs(set.langs, set.tier);
}

/** langPath for an arbitrary language list (e.g. the eng-only MRZ pass). */
export function langPathForLangs(langs: string[], tier: 'fast' | 'standard' = 'fast'): string | undefined {
  // 1. Bundled with the repo (fast eng+ara) — works on a fresh pull with
  //    an empty data/tessdata/ and no network at all. Bundled files are
  //    checked by EXACT size: a corrupt pack must never be used (see
  //    BUNDLED_FAST_SIZES) — a size mismatch logs loudly and falls
  //    through to the cache/CDN instead of silently degrading the scan.
  // 2. On-disk cache (data/tessdata/<tier>/, possibly downloaded on demand).
  const bundledDir = bundledTessdataDir(tier);
  for (const dir of [bundledDir, tessdataDir(tier)]) {
    const isBundled = dir === bundledDir;
    const complete = langs.every((lang) => {
      const f = path.join(dir, `${lang}.traineddata`);
      if (!fs.existsSync(f)) return false;
      const size = fs.statSync(f).size;
      if (isBundled && tier === 'fast' && BUNDLED_FAST_SIZES[lang] !== undefined) {
        if (size !== BUNDLED_FAST_SIZES[lang]) {
          console.warn(
            `[ocr] bundled language file ${lang}.traineddata has unexpected size ${size} (expected ${BUNDLED_FAST_SIZES[lang]}) — ignoring bundled dir, falling back to cache/CDN`
          );
          return false;
        }
        return true;
      }
      return size > 100_000;
    });
    if (complete) return dir;
  }
  return undefined;
}

export interface LangPathFileInfo {
  lang: string;
  size: number;
  /** true when the file exists and passes the size check for its source. */
  ok: boolean;
}

export interface LangPathDescription {
  /** Where the worker will load language data from. */
  source: 'bundled' | 'cache' | 'cdn';
  /** Resolved langPath (null when falling back to the tesseract.js CDN). */
  langPath: string | null;
  files: LangPathFileInfo[];
}

/**
 * Where a scan's language data will come from, with per-file sizes —
 * the diagnostic the server log prints on every scan, so a machine
 * whose bundled packs are missing/corrupt (or whose worker falls back
 * to the CDN) is visible instead of guessed.
 */
export function describeLangPath(langs: string[], tier: 'fast' | 'standard' = 'fast'): LangPathDescription {
  const resolved = langPathForLangs(langs, tier);
  if (!resolved) {
    return {
      source: 'cdn',
      langPath: null,
      files: langs.map((lang) => ({ lang, size: 0, ok: false }))
    };
  }
  const isBundled = resolved === bundledTessdataDir(tier);
  return {
    source: isBundled ? 'bundled' : 'cache',
    langPath: resolved,
    files: langs.map((lang) => {
      const f = path.join(resolved, `${lang}.traineddata`);
      const size = fs.existsSync(f) ? fs.statSync(f).size : 0;
      const ok =
        size > 100_000 &&
        (!isBundled || tier !== 'fast' || BUNDLED_FAST_SIZES[lang] === undefined || size === BUNDLED_FAST_SIZES[lang]);
      return { lang, size, ok };
    })
  };
}
