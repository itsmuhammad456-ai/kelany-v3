/**
 * Voice input for the assistant panel (wave 2, item 7, part 2).
 *
 * Web Speech API (Chrome: window.webkitSpeechRecognition) — the
 * practical option: no heavy work on the weak reception device, the
 * browser does the recognition. Privacy, stated honestly: Chrome's
 * SpeechRecognition sends the audio to Google's speech service to
 * turn it into text — nothing is recorded or stored by Kelany, and
 * the mic button asks for explicit consent the first time (persisted
 * in localStorage) before ever starting recognition. Declining keeps
 * typing as the only input.
 *
 * Graceful fallback: when the API is unavailable (Firefox, headless
 * Chromium, older browsers) the mic button says so calmly and typing
 * stays the input — never a crash, never a dead button.
 *
 * The constructor is read lazily on every call (no module-level
 * caching) so tests and the browser check can inject a fake.
 */

/** Minimal Web Speech API surface (Chrome: webkitSpeechRecognition). */
export interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

export interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
  resultIndex: number;
}

export interface SpeechRecognitionErrorEventLike {
  error: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  const ctor = (w.SpeechRecognition ?? w.webkitSpeechRecognition) as SpeechRecognitionCtor | undefined;
  return typeof ctor === 'function' ? ctor : null;
}

export function isVoiceInputAvailable(): boolean {
  return getSpeechRecognitionCtor() !== null;
}

/** Explicit consent for the mic (persisted in localStorage). */
export const VOICE_CONSENT_KEY = 'kelany_voice_consent';

export type VoiceConsent = 'granted' | 'denied' | null;

export interface ConsentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): ConsentStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getVoiceConsent(storage: ConsentStorage | null = defaultStorage()): VoiceConsent {
  const v = storage?.getItem(VOICE_CONSENT_KEY);
  return v === 'granted' || v === 'denied' ? v : null;
}

export function setVoiceConsent(value: 'granted' | 'denied', storage: ConsentStorage | null = defaultStorage()): void {
  try {
    storage?.setItem(VOICE_CONSENT_KEY, value);
  } catch {
    // Persistence is a nicety; the mic still works for this session.
  }
}

export interface VoiceInputOptions {
  /** BCP-47 tag, e.g. 'ar-EG' / 'en-US'. */
  lang: string;
  /** Live interim transcript (shown in the input, never sent). */
  onInterim?: (text: string) => void;
  /** Final transcript — the caller sends it like typed text. */
  onFinal: (text: string) => void;
  /** Recognition error code: 'not-allowed' | 'no-speech' | 'network' | ... */
  onError?: (code: string) => void;
  onEnd?: () => void;
}

/**
 * Start one-shot recognition. Returns a stop handle, or null when the
 * API is unavailable (the caller shows the typing fallback).
 */
export function startVoiceInput(opts: VoiceInputOptions): { stop: () => void } | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) return null;
  const rec = new Ctor();
  rec.lang = opts.lang;
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  rec.onresult = (event) => {
    let interim = '';
    let finalText = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i];
      const alt = result[0];
      if (!alt) continue;
      if (result.isFinal) finalText += alt.transcript;
      else interim += alt.transcript;
    }
    if (interim) opts.onInterim?.(interim);
    const text = finalText.trim();
    if (text) opts.onFinal(text);
  };
  rec.onerror = (event) => {
    opts.onError?.(event?.error || 'unknown');
  };
  rec.onend = () => {
    opts.onEnd?.();
  };
  try {
    rec.start();
  } catch {
    // start() can throw synchronously (e.g. no mic / blocked context):
    // report it like a permission error instead of crashing the panel.
    opts.onError?.('not-allowed');
    return null;
  }
  return {
    stop: () => {
      try {
        rec.stop();
      } catch {
        // Already stopped — nothing to do.
      }
    }
  };
}
