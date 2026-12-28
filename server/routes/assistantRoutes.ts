import { Router, type Response } from 'express';
import { getDb } from '../db/database.ts';
import { requireAuth, requirePermission, type AuthedRequest } from '../middleware/auth.ts';
import {
  answerQuestion,
  getAnomalyFlags,
  getLateToday,
  getMyPending,
  type AssistantContext,
  type AssistantIntent
} from '../services/assistantService.ts';
import { findSystemPage } from '../services/systemKnowledgeService.ts';
import { suggestedQuestionsFor } from '../services/assistantRoleCatalog.ts';
import {
  clearLearning,
  LearningError,
  learningAuditTrail,
  learningPatterns,
  listLearning,
  mutateLearning,
  recordFeedback,
  teachFromPage
} from '../services/assistantLearningAdminService.ts';

export const assistantRouter = Router();

const MAX_QUESTION_CHARS = 500;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ROOM_RE = /^\d{1,4}$/;

/** Validate client-carried chat context (v2): wrong shapes are dropped, never trusted blindly. */
function validContext(v: unknown): AssistantContext | null {
  if (!v || typeof v !== 'object') return null;
  const c = v as Record<string, unknown>;
  const out: AssistantContext = {};
  if (typeof c.checkIn === 'string' && ISO_DATE_RE.test(c.checkIn)) out.checkIn = c.checkIn;
  if (typeof c.checkOut === 'string' && ISO_DATE_RE.test(c.checkOut)) out.checkOut = c.checkOut;
  if (typeof c.nights === 'number' && Number.isFinite(c.nights) && c.nights >= 1 && c.nights <= 30) out.nights = Math.floor(c.nights);
  if (typeof c.guests === 'number' && Number.isFinite(c.guests) && c.guests >= 1 && c.guests <= 500) out.guests = Math.floor(c.guests);
  if (typeof c.roomNumber === 'string' && ROOM_RE.test(c.roomNumber)) out.roomNumber = c.roomNumber;
  if (typeof c.lastIntent === 'string' && c.lastIntent.length <= 40) out.lastIntent = c.lastIntent;
  return out;
}

function askResponse(
  res: Response,
  result: { intent: AssistantIntent; answer: string; sources: string[]; refused: boolean; rich?: unknown; context?: AssistantContext | null },
  incomingContext?: AssistantContext | null
): void {
  res.json({
    ok: true,
    intent: result.intent,
    answer: result.answer,
    sources: result.sources,
    refused: result.refused,
    rich: result.rich ?? null,
    // The server's context when present, otherwise the incoming one
    // (so a refusal does not wipe the open chat).
    context: result.context ?? incomingContext ?? null,
    at: new Date().toISOString()
  });
}

// POST /api/assistant/ask — deterministic read-only answers. No
// POST/PATCH/DELETE is ever issued from the assistant; a money-action
// question is answered with a polite refusal instead.
assistantRouter.post('/assistant/ask', requireAuth, async (req: AuthedRequest, res) => {
  const raw = typeof req.body?.question === 'string' ? req.body.question : '';
  const question = raw.trim().slice(0, MAX_QUESTION_CHARS);
  if (!question) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السؤال فارغ' });
    return;
  }
  // Current page the user is standing on (v2 system knowledge:
  // «الصفحة دي فيها إيه؟») — unknown values are ignored.
  const currentPage =
    typeof req.body?.currentPage === 'string' && findSystemPage(req.body.currentPage)
      ? req.body.currentPage
      : undefined;
  const incoming = validContext(req.body?.context);
  // The assistant answer being corrected (wave-3 item 21): the panel
  // sends the latest assistant message text so a correction («لا،
  // الرقم غلط») can be stored with the answer it refers to. Capped
  // and never trusted for anything but the record.
  const lastAnswer =
    typeof req.body?.lastAnswer === 'string' ? req.body.lastAnswer.trim().slice(0, 2000) : undefined;
  const result = await answerQuestion(getDb(), req.user!, question, incoming, currentPage, lastAnswer);
  askResponse(res, result, incoming);
});

// GET /api/assistant/my-pending — the caller's own pending approval
// requests only (requested_by = me). No names or amounts of others.
assistantRouter.get('/assistant/my-pending', requireAuth, async (req: AuthedRequest, res) => {
  res.json({ items: await getMyPending(getDb(), req.user!) });
});

// GET /api/assistant/late-today — hr.view only.
assistantRouter.get(
  '/assistant/late-today',
  requireAuth,
  requirePermission('hr.view'),
  async (req: AuthedRequest, res) => {
    res.json(await getLateToday(getDb(), req.user!.propertyId));
  }
);

// GET /api/assistant/anomaly-flags — reports.view OR approvals.view.
// Advisory only: flags are for human review, never an action.
assistantRouter.get(
  '/assistant/anomaly-flags',
  requireAuth,
  requirePermission('reports.view', 'approvals.view'),
  async (req: AuthedRequest, res) => {
    res.json({ flags: await getAnomalyFlags(getDb(), req.user!.propertyId) });
  }
);


function learningError(res: Response, e: unknown): void {
  if (e instanceof LearningError) {
    res.status(e.status).json({ error: 'LEARNING_ERROR', message: e.message });
    return;
  }
  throw e;
}

// GET /api/assistant/suggested-questions — role-scoped server-side:
// manager/admin every question; every other employee only what his
// permissions answer (no hint of anything outside his role).
assistantRouter.get('/assistant/suggested-questions', requireAuth, async (req: AuthedRequest, res) => {
  res.json(suggestedQuestionsFor(req.user!));
});

// POST /api/assistant/feedback — صح/غلط + optional correction +
// suggestion rating. A correction teaches only through governance
// (manager direct / employee PENDING proposal).
assistantRouter.post('/assistant/feedback', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const result = await recordFeedback(getDb(), req.user!, {
      intent: typeof req.body?.intent === 'string' ? req.body.intent : '',
      verdict: req.body?.verdict,
      rating: typeof req.body?.rating === 'number' ? req.body.rating : undefined,
      correctionText: typeof req.body?.correctionText === 'string' ? req.body.correctionText : '',
      question: typeof req.body?.question === 'string' ? req.body.question.slice(0, 500) : '',
      answer: typeof req.body?.answer === 'string' ? req.body.answer.slice(0, 2000) : ''
    });
    res.json(result);
  } catch (e) {
    learningError(res, e);
  }
});

// «ما تعلمه أسترو» — manager / system admin only (re-checked in the
// service). Non-managers never see the memory.
assistantRouter.get('/assistant/learning', requireAuth, async (req: AuthedRequest, res) => {
  try {
    res.json(await listLearning(getDb(), req.user!, {
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      category: typeof req.query.category === 'string' ? req.query.category : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined
    }));
  } catch (e) { learningError(res, e); }
});

assistantRouter.post('/assistant/learning', requireAuth, async (req: AuthedRequest, res) => {
  try {
    res.json(await teachFromPage(getDb(), req.user!, {
      kind: String(req.body?.kind || ''),
      subject: req.body?.subject,
      fromText: req.body?.fromText,
      toText: req.body?.toText
    }));
  } catch (e) { learningError(res, e); }
});

assistantRouter.post('/assistant/learning/clear', requireAuth, async (req: AuthedRequest, res) => {
  try {
    res.json(await clearLearning(getDb(), req.user!, String(req.body?.confirm || '')));
  } catch (e) { learningError(res, e); }
});

assistantRouter.get('/assistant/learning/patterns', requireAuth, async (req: AuthedRequest, res) => {
  try {
    res.json(await learningPatterns(getDb(), req.user!));
  } catch (e) { learningError(res, e); }
});

assistantRouter.get('/assistant/learning/audit', requireAuth, async (req: AuthedRequest, res) => {
  try {
    res.json({ items: await learningAuditTrail(getDb(), req.user!) });
  } catch (e) { learningError(res, e); }
});

assistantRouter.patch('/assistant/learning/:id', requireAuth, async (req: AuthedRequest, res) => {
  try {
    const action = String(req.body?.action || '');
    if (!['approve', 'reject', 'disable', 'enable', 'edit'].includes(action)) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'إجراء غير معروف' });
      return;
    }
    res.json(await mutateLearning(getDb(), req.user!, Number(req.params.id), action as never, {
      fromText: req.body?.fromText,
      toText: req.body?.toText,
      subject: req.body?.subject
    }));
  } catch (e) { learningError(res, e); }
});

assistantRouter.delete('/assistant/learning/:id', requireAuth, async (req: AuthedRequest, res) => {
  try {
    res.json(await mutateLearning(getDb(), req.user!, Number(req.params.id), 'delete'));
  } catch (e) { learningError(res, e); }
});
