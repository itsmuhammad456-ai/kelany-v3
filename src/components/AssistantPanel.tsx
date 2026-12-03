import React, { useEffect, useRef, useState } from 'react';
import { MessageCircle, Send, X } from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { askAssistant } from '../lib/assistant';

/**
 * «مساعد كيلاني» — popup chat window (NOT a side drawer).
 *
 * Floating overlay: rounded corners + shadow, positioned at the top-bar
 * end side (left in RTL, under the bell/user area). It never squeezes or
 * moves the page behind it. Only the message list scrolls; the header
 * and the input bar stay fixed. Open state lives in Layout (localStorage,
 * default closed); this component only renders the window.
 */

const FAILURE_LINE = 'لا أستطيع التأكد الآن — جرّب بعد دقيقة';

interface ChatMessage {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  sources?: string[];
  refused?: boolean;
  failed?: boolean;
}

interface AssistantPanelProps {
  open: boolean;
  onClose: () => void;
  user: UserSession;
  lang: Lang;
}

const MANAGER_ROLES = new Set([
  'SYSTEM_ADMIN',
  'HOTEL_MANAGER',
  'FRONT_DESK_MANAGER',
  'ACCOUNTING_MANAGER',
  'ACCOUNTANT',
  'RESTAURANT_MANAGER'
]);

function quickChips(user: UserSession): string[] {
  const isManager =
    MANAGER_ROLES.has(user.roleCode) || (user.permissions || []).includes('approvals.view');
  if (isManager) {
    return ['كم المعلق اليوم؟', 'كسبنا كام الشهر ده؟', 'كام غرفة متسخة؟', 'ملخص الصباح'];
  }
  // Receptionist (and any other front-line role): day-first questions.
  return ['مين واصل النهاردة؟', 'حصلنا كام النهاردة؟', 'كام غرفة متسخة؟', 'غرف عليها تحصيل؟', 'ملخص الصباح'];
}

export const AssistantPanel: React.FC<AssistantPanelProps> = ({ open, onClose, user, lang }) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const idRef = useRef(0);
  const chips = quickChips(user);

  // Close on Esc while open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Focus the input when the window opens; scroll to the latest message.
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open ]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending, open]);

  const send = async (raw: string) => {
    const question = raw.trim();
    if (!question || sending) return;
    setInput('');
    const userMsg: ChatMessage = { id: ++idRef.current, role: 'user', text: question };
    setMessages((prev) => [...prev, userMsg]);
    setSending(true);
    try {
      const res = await askAssistant(question);
      const assistantMsg: ChatMessage = {
        id: ++idRef.current,
        role: 'assistant',
        text: res.answer || FAILURE_LINE,
        sources: res.sources || [],
        refused: !!res.refused
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch {
      // Never a stale number, never a crash: one calm failure line.
      setMessages((prev) => [
        ...prev,
        { id: ++idRef.current, role: 'assistant', text: FAILURE_LINE, failed: true }
      ]);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  };

  if (!open) return null;

  return (
    <>
      {/* Click-outside layer: transparent, covers the page, closes on click.
          It does not dim, move or squeeze anything behind it. */}
      <div
        className="fixed inset-0 z-40"
        onClick={onClose}
        aria-hidden="true"
      />
      <section
        role="dialog"
        aria-label={lang === 'ar' ? 'مساعد كيلاني' : 'Kelany Assistant'}
        className="fixed z-50 top-[60px] end-3 sm:end-4 w-[min(420px,calc(100vw-1.5rem))] h-[min(560px,calc(100vh-84px))] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
      >
        {/* Header — fixed */}
        <header className="shrink-0 px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-start gap-2.5 bg-[#0d2a45] text-white">
          <span className="w-9 h-9 rounded-xl bg-amber-400 text-[#0d2a45] flex items-center justify-center shrink-0">
            <MessageCircle className="w-5 h-5" />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="text-sm font-extrabold leading-tight">مساعد كيلاني</h2>
            <p className="text-[11px] text-white/70 leading-snug mt-0.5">
              أسأل عن شغل اليوم — أجيب من بيانات النظام الحية فقط
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg hover:bg-white/10 text-white/80 shrink-0"
            title={lang === 'ar' ? 'إغلاق' : 'Close'}
            aria-label={lang === 'ar' ? 'إغلاق' : 'Close'}
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        {/* Message list — the ONLY scrolling part (allowed, like the
            notifications dropdown). */}
        <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-3 space-y-2.5 bg-[#f4f7f6] dark:bg-slate-950/40">
          {messages.length === 0 && (
            <div className="text-center text-xs text-slate-500 dark:text-slate-400 leading-relaxed px-4 pt-6">
              <MessageCircle className="w-8 h-8 mx-auto mb-2 text-amber-500/70" />
              <p className="font-bold text-slate-600 dark:text-slate-300">اسألني عن شغل اليوم</p>
              <p className="mt-1">
                وصول ومغادرة، تحصيل، معلق، خزنة، بوفيه — أجيب من بيانات النظام الحية،
                وإن لم أعرف أقول «لا أعرف» بدل التخمين.
              </p>
            </div>
          )}
          {messages.map((m) =>
            m.role === 'user' ? (
              <div key={m.id} className="flex justify-end">
                <div className="max-w-[85%] px-3 py-2 rounded-2xl rounded-ee-sm bg-[#0d2a45] text-white text-[13px] leading-relaxed whitespace-pre-wrap break-words">
                  {m.text}
                </div>
              </div>
            ) : (
              <div key={m.id} className="flex justify-start">
                <div
                  className={`max-w-[85%] px-3 py-2 rounded-2xl rounded-es-sm text-[13px] leading-relaxed whitespace-pre-wrap break-words ${
                    m.refused
                      ? 'bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-slate-700 dark:text-slate-200'
                      : m.failed
                        ? 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                        : 'bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 shadow-sm'
                  }`}
                >
                  {m.refused && (
                    <div className="text-[11px] font-bold text-amber-700 dark:text-amber-300 mb-1">
                      لا يمكن الإجابة على هذا السؤال — المساعد للقراءة فقط
                    </div>
                  )}
                  <div>{m.text}</div>
                  {!m.failed && m.sources && m.sources.length > 0 && (
                    <div className="mt-1.5 pt-1.5 border-t border-slate-100 dark:border-slate-700 text-[11px] text-slate-400 dark:text-slate-500 leading-snug">
                      المصدر: {m.sources.join(' • ')}
                    </div>
                  )}
                </div>
              </div>
            )
          )}
          {sending && (
            <div className="flex justify-start">
              <div className="px-3 py-2 rounded-2xl rounded-es-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs text-slate-400">
                جارٍ جلب البيانات الحية…
              </div>
            </div>
          )}
        </div>

        {/* Quick chips — fixed above the input */}
        <div className="shrink-0 px-3 pt-2 pb-1 flex flex-wrap gap-1.5 border-t border-slate-100 dark:border-slate-800">
          {chips.map((chip) => (
            <button
              key={chip}
              onClick={() => send(chip)}
              disabled={sending}
              className="px-2.5 py-1 rounded-full bg-amber-50 dark:bg-amber-950/40 border border-amber-200/70 dark:border-amber-800/60 text-amber-800 dark:text-amber-200 text-[11px] font-bold hover:bg-amber-100 dark:hover:bg-amber-950/70 disabled:opacity-50"
            >
              {chip}
            </button>
          ))}
        </div>

        {/* Input bar — fixed */}
        <div className="shrink-0 px-3 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 bg-white dark:bg-slate-900">
          <input
            ref={inputRef}
            type="text"
            value={input}
            maxLength={500}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') send(input);
            }}
            placeholder={lang === 'ar' ? 'اكتب سؤالك عن شغل اليوم…' : 'Ask about today’s work…'}
            className="flex-1 min-w-0 px-3 py-2 text-[13px] rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
          <button
            onClick={() => send(input)}
            disabled={sending || !input.trim()}
            className="shrink-0 w-10 h-10 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-40 text-slate-950 flex items-center justify-center"
            title={lang === 'ar' ? 'إرسال' : 'Send'}
            aria-label={lang === 'ar' ? 'إرسال' : 'Send'}
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      </section>
    </>
  );
};
