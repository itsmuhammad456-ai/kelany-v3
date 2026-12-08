import { Router, type Response } from 'express';
import { getDb } from '../db/connection.ts';
import { requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.ts';
import {
  answerQuestion,
  getAnomalyFlags,
  getLateToday,
  getMyPending,
  type AssistantIntent
} from '../services/assistantService.ts';

export const assistantRouter = Router();

const MAX_QUESTION_CHARS = 500;

function askResponse(
  res: Response,
  result: { intent: AssistantIntent; answer: string; sources: string[]; refused: boolean; rich?: unknown }
): void {
  res.json({
    ok: true,
    intent: result.intent,
    answer: result.answer,
    sources: result.sources,
    refused: result.refused,
    rich: result.rich ?? null,
    at: new Date().toISOString()
  });
}

// POST /api/assistant/ask — deterministic read-only answers. No
// POST/PATCH/DELETE is ever issued from the assistant; a money-action
// question is answered with a polite refusal instead.
assistantRouter.post('/assistant/ask', requireAuth, (req: AuthedRequest, res) => {
  const raw = typeof req.body?.question === 'string' ? req.body.question : '';
  const question = raw.trim().slice(0, MAX_QUESTION_CHARS);
  if (!question) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السؤال فارغ' });
    return;
  }
  const result = answerQuestion(getDb(), req.user!, question);
  askResponse(res, result);
});

// GET /api/assistant/my-pending — the caller's own pending approval
// requests only (requested_by = me). No names or amounts of others.
assistantRouter.get('/assistant/my-pending', requireAuth, (req: AuthedRequest, res) => {
  res.json({ items: getMyPending(getDb(), req.user!) });
});

// GET /api/assistant/late-today — hr.view only.
assistantRouter.get(
  '/assistant/late-today',
  requireAuth,
  requirePermission('hr.view'),
  (req: AuthedRequest, res) => {
    res.json(getLateToday(getDb(), req.user!.propertyId));
  }
);

// GET /api/assistant/anomaly-flags — reports.view OR approvals.view.
// Advisory only: flags are for human review, never an action.
assistantRouter.get(
  '/assistant/anomaly-flags',
  requireAuth,
  requirePermission('reports.view', 'approvals.view'),
  (req: AuthedRequest, res) => {
    res.json({ flags: getAnomalyFlags(getDb(), req.user!.propertyId) });
  }
);
