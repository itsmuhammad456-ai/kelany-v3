import { apiFetch } from './api';

/** Frozen contract — see ~/workspace/ai-assistant/plan.md. Read-only, Phase 1. */
export interface AskAssistantResponse {
  ok: boolean;
  intent: string;
  answer: string;
  sources: string[];
  refused: boolean;
  at: string;
  /** Structured availability payload (distribution, alternatives, draft). */
  rich?: AvailabilityRich | null;
}

export interface AvailabilityPlacedUnit {
  kind: 'room' | 'suite';
  roomId?: number;
  suiteId?: number;
  roomIds: number[];
  label: string;
  typeName: string;
  floorName: string;
  floorId: number;
  guests: number;
  capacity: number;
  nightlyRate: number;
  total: number;
}

export interface AvailabilityAlternative {
  checkIn: string;
  checkOut: string;
  dateLabel: string;
  totalPrice: number;
  roomsCount: number;
  fits: boolean;
  question: string;
}

export interface AvailabilityRich {
  kind: 'availability' | 'group';
  checkIn: string;
  checkOut: string;
  nights: number;
  dateLabel: string;
  totalRooms: number;
  freeCount: number;
  occupancyPct: number;
  freeByType: Array<{ typeName: string; count: number; nightlyFrom: number }>;
  suitesWhole: Array<{ name: string; available: boolean }>;
  guests?: number;
  distribution?: AvailabilityPlacedUnit[];
  unplaced?: number;
  totalPrice?: number;
  currency: string;
  alternatives?: AvailabilityAlternative[];
  cheapestShift?: { checkIn: string; dateLabel: string; totalPrice: number; saves: number } | null;
  draftText?: string | null;
  hints: string[];
}

export interface AnomalyFlag {
  rule: string;
  severity: string;
  evidence: { text: string; ref: string };
}

export interface AnomalyFlagsResponse {
  flags: AnomalyFlag[];
}

/**
 * Ask the Kelany assistant a question (Arabic). The server answers from
 * live system data only; it never invents numbers and refuses money
 * actions / out-of-permission questions with `refused: true`.
 */
export async function askAssistant(question: string): Promise<AskAssistantResponse> {
  return apiFetch<AskAssistantResponse>('/api/assistant/ask', {
    method: 'POST',
    body: JSON.stringify({ question: question.trim().slice(0, 500) })
  });
}

/**
 * Advisory anomaly flags (gold dot on the top-bar button). May 403 for
 * roles without reports.view / approvals.view — callers must treat any
 * failure silently (no dot, no error shown).
 */
export async function getAnomalyFlags(): Promise<AnomalyFlagsResponse> {
  return apiFetch<AnomalyFlagsResponse>('/api/assistant/anomaly-flags');
}
