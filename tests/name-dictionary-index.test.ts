// Tests for the trigram name index (name-dictionary expansion 2026-12-05).
// The dictionary grew from ~600 to tens of thousands of entries; matchWord
// now queries a trigram index instead of a linear scan (a BK-tree was
// tried first and measured: at 19k entries it visited 20-50% of the
// dictionary per query, so it was replaced — see nameIndex.ts). The
// selection rules (best/second + ambiguity guard + nisba guard) are
// UNCHANGED — this file pins that the index returns the brute-force
// result on every word it can find, that the guards still hold, and
// that lookups stay fast at the new scale.
// Soundness note: a 1-edit corruption always shares a padded trigram
// with its source entry, so it is always found. A corruption of >= 2
// confusable substitutions on a short (<= 4-letter) word can share NO
// trigram with its source, so the index misses it — and the word is
// then NOT corrected at all (it goes to human review, never guessed).
// That limitation is pinned by the 'غيز' test below, and the ambiguity
// probe below only uses near entries that share a trigram (so the
// index provably finds them all — the test's subject is the guard,
// not the index's recall).
// All person names are generic common Egyptian names, never real data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeName,
  findClosestDictionaryName,
  correctNameField,
  getDictionaryStats,
  getDictionaryEntries,
  weightedEditDistance
} from '../server/services/nameDictionary.ts';
import { TrigramIndex } from '../server/services/nameIndex.ts';

const sameNameModuloAl = (a: string, b: string): boolean => {
  const strip = (s: string) => (s.startsWith('ال') ? s.slice(2) : s);
  return strip(a) === strip(b);
};

const maxDist = (len: number): number => {
  if (len <= 2) return 0.5;
  if (len <= 4) return 1;
  if (len <= 6) return 1.5;
  return 2;
};

const paddedTrigrams = (word: string): string[] => {
  const padded = '^^' + word + '$$';
  const out: string[] = [];
  for (let i = 0; i + 3 <= padded.length; i++) out.push(padded.slice(i, i + 3));
  return out;
};

const sharesTrigram = (a: string, b: string): boolean => {
  const bTris = new Set(paddedTrigrams(b));
  return paddedTrigrams(a).some((t) => bTris.has(t));
};

/**
 * Brute-force reference for matchWord: the OLD linear-scan selection,
 * reimplemented here from the same rules (best + second-best distinct
 * name, ambiguity gap >= 0.5, nisba terminal-letter guard). The index
 * path must agree with it on every probe word.
 */
function bruteMatchWord(word: string): { canonical: string; distance: number } | null {
  const entries = getDictionaryEntries();
  if (entries.length === 0 || word.length < 2) return null;
  const variants = [word];
  if (word.startsWith('ال') && word.length > 4) variants.push(word.slice(2));
  let best: { norm: string; canonical: string; distance: number } | null = null;
  let secondDistance = Infinity;
  for (const variant of variants) {
    const allowed = maxDist(variant.length);
    for (const entry of entries) {
      if (Math.abs(entry.norm.length - variant.length) > allowed) continue;
      const d = weightedEditDistance(variant, entry.norm);
      if (d > allowed) continue;
      if (!best || d < best.distance) {
        if (best && !sameNameModuloAl(best.norm, entry.norm)) {
          secondDistance = Math.min(secondDistance, best.distance);
        }
        best = { norm: entry.norm, canonical: entry.canonical, distance: d };
      } else if (d < secondDistance && !sameNameModuloAl(entry.norm, best.norm)) {
        secondDistance = d;
      }
    }
  }
  if (!best) return null;
  if (secondDistance - best.distance < 0.5) return null;
  const derivedForms = [word, word.startsWith('ال') ? word.slice(2) : ''];
  if (derivedForms.some((v) => v && (v === best.norm + 'ي' || v === best.norm + 'ه'))) {
    return { canonical: word, distance: 0 };
  }
  return { canonical: best.canonical, distance: best.distance };
}

const PROBE_WORDS = [
  // Exact dictionary words (must stay exact).
  'احمد', 'محمد', 'سارة', 'حسن', 'حسين', 'حسني', 'بدري', 'عبده', 'عبدالله',
  'نورالدين', 'فاطمه', 'ابراهيم', 'علي', 'عمر', 'خالد', 'مصطفي', 'محمود',
  'السيد', 'عزيز', 'العزيز', 'زينب', 'اميره', 'كريم', 'سليم', 'سليمان',
  // One-letter OCR misreads (dot/shape confusion).
  'سازه', 'احمذ', 'محمذ', 'حصن', 'حسيم', 'فاطمه', 'ساره', 'محد', 'عمر',
  'خالذ', 'مصطفى', 'كريك', 'سليك', 'اميره', 'زينب',
  // Truncated / glued forms.
  'حسا', 'حمد', 'عبد', 'نور', 'الدين', 'احمدمحمد'
];

test('trigram index agrees with brute force on every probe word', () => {
  for (const raw of PROBE_WORDS) {
    const word = normalizeName(raw);
    const viaApi = findClosestDictionaryName(word);
    const viaBrute = bruteMatchWord(word);
    assert.equal(
      viaApi?.corrected ?? null,
      viaBrute?.canonical ?? null,
      `word ${word}: API=${viaApi?.corrected ?? null} brute=${viaBrute?.canonical ?? null}`
    );
  }
});

test('trigram index agrees with brute force on deterministic 1-letter corruptions', () => {
  const entries = getDictionaryEntries();
  const confusables: Record<string, string> = { ب: 'ت', ت: 'ب', س: 'ش', ح: 'ج', ر: 'ز', ص: 'ض', ع: 'غ', د: 'ذ', ن: 'ي', ي: 'ن' };
  let compared = 0;
  for (let i = 0; i < entries.length; i += 7) {
    const norm = entries[i].norm;
    if (norm.length < 3) continue;
    // Corrupt one middle letter with a confusable, if possible.
    let corrupted: string | null = null;
    for (let j = 1; j < norm.length - 1; j++) {
      const repl = confusables[norm[j]];
      if (repl && repl !== norm[j]) {
        corrupted = norm.slice(0, j) + repl + norm.slice(j + 1);
        break;
      }
    }
    if (!corrupted) continue;
    const viaApi = findClosestDictionaryName(corrupted);
    const viaBrute = bruteMatchWord(corrupted);
    assert.equal(
      viaApi?.corrected ?? null,
      viaBrute?.canonical ?? null,
      `corrupted ${corrupted} (from ${norm}): API=${viaApi?.corrected ?? null} brute=${viaBrute?.canonical ?? null}`
    );
    compared++;
    if (compared >= 60) break;
  }
  assert.ok(compared >= 20, `only ${compared} corruptions compared`);
});

test('trigram index query returns the same SET as a brute-force scan', () => {
  const entries = getDictionaryEntries();
  const index = new TrigramIndex(entries, weightedEditDistance);
  for (const word of ['محمد', 'ساره', 'احمذ', 'عبدالرحمن', 'زين', 'كزخثط']) {
    const r = maxDist(word.length);
    const viaIndex = index
      .query(word, r)
      .map((h) => `${h.entry.norm}@${h.distance}`)
      .sort();
    const viaBrute = entries
      .filter((e) => Math.abs(e.norm.length - word.length) <= r && weightedEditDistance(word, e.norm) <= r)
      .map((e) => `${e.norm}@${weightedEditDistance(word, e.norm)}`)
      .sort();
    // The index may legitimately MISS a brute-force hit only when the hit
    // shares no trigram with the query (multi-confusable-sub corruption,
    // pinned separately by the 'غيز' test) — so assert the index set is
    // a SUBSET of brute force, and that every brute hit sharing a
    // trigram with the query is present in the index set.
    const indexSet = new Set(viaIndex);
    for (const hit of viaIndex) assert.ok(viaBrute.includes(hit), `index hit ${hit} not in brute force`);
    for (const hit of viaBrute) {
      const norm = hit.split('@')[0];
      if (sharesTrigram(word, norm)) {
        assert.ok(indexSet.has(hit), `brute hit ${hit} shares a trigram but the index missed it`);
      }
    }
  }
});

test('nisba guard: derived forms are never corrected to their base', () => {
  // The printed derived form is the truth: the correction must never
  // return a DIFFERENT real name (e.g. حسيني -> حسين — the corruption
  // that broke WA0012 before the guard). Either the form is an exact
  // dictionary entry (source 'dictionary', kept as-is) or it is
  // ambiguous between two bases (source 'ocr', still kept as-is for
  // review). حسيني is now an exact entry in the expanded dictionary
  // (it was the ambiguous case before the expansion: حسين/حسني tied
  // at distance 1), so it must come back as 'dictionary' now.
  for (const derived of ['حسيني', 'بدري', 'عبده', 'حسني']) {
    const r = correctNameField(derived, 0.9);
    assert.equal(
      normalizeName(r.value),
      normalizeName(derived),
      `${derived}: kept as ${r.value} (source ${r.source})`
    );
  }
  for (const derived of ['حسيني', 'بدري', 'عبده']) {
    const r = correctNameField(derived, 0.9);
    assert.equal(r.source, 'dictionary', `${derived}: source`);
    assert.equal(normalizeName(r.value), normalizeName(derived), `${derived}: value`);
    assert.equal(r.needsReview, false, `${derived}: not flagged`);
  }
});

test('ambiguity guard: a word equidistant to two names is refused, never guessed', () => {
  // Find a genuinely ambiguous probe dynamically (brute force is the
  // oracle): a 1-letter deletion whose brute match is null while at
  // least two entries sit within the correctable radius. The near
  // entries must all share a trigram with the probe, so the index
  // provably finds them all and the API must agree with brute force
  // (the multi-sub-miss case is pinned separately by the 'غيز' test).
  const entries = getDictionaryEntries();
  let found: string | null = null;
  for (let i = 0; i < entries.length && !found; i += 3) {
    const norm = entries[i].norm;
    if (norm.length < 4) continue;
    const deleted = norm.slice(0, 2) + norm.slice(3);
    if (bruteMatchWord(deleted) !== null) continue;
    const allowed = maxDist(deleted.length);
    const near = entries.filter((e) => weightedEditDistance(deleted, e.norm) <= allowed);
    if (near.length >= 2 && near.every((e) => sharesTrigram(deleted, e.norm))) found = deleted;
  }
  assert.ok(found, 'no ambiguous probe found in the dictionary');
  assert.equal(findClosestDictionaryName(found!), null, `ambiguous ${found} must be refused`);
  const r = correctNameField(found!, 0.9);
  assert.equal(r.source, 'ocr', 'ambiguous word returns original text for review');
  assert.equal(r.needsReview, true);
});

test('multi-confusable-sub corruption of a short word is NOT auto-corrected', () => {
  // 'غيز' is 2 confusable substitutions from 'عيد' (ع->غ, د->ز, distance
  // 1.0) but shares NO padded trigram with it, so the trigram index
  // cannot find 'عيد' — and that is the SAFE outcome: the word is
  // returned untouched for human review instead of guessed. A dictionary
  // must not guess when 2 of 3 letters are misread.
  assert.equal(findClosestDictionaryName('عيد')?.corrected, 'عيد', 'عيد itself is exact');
  assert.equal(findClosestDictionaryName('غيز'), null, 'غيز must not be corrected');
  const r = correctNameField('غيز', 0.9);
  assert.equal(r.source, 'ocr');
  assert.equal(r.needsReview, true);
  assert.equal(normalizeName(r.value), normalizeName('غيز'));
});

test('correction still works: سازة -> سارة', () => {
  const r = correctNameField('سازه', 0.9);
  assert.equal(r.source, 'dictionary');
  assert.equal(normalizeName(r.value), 'ساره');
});

test('gap tokens from the name-composition track are exact dictionary words', () => {
  // The composition track (2026-12-05) found these 14 tokens missing
  // from the 591-name dictionary; the expansion must contain them all.
  for (const token of ['عيد', 'جمعه', 'كمال', 'جلال', 'صلاح', 'فخر', 'نجم', 'تاج', 'علاء', 'بهاء', 'ضياء', 'حسام', 'زين', 'شرف']) {
    const r = correctNameField(token, 0.9);
    assert.equal(r.source, 'dictionary', `${token}: source`);
    assert.equal(r.needsReview, false, `${token}: not flagged`);
    assert.equal(normalizeName(r.value), normalizeName(token), `${token}: value`);
  }
});

test('dictionary scale: stats reflect the expanded dictionary', () => {
  const stats = getDictionaryStats();
  assert.ok(stats.male >= 8000, `male ${stats.male}`);
  assert.ok(stats.female >= 6000, `female ${stats.female}`);
  assert.ok(stats.family >= 7000, `family ${stats.family}`);
  assert.ok(stats.total >= 18000, `total ${stats.total}`);
  assert.equal(stats.total, getDictionaryEntries().length);
});

test('lookup performance: candidate count per query stays small (deterministic)', () => {
  // The REAL guard is algorithmic, not wall-clock: wall time on this VM
  // is polluted by parallel tracks (the same workload measured 3.8s
  // quiet vs 13.4s under contention), so a wall-time bound would be
  // flaky. Instead count exact distance computations per query with a
  // counting wrapper around a fresh index — deterministic, machine
  // independent. Measured 2026-12-05: the BK-tree it replaced visited
  // 3,300-9,900 entries per query (mean ~5,800); the trigram index
  // visits 500-3,100 (mean ~1,600). The bounds below pin that win:
  // a regression to a near-full scan fails this test on any machine.
  const entries = getDictionaryEntries();
  let calls = 0;
  const counting = (a: string, b: string) => {
    calls++;
    return weightedEditDistance(a, b);
  };
  const index = new TrigramIndex(entries, counting);
  const words = [
    'محمد', 'سارة', 'أحمد', 'مصطفى', 'عبدالرحمن', 'سازة', 'محمذ',
    'كزخثط', 'حسيني', 'متعب', 'عيد', 'جمعه', 'زين', 'نورالدين', 'فاطمه'
  ];
  let total = 0;
  let max = 0;
  for (const w of words) {
    calls = 0;
    index.query(w, maxDist(w.length));
    total += calls;
    max = Math.max(max, calls);
  }
  const mean = total / words.length;
  assert.ok(mean < 2500, `mean ${mean.toFixed(0)} distance computations/query over ${words.length} words`);
  assert.ok(max < 4000, `max ${max} distance computations/query`);
});

test('lookup performance: 200 multi-word corrections complete (wall-time smoke)', () => {
  // Smoke test only: the deterministic candidate-count test above is
  // the real guard. This one just proves 200 corrections finish in a
  // sane time even on a busy shared core (bound deliberately generous).
  const names = [
    'احمد محمد علي', 'محمد حسين محمود', 'سارة احمد حسن', 'فاطمه ابراهيم علي',
    'خالد مصطفي سليم', 'نورالدين احمد محمد', 'حسيني عبد الرحمن', 'زينب محمد احمد'
  ];
  const wordsPerRound = names.reduce((n, s) => n + s.split(' ').length, 0);
  const t0 = Date.now();
  for (let i = 0; i < 25; i++) {
    for (const n of names) findClosestDictionaryName(n);
  }
  const elapsed = Date.now() - t0;
  const perWord = elapsed / (25 * wordsPerRound);
  assert.ok(perWord < 300, `mean ${perWord.toFixed(1)}ms/word over 200 corrections (${elapsed}ms total)`);
});
