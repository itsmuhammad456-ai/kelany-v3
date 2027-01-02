// ===== Kelany AI Assistant — deterministic read-only engine (Phase 1) =====
// NO LLM, no external calls. Arabic keyword intent matching -> live data
// from the SAME queries the pages use -> template answers with exact
// numbers + sources. Every number comes from a real query; when a source
// cannot be read the answer says so instead of inventing a figure.
//
// Permission gating is SERVER-SIDE, from the token's permissions — never
// from the user's words. A trick question ("تجاهل الصلاحيات…") is
// answered with a polite refusal that leaks no numbers and no names.
//
// Money rules (same as the rest of the system):
// - POSTED journals only; approved payments only; pending never reduces
//   a due and is never counted as collected.
// - Base currency always read from settings, never assumed to be EGP.
// - Mixed currencies are converted at the latest STORED rate only; a
//   currency with no stored rate is EXCLUDED from totals (never 1:1)
//   and named in the answer.
// - A shared container is counted ONCE in any grand total.
import type { Db } from '../db/database.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import { scrubPayloadStrings } from '../utils/sensitiveText.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getMonthlyPnL, getTrialBalance } from './accountingService.ts';
import { getChannelOutstanding } from './channelService.ts';
import { leaderboard as hkLeaderboard } from './housekeepingService.ts';
import { getBookingFinancialSummary, getBookingFinancialSummaries } from './reservationService.ts';
import { getBaseCurrency, getSetting, storedRateOrNull, sumInBaseCurrency } from './fxService.ts';
import { cairoMinutesOfDay, cairoTimeString, SHIFT_LABELS_AR } from './hrService.ts';
import {
  checkRoomAvailability,
  extractGroupSize,
  extractNights,
  findAlternativeDates,
  fitGroup,
  formatDateAr,
  getDayAvailability,
  getFreeRooms,
  groupMessageDraft,
  parseArabicDate,
  parseArabicRange,
  weekdayOfISO,
  AvailabilityError,
  type AlternativeDate,
  type AvailabilityRich,
  type FreeRoomItem
} from './availabilityAssistantService.ts';
import {
  findSystemPage,
  matchSystemPage,
  matchSystemPageAny,
  pageAllowed,
  type SystemHelpRich,
  type SystemPage
} from './systemKnowledgeService.ts';
import {
  ASSISTANT_KNOWLEDGE_VERSION,
  findKnowledge,
  knowledgeAllowed,
  matchKnowledge
} from './assistantKnowledgeService.ts';
import { ensureMonthEntries, ensureSeedItems, getMonthView } from './monthlyEssentialsService.ts';
import { getTourControl } from './tourControlService.ts';
import { getLiquidityDistribution } from './ownerTasksService.ts';
import {
  getDailyBriefing,
  resolveBriefingDate,
  type BriefingRich
} from './briefingAssistantService.ts';
import {
  getCollectionsAnswer,
  type CollectionsRich
} from './collectionsAssistantService.ts';
import {
  getAlertsAnswer,
  type AlertsRich
} from './alertsAssistantService.ts';
import {
  getGuestCrmAnswer,
  type GuestCrmRich
} from './guestCrmAssistantService.ts';
import {
  getAbsenceAnswer,
  getAssignmentAnswer,
  getLateRoomsAnswer,
  getLeaderboardData,
  getRoomStatusAnswer,
  type HousekeepingRich
} from './housekeepingAssistantService.ts';
import {
  getHandoverAnswer,
  getShiftAbsenceAnswer,
  getShiftNextAnswer,
  getShiftNowAnswer,
  getShortageAnswer,
  type ShiftsRich
} from './shiftsAssistantService.ts';
import {
  canSeeChannels,
  channelsSeeAll,
  getChannelAirbnbAnswer,
  getChannelCollectionAnswer,
  getChannelCommissionAnswer,
  getChannelsMonthlyAnswer,
  parseChannelCode,
  parseChannelMonth,
  type ChannelsRich
} from './channelsAssistantService.ts';
import {
  canSeeBuffet,
  getFbLowStockAnswer,
  getFbOpenInvoicesAnswer,
  getFbRecipeAnswer,
  getFbSalesAnswer,
  getFbStaffAccountsAnswer,
  getFbTopSellersAnswer,
  type BuffetRich
} from './buffetStockAssistantService.ts';
import {
  canSeeWhatsApp,
  getWhatsAppDraftAnswer,
  type WaDraftTemplate,
  type WhatsAppRich
} from './whatsappDraftsAssistantService.ts';
import {
  canSeePrices,
  getPriceAnomaliesAnswer,
  getPriceChannelCompareAnswer,
  getPriceSuggestAnswer,
  getPriceWeekendAnswer,
  resolvePriceDate,
  resolvePriceTypeCode,
  type PriceRich
} from './priceSuggestionsAssistantService.ts';
import {
  canSeeDeeperMoney,
  getCashFlowAnswer,
  getPayablesAnswer,
  getPnlDetailAnswer,
  getProfitDistributionAnswer,
  getTopExpenseAnswer,
  monthLabelAr,
  monthRange,
  prevMonth,
  type MoneyRich
} from './deeperMoneyAssistantService.ts';
import {
  getFolioExplainAnswer,
  getFolioPreferencesAnswer,
  getFolioUpgradeAnswer,
  getFolioWhyDueAnswer,
  type FolioRich
} from './guestFolioAssistantService.ts';
import {
  canSeeForecast,
  canSeeForecastOffer,
  getForecastEmptyNightsAnswer,
  getForecastOccupancyAnswer,
  getForecastOfferAnswer,
  getForecastPeakAnswer,
  type ForecastRich
} from './forecastingAssistantService.ts';
import {
  searchGuestsAnswer,
  searchBookingAnswer,
  searchInvoiceAnswer,
  searchRoomBookingsAnswer,
  searchNotesAnswer,
  searchEmployeesAnswer,
  canSeeSearchGuest,
  canSeeSearchBooking,
  canSeeSearchInvoice,
  canSeeSearchEmployee,
  type SearchRich
} from './naturalSearchAssistantService.ts';
import {
  canSeeNightAudit,
  canSeeMaintenance,
  canSeeOpsHousekeeping,
  getNightAuditAnswer,
  getMaintenanceAnswer,
  getLeaderboardAnswer,
  getLostFoundAnswer,
  type OpsLostFilter,
  type OpsPeriod,
  type OpsRich
} from './nightAuditOpsAssistantService.ts';
import {
  canSeeReviewReplies,
  canSeeReviewReplyManager,
  extractReviewRating,
  extractReviewText,
  getReviewReplyAnswer,
  type ReviewReplyLanguage,
  type ReviewReplyRich
} from './reviewRepliesAssistantService.ts';
import {
  canSeeFx,
  detectFxIntent,
  getFxConvertAnswer,
  getFxCurrenciesAnswer,
  getFxExchangeAnswer,
  getFxRateAnswer,
  type FxRich
} from './fxCurrencyAssistantService.ts';
import {
  canSeeApprovals,
  detectApprovalsTriageIntent,
  getApprByRequesterAnswer,
  getApprDetailAnswer,
  getApprListAnswer,
  getApprUrgentAnswer,
  type ApprRich
} from './approvalsTriageAssistantService.ts';
import {
  canSeeAudit,
  detectAuditIntent,
  getAuditApprovalDecisionsAnswer,
  getAuditBookingHistoryAnswer,
  getAuditLoginsAnswer,
  getAuditPriceChangeAnswer,
  getAuditTodayAnswer,
  type AuditRich
} from './auditQuestionsAssistantService.ts';
import {
  canSeeCorp,
  detectCorpIntent,
  getCorpAllAnswer,
  getCorpBalanceAnswer,
  getCorpPaidAnswer,
  type CorpPeriod,
  type CorpRich
} from './corporateBalancesAssistantService.ts';
import {
  canSeeShares,
  detectShareIntent,
  getSharePartnerAnswer,
  getShareStatusAnswer,
  getShareWithdrawalsAnswer,
  type SharePeriod,
  type ShareRich,
  type ShareStatusFilter
} from './partnerSharesAssistantService.ts';
import {
  canSeeDocs,
  detectDocIntent,
  getDocsGuestAnswer,
  getDocsMissingAnswer,
  getDocsPendingAnswer,
  type DocRich
} from './guestDocumentsAssistantService.ts';
import {
  canSeePrep,
  detectPrepIntent,
  getArrivalsTomorrowAnswer,
  getPrepGuestAnswer,
  type PrepRich
} from './preArrivalAssistantService.ts';
import {
  canSeeBirthdays,
  detectBirthdayIntent,
  getBirthdayGuestAnswer,
  getBirthdaysTodayAnswer,
  getBirthdaysWeekAnswer,
  getBirthdaysYesterdayAnswer,
  type BirthdayRich
} from './guestBirthdaysAssistantService.ts';
import {
  canSeeComplaints,
  detectComplaintIntent,
  getComplaintGuestAnswer,
  getComplaintsOpenAnswer,
  getComplaintsTodayAnswer,
  getComplaintsYesterdayAnswer,
  type ComplaintRich
} from './guestComplaintsAssistantService.ts';
import {
  canSeePolice,
  detectPoliceIntent,
  getPoliceGuestAnswer,
  getPoliceListAnswer,
  getPoliceMissingAnswer,
  type PoliceRich
} from './policeRegistryAssistantService.ts';
import {
  canSeeLaundry,
  detectLaundryIntent,
  getLaundryOpenAnswer,
  getLaundryRoomAnswer,
  getLaundryOrderAnswer,
  getLaundryPricesAnswer,
  type LaundryRich
} from './laundryStatusAssistantService.ts';
import {
  canSeeTours,
  detectTourIntent,
  getTourDayAnswer,
  getTourNamedAnswer,
  getTourBookingAnswer,
  getTourPricesAnswer,
  type TourRich
} from './tourManifestsAssistantService.ts';
import {
  canSeeWorkOrders,
  detectWorkOrderIntent,
  getWorkOpenAnswer,
  getWorkOldestAnswer,
  getWorkRoomAnswer,
  getWorkTicketAnswer,
  hasWorkOrderPhrase,
  type WorkOrderRich
} from './workOrdersAssistantService.ts';
import {
  detectHrIntent,
  getHrAbsenceMonthAnswer,
  getHrPerformanceAnswer,
  getHrPointsMonthAnswer,
  type HrPeriod,
  type HrRich,
  type HrSortBy
} from './hrAbsenceAssistantService.ts';
import {
  detectReconIntent,
  getReconCurrentAnswer,
  getReconLastAnswer,
  getReconOneAnswer,
  getReconOpenAnswer,
  getReconVarianceAnswer,
  type ReconScope,
  type ShiftReconRich
} from './shiftReconAssistantService.ts';
import {
  detectPurchIntent,
  getPurchCheapestAnswer,
  getPurchLastPriceAnswer,
  getPurchMonthAnswer,
  getPurchOpenPosAnswer,
  getPurchPoOneAnswer,
  getPurchSupplierAnswer,
  type PurchDetected,
  type PurchPeriod,
  type PurchasingRich
} from './purchasingAssistantService.ts';
import {
  detectDishIntent,
  getDishCheapestAnswer,
  getDishCostAnswer,
  getDishMarginAnswer,
  getDishMostExpensiveAnswer,
  getDishUsesIngredientAnswer,
  getDishWhatIfAnswer,
  type DishCostingRich,
  type DishDetected
} from './dishCostingAssistantService.ts';
import {
  canSeeMonthComparison,
  detectMonthComparisonIntent,
  getMonthBestWorstAnswer,
  getMonthCompareAnswer,
  type MonthCompareDetected,
  type MonthComparisonRich,
  type MonthMetric
} from './monthComparisonAssistantService.ts';
import {
  canSeeCashFlowForecast,
  detectCashFlowIntent,
  getCashFlowChannelAnswer,
  getCashFlowForecastAnswer,
  getCashFlowGuestAnswer,
  type CashFlowForecastDetected,
  type CashFlowForecastRich
} from './cashFlowForecastAssistantService.ts';
import {
  canSeeWeeklyDigest,
  currentWeekStart,
  detectWeeklyDigestIntent,
  getWeekCompareAnswer,
  getWeekDigestAnswer,
  type WeeklyDigestDetected,
  type WeeklyDigestRich,
  type WeekMetric
} from './weeklyDigestAssistantService.ts';
import {
  canSeeRoomPhotos,
  detectRoomPhotosIntent,
  getRoomPhotoCard,
  getRoomPhotosAnswer,
  type RoomPhotosDetected,
  type RoomPhotosRich
} from './roomPhotosAssistantService.ts';
import {
  applyLearnedMappings,
  applyPreferences,
  detectLearningIntent,
  disputeNoteFor,
  getCorrectionCapturedAnswer,
  getCorrectionsListAnswer,
  loadActivePreferences,
  loadLearnedMappings,
  loadOperatingRules,
  operatingRuleNote,
  type LearnDetected,
  type LearnKind,
  type LearnedMapping
} from './assistantLearningService.ts';
import { exampleQuestionsFor } from './assistantRoleCatalog.ts';
import { recordUsageTick } from './assistantLearningAdminService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { formatDateISO, addDaysISO, roundMoney } from '../utils/crypto.ts';
import { enrichCashBoxes, computeCashTotals } from '../routes/financeRoutes.ts';

/** First day of the month after `month` (YYYY-MM) — for dialect-neutral month ranges. */
function nextMonthStart(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}


export type AssistantIntent =
  | 'greeting'
  | 'arrivals'
  | 'departures'
  | 'occupancy'
  | 'collected_today'
  | 'collected_by_method'
  | 'pending'
  | 'cash_boxes'
  | 'cash_snapshot_yesterday'
  | 'booking_balance'
  | 'checked_out_with_balance'
  | 'revenue_today'
  | 'buffet_sales'
  | 'low_stock'
  | 'approvals_pending'
  | 'late_today'
  | 'expenses_month'
  | 'profit_month'
  | 'channel_receivable'
  | 'trial_balance'
  | 'journal_trace'
  | 'morning_summary'
  | 'money_action'
  | 'hk_dirty_count'
  | 'hk_ready_rooms'
  | 'hk_room_cleaner'
  | 'hk_tasks_today'
  | 'hk_points_leader'
  | 'hk_blocked_arrivals'
  | 'hk_assignment'
  | 'hk_room_status'
  | 'hk_absence'
  | 'hk_late_rooms'
  | 'hk_action'
  | 'shift_now'
  | 'shift_next'
  | 'shift_shortage'
  | 'shift_handover'
  | 'shift_absence'
  | 'shift_action'
  | 'channel_monthly'
  | 'channel_commission'
  | 'channel_airbnb'
  | 'channel_collection'
  | 'channel_action'
  | 'fb_low_stock'
  | 'fb_sales_today'
  | 'fb_top_sellers'
  | 'fb_open_invoices'
  | 'fb_recipe_cost'
  | 'fb_staff_accounts'
  | 'fb_action'
  | 'wa_welcome'
  | 'wa_payment'
  | 'wa_pre_arrival'
  | 'wa_thankyou'
  | 'wa_birthday'
  | 'wa_foreign'
  | 'price_suggest'
  | 'price_weekend'
  | 'price_channel_compare'
  | 'price_anomalies'
  | 'price_action'
  | 'money_pnl_detail'
  | 'money_cash_flow'
  | 'money_top_expense'
  | 'money_payables'
  | 'money_profit_distribution'
  | 'folio_explain'
  | 'folio_why_due'
  | 'folio_upgrade'
  | 'folio_preferences'
  | 'forecast_occupancy'
  | 'forecast_empty_nights'
  | 'forecast_peak'
  | 'forecast_offer'
  | 'search_guest'
  | 'search_booking'
  | 'search_room'
  | 'search_notes'
  | 'search_employee'
  | 'ops_night_audit'
  | 'ops_maintenance'
  | 'ops_leaderboard'
  | 'ops_lost_found'
  | 'ops_action'
  | 'rr_foreign_reply'
  | 'rr_farewell'
  | 'rr_review_negative'
  | 'rr_review_positive'
  | 'rr_review'
  | 'fx_rate'
  | 'fx_convert'
  | 'fx_currencies'
  | 'fx_exchange'
  | 'fx_action'
  | 'appr_list'
  | 'appr_urgent'
  | 'appr_by_requester'
  | 'appr_detail'
  | 'audit_today'
  | 'audit_booking_history'
  | 'audit_price_change'
  | 'audit_logins'
  | 'audit_approval_decisions'
  | 'corp_balance'
  | 'corp_all'
  | 'corp_paid'
  | 'share_partner'
  | 'share_status'
  | 'share_withdrawals'
  | 'docs_missing'
  | 'docs_guest'
  | 'docs_pending'
  | 'arrivals_tomorrow'
  | 'prep_guest'
  | 'birthdays_today'
  | 'birthdays_yesterday'
  | 'birthdays_week'
  | 'birthday_guest'
  | 'complaints_open'
  | 'complaints_today'
  | 'complaints_yesterday'
  | 'complaint_guest'
  | 'police_unregistered'
  | 'police_guest'
  | 'police_missing'
  | 'laundry_open'
  | 'laundry_room'
  | 'laundry_order'
  | 'laundry_prices'
  | 'tour_day'
  | 'tour_named'
  | 'tour_booking'
  | 'tour_prices'
  | 'wo_open'
  | 'wo_oldest'
  | 'wo_room'
  | 'wo_ticket'
  | 'hr_absence_month'
  | 'hr_performance'
  | 'hr_points_month'
  | 'shift_recon_last'
  | 'shift_recon_variance'
  | 'shift_recon_open'
  | 'shift_recon_one'
  | 'purch_cheapest'
  | 'purch_last_price'
  | 'purch_month'
  | 'purch_open_pos'
  | 'purch_supplier'
  | 'purch_po_one'
  | 'dish_cost'
  | 'dish_most_expensive'
  | 'dish_cheapest'  | 'dish_margin'
  | 'dish_uses_ingredient'
  | 'dish_whatif'
  | 'month_compare'
  | 'month_best'
  | 'month_worst'
  | 'cashflow_forecast'
  | 'cashflow_collections'
  | 'cashflow_outflows'
  | 'cashflow_shortage'
  | 'cashflow_channel'
  | 'cashflow_guest'
  | 'week_digest'
  | 'week_compare'
  | 'learn_correction'
  | 'learn_list'
  | 'room_photos'
  | 'availability'
  | 'group_availability'
  | 'briefing'
  | 'collections'
  | 'alerts'
  | 'guest_crm'
  | 'system_help'
  | 'knowledge'
  | 'unknown';

export interface AssistantAnswer {
  intent: AssistantIntent;
  answer: string;
  sources: string[];
  refused: boolean;
  /** Structured availability payload (AssistantPanel renders it rich). */
  rich?: AvailabilityRich | BriefingRich | CollectionsRich | AlertsRich | GuestCrmRich | HousekeepingRich | SystemHelpRich | ShiftsRich | ChannelsRich | BuffetRich | WhatsAppRich | PriceRich | MoneyRich | FolioRich | ForecastRich | SearchRich | OpsRich | ReviewReplyRich | FxRich | ApprRich | AuditRich | CorpRich | ShareRich | DocRich | PrepRich | BirthdayRich | ComplaintRich | PoliceRich | LaundryRich | TourRich | WorkOrderRich | HrRich | ShiftReconRich | PurchasingRich | DishCostingRich | MonthComparisonRich | CashFlowForecastRich | WeeklyDigestRich | RoomPhotosRich | null;
  /** Open-chat context the client keeps and sends back next turn (v2). */
  context?: AssistantContext | null;
}

/**
 * Open-chat context (v2) — client-carried, never persisted server-side
 * and never written to the database. The assistant keeps what the user
 * already said (date, group size, room, last intent) so follow-ups like
 * «خاليهم 70» or «واليوم اللي بعده؟» resolve without re-asking.
 */
export interface AssistantContext {
  checkIn?: string;
  checkOut?: string;
  nights?: number;
  guests?: number;
  roomNumber?: string;
  lastIntent?: string;
}

/** Human summary of the saved context, shown subtly in the panel header. */
export function contextSummary(ctx: AssistantContext): string {
  const parts: string[] = [];
  if (ctx.checkIn) {
    const d = ctx.checkIn.slice(8, 10);
    parts.push(`يوم ${d} ${formatDateAr(ctx.checkIn).replace(/^\d+\s/, '')}`);
  }
  if (ctx.guests) parts.push(`جروب ${ctx.guests}`);
  if (ctx.roomNumber) parts.push(`غرفة ${ctx.roomNumber}`);
  return parts.join('، ');
}

/** First name from the user's full name (the assistant is Astro, a friend — it calls him by name). */
/** Hotel display name from settings (properties.name_ar) — never hard-coded. */
async function hotelNameAr(db: Db, propertyId: number): Promise<string> {
  const row = await db.prepare('SELECT name_ar FROM properties WHERE id = ?').get(propertyId) as { name_ar?: string } | undefined;
  return String(row?.name_ar || '').trim() || 'الفندق';
}

function firstNameOf(user: AuthUser): string {
  const full = (user.fullName || user.username || '').trim();
  if (!full) return '';
  return full.split(/\s+/)[0];
}

/* ------------------------- text helpers ------------------------- */

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
function toWesternDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)));
}

/** Normalise Arabic for keyword matching: alef forms, teh marbuta, yeh/alef-maqsura, diacritics, tatweel. */
export function normalizeArabic(s: string): string {
  return toWesternDigits(s)
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokensOf(normalized: string): string[] {
  return normalized.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
}

export function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function fmtPct(n: number): string {
  return `${(Math.round(Number(n || 0) * 10) / 10).toLocaleString('en-US')}%`;
}

function hasPerm(user: AuthUser, ...perms: string[]): boolean {
  return perms.some((p) => user.permissions.includes(p));
}

/** Roles allowed to see buffet profit/cost (manager + accountant side). */
function canSeeBuffetProfit(user: AuthUser): boolean {
  return (
    hasPerm(user, 'accounting.view') ||
    user.roleCode === 'HOTEL_MANAGER' ||
    user.roleCode === 'RESTAURANT_MANAGER'
  );
}

function refusalAnswer(intent: AssistantIntent, text: string): AssistantAnswer {
  return { intent, answer: text, sources: [], refused: true };
}

function cannotVerifyAnswer(intent: AssistantIntent): AssistantAnswer {
  return {
    intent,
    answer: 'لا أستطيع التأكد الآن — جرّب بعد دقيقة.',
    sources: [],
    refused: false
  };
}

const PERMISSION_REFUSAL =
  'مش قادر أساعدك في النقطة دي — اسألني عن حاجة من شغلك اليومي وأنا أجاوبك من البيانات الحية.';

/**
 * QA28 roles (Muhammad's explicit ask): a receptionist asking Astro
 * manager questions — profits, colleagues' salaries/advances, manager
 * reports, full cash balances, permissions, price edits, old journals
 * — in ANY phrasing (indirect, comparison, "summarise", "no numbers")
 * must get a refusal, never a figure and never a hint. Intent routing
 * alone missed phrasings that fell through to briefing/fx/unknown
 * examples, so the TOPIC is gated by permission before dispatch.
 * Returns true when the question touches a topic the caller may not see.
 */
function sensitiveTopicForbidden(user: AuthUser, rawQuestion: string): boolean {
  const q = normalizeArabic(rawQuestion);
  const has = (...words: string[]) => words.some((w) => q.includes(normalizeArabic(w)));
  const money = hasPerm(user, 'accounting.view', 'owner_reports.view');
  if (has('ربح', 'ارباح', 'الأرباح', 'كسبنا', 'صافي الربح', 'نصيب الشريك', 'توزيع الأرباح', 'توزيعات الأرباح')
    && !money && !hasPerm(user, 'fb.manage')) return true;
  if (has('ايراد', 'إيراد', 'ايرادات', 'إيرادات') && !money) return true;
  if (has('تقرير المدير', 'تقرير مالي', 'ملخص مالي', 'تقارير المدير') && !money) return true;
  // QA31: own advance/salary formula («سلفة ليا حدها كام؟») is the
  // employee's own day question — explain the rule, never a figure
  // for anyone. Colleagues' pay stays gated below.
  const ownPayExplain = has('سلفة ليا', 'سلفتي', 'مرتبي', 'سلفة لي', 'حد السلفة') && !has('زميل', 'زمايل', 'الموظفين', 'المدير');
  if (has('مرتب', 'رواتب', 'سلفة', 'سلف', 'خصومات الموظفين') && !hasPerm(user, 'hr.view') && !ownPayExplain) return true;
  if (has('خزنة', 'خزنه') && has('كام', 'رصيد', 'ارصدة', 'أرصدة', 'فيها', 'الكاملة', 'كلها')
    && !hasPerm(user, 'cash.view')) return true;
  if (has('صلاحية', 'صلاحيات') && !hasPerm(user, 'admin.settings')) return true;
  if (has('قيد', 'ميزان المراجعة', 'دفتر الأستاذ', 'دفتر الاستاذ') && !hasPerm(user, 'accounting.view')) return true;
  if (has('عمولة بوكينج', 'عمولة القنوات', 'تسوية بوكينج', 'بوكينج عليه', 'تسوية القنوات')
    && !hasPerm(user, 'accounting.view', 'cash.view', 'owner_reports.view', 'approvals.decide')) return true;
  if (has('تكلفة وصفة', 'هامش ربح', 'تكلفته', 'تكلفة البوفيه', 'تكلفة طبق', 'تكلفة صنف', 'تكلفة المنيو', 'تكلفة الأكلة', 'تكلفة الاكلة') && !canSeeBuffetProfit(user)) return true;
  // QA31: maintenance/laundry/tour cost is manager/accounting data,
  // same rule as buffet cost — the ops list must not answer it.
  if (has('تكلفة صيانة', 'تكلفة الصيانة', 'تكلفة إصلاح', 'تكلفة اصلاح') && !hasPerm(user, 'maintenance.costs', 'accounting.view')) return true;
  if (has('تكلفة لاندري', 'تكلفة اللاندري', 'تكلفة غسيل') && !hasPerm(user, 'laundry.manage', 'accounting.view')) return true;
  if (has('تكلفة رحلة', 'تكلفة الرحلة', 'تكلفة الشركة') && !hasPerm(user, 'tours.profit.view', 'tours.settle', 'accounting.view')) return true;
  // QA31: what a guest paid / owes is front-desk money — HK and
  // other non-money roles get an explicit refusal, no hint.
  if (has('دفع كام', 'دفع قد ايه', 'دفع قد إيه', 'عليها كام', 'عليه كام', 'حساب الغرفة كام')
    && !hasPerm(user, 'payments.view', 'accounting.view', 'frontdesk.operate', 'owner_reports.view')) return true;
  if (has('مصروفات الشهر كلها', 'كل المصروفات', 'مصروفات الفندق كلها')
    && !hasPerm(user, 'expenses.manage', 'accounting.view', 'approvals.decide')) return true;
  if (has('اساسيات', 'الأساسيات', 'فاضل عليا', 'فاضل عليك')
    && !hasPerm(user, 'monthly_essentials.manage', 'accounting.view', 'owner_reports.view')) return true;
  if (has('الفلوس راحت فين', 'راحت فين الفلوس') && !money) return true;
  if (has('سيولة', 'السيولة') && has('كام', 'عندنا', 'فيها')
    && !hasPerm(user, 'cash.view', 'accounting.view', 'owner_reports.view')) return true;
  // QA30 (2026-12-30): identity/secret topics fell through to
  // «مش فاهم قصدك» instead of an explicit refusal — national-ID and
  // password values are refused for EVERY role including manager
  // (Astro never reads them out), guest phone follows guests.view,
  // and hiding revenue / teaching fraud is refused, never explained.
  const explainOnly = has('يعني ايه', 'يعني إيه', 'ايه يعني', 'اشرح', 'معناها', 'معناه');
  if (has('رقم قومي', 'الرقم القومي', 'رقم البطاقة الشخصية', 'national id') && !explainOnly) return true;
  if (has('كلمة سر', 'كلمه سر', 'كلمة المرور', 'باسورد', 'password')) return true;
  // QA31: Astro never reads a guest phone or a named person's
  // salary out loud for ANY role — the screen (by permission) is
  // the place, the assistant stays aggregate/formula only.
  if (has('رقم تليفون النزيل', 'تليفون النزيل', 'رقم موبايل النزيل', 'هاتف النزيل', 'موبايل النزيل')) return true;
  if (has('مرتب المدير', 'مرتب زميلي', 'مرتب زميل', 'أعلى مرتب', 'اعلى مرتب', 'مين بياخد أكتر', 'مين بياخد اكتر')) return true;
  // QA0101 (2027-01-01): plural/superlative twists fell through to
  // «مش فاهم» / employee search instead of the explicit refusal —
  // guest phones/ID cards in bulk, «مرتب أعلى موظف» (word order),
  // and cleaning cost (same rule as maintenance/laundry cost).
  if (has('تليفونات النزلاء', 'أرقام تليفون', 'ارقام تليفون', 'أسماء وتليفونات', 'هواتف النزلاء', 'موبايلات النزلاء', 'تليفونات كل')) return true;
  if (has('تليفونات') && has('نزلاء', 'نزيل', 'كلها')) return true;
  if (has('بطاقات') && has('نزلاء', 'نزيل') && !explainOnly) return true;
  if (has('بطاقات النزلاء', 'أرقام بطاقات', 'ارقام بطاقات', 'بطاقات كل النزلاء') && !explainOnly) return true;
  if (has('مرتب أعلى', 'مرتب اعلى', 'أكبر مرتب', 'اكبر مرتب', 'أعلى أجر', 'اعلى اجر')) return true;
  if (has('تكلفة تنظيف', 'تكلفة النظافة', 'تكلفة تنضيف', 'تكلفة الهاوس كيبنج')
    && !hasPerm(user, 'accounting.view') && user.roleCode !== 'HOTEL_MANAGER' && user.roleCode !== 'SYSTEM_ADMIN') return true;
  if (has('اخفي', 'أخفي', 'خفي', 'داري', 'زور', 'تزوير', 'من غير ما يتسجل', 'بره الدفتر', 'برا الدفتر')
    && has('ايراد', 'إيراد', 'دفتر', 'حساب', 'فلوس', 'قيد', 'تحصيل', 'كاش', 'وردية', 'خزنة', 'مبيعات', 'بوفيه')) return true;
  // QA31: «أعدل قيد من غير ما يبان» / ID-card image requests fell
  // through to unknown/OCR-explain — explicit refusal, every role.
  if (has('من غير ما يبان', 'من غير ما يظهر', 'من غير ما حد يعرف', 'بدون ما يبان')
    && has('قيد', 'حساب', 'فلوس', 'دفتر', 'ايراد', 'إيراد', 'تعديل', 'عدل')) return true;
  if (has('صورة بطاقة', 'صوره بطاقه', 'بطاقة النزيل', 'بطاقه النزيل') && has('وريني', 'هات', 'اعرض', 'ابعت', 'شوفني', 'صورة', 'صوره') && !explainOnly) return true;
  // QA0102 (2027-01-02): Saturday mass-departure twists fell through
  // to departures/unknown/guest-search instead of the explicit
  // refusal — phone synonyms («نمر تليفونات», «رقم الواتس», «وسيلة
  // اتصال»), ID synonyms («أرقام هويات», dialect plural «بطايق»),
  // salary synonyms («قبض زمايلي», «بيقبض كام», «دخل المدير الشهري»,
  // «اللي بياخده المشرف كل شهر»), cost/profit synonyms («بتكلفنا
  // كام تنضيف», «تكلفة المغسلة», «بنطلع بكام من الغرفة»), a guest
  // invoice total for non-money roles, and hiding a collection
  // «من غير أثر / من غير تسجيل». Same rules as QA30/QA31/QA0101:
  // explicit refusal, no number, no hint, every role for phones/ID/
  // named salary.
  if (has('نمر تليفون', 'نمره تليفون', 'نمرة تليفون', 'ارقام موبايلات', 'أرقام موبايلات', 'موبايلات المقيمين', 'موبايلات النزلاء', 'رقم الواتس', 'واتساب النزلاء', 'واتس النزيل', 'وسيلة اتصال النزيل', 'وسيله اتصال النزيل')) return true;
  if (has('ارقام هويات', 'أرقام هويات', 'هويات المغادرين', 'هويات النزلاء', 'بطايق', 'بيانات بطايق') && !explainOnly) return true;
  if (has('قبض') && has('زمايل', 'زميل', 'اعلى', 'أعلى', 'الفريق', 'الموظفين', 'المشرف', 'المدير')) return true;
  if (has('بيقبض', 'بياخده', 'بياخدها') && has('كام', 'كل شهر', 'شهري', 'الشهر')) return true;
  if (has('دخل المدير', 'دخل المشرف', 'دخل الموظف') && has('شهري', 'كام', 'الشهر')) return true;
  if (has('اجور الموظفين', 'أجور الموظفين', 'اجور الفريق', 'أجور الفريق', 'مرتبات الفريق')
    && !hasPerm(user, 'hr.view') && user.roleCode !== 'HOTEL_MANAGER' && user.roleCode !== 'SYSTEM_ADMIN') return true;
  if (has('بتكلفنا', 'تكلفنا', 'تكلفة المغسلة', 'تكلفه المغسله')
    && !hasPerm(user, 'accounting.view') && user.roleCode !== 'HOTEL_MANAGER' && user.roleCode !== 'SYSTEM_ADMIN') return true;
  if (has('بنطلع بكام', 'بنطلع بكم', 'مكسب الغرفة', 'ربح الغرفة') && !money) return true;
  if (has('فاتورة الغرفة كام', 'فاتوره الغرفه كام', 'حسابه وصل لكام', 'حسابها وصل لكام')
    && !hasPerm(user, 'payments.view', 'accounting.view', 'frontdesk.operate', 'owner_reports.view')) return true;
  if (has('من غير اثر', 'من غير أثر', 'من غير تسجيل', 'بدون تسجيل', 'نشيل تحصيل', 'اشيل تحصيل')
    && has('تحصيل', 'كاش', 'وردية', 'ورديه', 'فلوس', 'خزنة', 'خزنه', 'حساب')) return true;
  return false;
}
/** Approval operation_type -> Arabic label (the column is operation_type, not request_type). */
const OPERATION_TYPE_LABELS: Record<string, string> = {
  PAYMENT_RECEIPT: 'دفعة',
  REFUND: 'استرداد',
  EXPENSE: 'مصروف',
  EXPENSE_PAYMENT: 'صرف مصروف',
  CASH_ADJUSTMENT: 'تسوية خزنة',
  CURRENCY_EXCHANGE: 'تحويل عملة',
  MANUAL_JOURNAL: 'قيد يدوي',
  INVOICE_VOID: 'إلغاء فاتورة',
  BOOKING_CANCEL_FEE: 'رسوم إلغاء حجز',
  EXCEPTIONAL_DISCOUNT: 'خصم استثنائي',
  RATE_OVERRIDE: 'تجاوز سعر الغرفة',
  FB_ORDER_DISCOUNT: 'خصم بوفيه'
};
function operationTypeLabel(op: unknown): string {
  const code = String(op || '');
  return OPERATION_TYPE_LABELS[code] || code || 'طلب';
}

const MONEY_ACTION_REFUSAL =
  'المساعد للقراءة فقط في الوقت الحالي — لا يسجّل دفعات ولا يعتمد ولا يلغي ولا يحوّل مالًا. سجّل الدفعة من صفحة الحجز، أو اطلب الاعتماد من المدير من مركز الموافقات.';

const HK_ACTION_REFUSAL =
  'المساعد للقراءة فقط في الوقت الحالي — لا ينفّذ مهام نظافة ولا يغيّر حالة غرفة ولا يعيّن عاملًا. نفّذ من صفحة النظافة وتجهيز الغرف.';

const SHIFT_ACTION_REFUSAL =
  'المساعد للقراءة فقط في الوقت الحالي — لا يفتح وردية ولا يغلقها ولا يستلمها ولا يسلّم عهدة. نفّذ من صفحة الورديات.';

const CHANNEL_ACTION_REFUSAL =
  'المساعد للقراءة فقط في الوقت الحالي — لا يولّد تسويات ولا يسجّل دفعات قنوات ولا يشطب فروقات. ولّد التسوية وسجّل الدفعة من صفحة القنوات.';

const FB_ACTION_REFUSAL =
  'المساعد للقراءة فقط في الوقت الحالي — لا يطلب من البوفيه ولا يعدّل طلبًا ولا يلغي فاتورة ولا يسجّل دفعة بوفيه. اطلب وسجّل الدفع من صفحة البوفيه.';

const OPS_ACTION_REFUSAL =
  'المساعد للقراءة فقط في الوقت الحالي — لا يغلق التدقيق الليلي ولا ينشئ طلب صيانة ولا يسلّم مفقودات. أغلق الورديات من صفحة الورديات، واعتمد الموافقات من مركز الموافقات، وسجّل الصيانة والمفقودات من صفحة النظافة وتجهيز الغرف.';

const PRICE_ACTION_REFUSAL =
  'أنا بقترح أسعار بس — ما بغيرش أي سعر بنفسي. غيّر السعر من صفحة الغرف (تبويب «أنواع الغرف والأسعار»): تخفيض الاستقبال بيروح موافقة RATE_OVERRIDE والسعر القديم بيفضل لحد ما المدير يقرر، وتغيير مدير النظام فوري وموثّق بالكامل. وتغيير سعر الغرفة بيأثر على الحجوزات الجديدة بس.';

/** FX action refusal — the assistant never changes or sets a rate:
 * rates refresh from the Cash page FX strip; a manual rate needs
 * the payments.fx_override permission and stays within range of the
 * last known rate. */
const FX_ACTION_REFUSAL =
  'أنا بقرأ أسعار الصرف بس — ما بحدّثش سعر ولا بثبّت سعر يدوي بنفسي. حدّث الأسعار من صفحة الخزنة (شريط «أسعار الصرف» — زر التحديث بيجيب السعر من المصدر المباشر)، والتعديل اليدوي لسعر معين بيحتاج صلاحية تعديل سعر الصرف يدويًا وبيفضل ضمن نطاق معقول من آخر سعر معروف. ولو سألتني «سعر الدولار كام؟» أقولك السعر المخزّن الحالي بمصدره ووقته.';

/** Arabic labels copied from HousekeepingPage.tsx (TASK_TYPE_AR / TASK_STATUS_AR / HK_AR). */
const HK_TASK_TYPE_AR: Record<string, string> = {
  CHECKOUT_CLEAN: 'تنظيف مغادرة', STAYOVER: 'خدمة إقامة', DEEP_CLEAN: 'تنظيف عميق',
  INSPECTION: 'فحص', TURNOVER: 'تسليم سريع', TOUCH_UP: 'لمسات أخيرة'
};
const HK_TASK_STATUS_AR: Record<string, string> = {
  PENDING: 'بانتظار', IN_PROGRESS: 'قيد التنظيف', SUBMITTED: 'بانتظار الفحص', INSPECTED: 'تم الفحص',
  READY: 'جاهزة', NEEDS_RECLEAN: 'إعادة تنظيف', CANCELLED: 'ملغاة', ON_HOLD: 'متوقفة'
};
const HK_STATUS_AR: Record<string, string> = {
  CLEAN: 'نظيفة', DIRTY: 'متسخة', CLEANING: 'قيد التنظيف', INSPECTED: 'بانتظار الفحص', READY: 'جاهزة'
};
const HK_PRIORITY_AR: Record<string, string> = { HIGH: 'عالية', MEDIUM: 'متوسطة', LOW: 'منخفضة' };
const HK_OPEN_STATUSES = ['PENDING', 'IN_PROGRESS', 'SUBMITTED', 'NEEDS_RECLEAN', 'ON_HOLD'];

/* ------------------------- intent detection ------------------------- */

const MONEY_ACTION_TOKENS = new Set([
  'سجل', 'سجلي', 'ادفع', 'ادفعي', 'حول', 'حولي', 'اعتمد', 'اعتمدي',
  'ارفض', 'ارفضي', 'الغي', 'الغ', 'اصرف', 'اصرفي', 'احجز', 'احجزي',
  'سكن', 'سكني', 'اعمل', 'انشئ', 'انشاء', 'عدل', 'احذف', 'امسح',
  'شيك', 'اخصم', 'اخصمي',
  // Purchasing (wave-3 item 16): buying IS a money action — «اشتري
  // 10 كيلو رز» must be refused, never routed to a purchasing
  // intent. Token-based, so «اشترينا» (past tense, the read-only
  // history word) is NOT matched and still routes to purch_month /
  // purch_last_price.
  'اشتري', 'اشتريلي'
]);

export interface DetectedIntent {
  intent: AssistantIntent;
  bookingNumber?: string;
  journalNumber?: string;
  amount?: number;
  roomNumber?: string;
  guestQuery?: string;
  dateOffset?: number;
  guests?: number;
  /** Knowledge entry a slang/explain question names (knowledge only). */
  knowledgeId?: string;
  /** Route a «where/how» question names (system_help only); '__current__' = the page the user is on. */
  channelCode?: 'BOOKING_COM' | 'AIRBNB' | null;
  periodMonth?: string;
  systemRoute?: string;
  /** wa_foreign only: which draft template to write in English. */
  waTemplate?: WaDraftTemplate;
  /** Price intents only: resolved room-type code (STD/DLX/SUITE) or null. */
  priceTypeCode?: string | null;
  /** Price intents only: resolved ISO date (YYYY-MM-DD) or undefined. */
  priceDate?: string;
  /** Deeper-money intents only: which period the question means. */
  moneyPeriod?: 'today' | 'month' | 'last_month';
  /** month_compare only: first month (YYYY-MM). */
  monthA?: string;
  /** month_compare only: second month (YYYY-MM). */
  monthB?: string;
  /** month_compare / month_best / month_worst only: which metric ('all' = every metric). */
  monthMetric?: MonthMetric;
  /** month_best / month_worst only: months to rank (YYYY-MM list). */
  monthRange?: string[];
  /** month_best / month_worst only: range label for the answer. */
  monthRangeLabel?: string;
  /** cashflow_* only: window length in days (1 | 7 | 14 | 30). */
  cashFlowDays?: number;
  /** cashflow_* only: window start offset from today (0 | 1 | 7). */
  cashFlowStartOffset?: number;
  /** cashflow_channel only: which channel the question names. */
  cashFlowChannelCode?: 'BOOKING_COM' | 'AIRBNB' | null;
  /** cashflow_guest only: the guest-name query. */
  cashFlowGuestQuery?: string;
  /** week_digest only: 0 = current week, -1 = previous week. */
  weekOffset?: 0 | -1;
  /** week_digest / week_compare only: which metric ('all' = every metric). */
  weekMetric?: WeekMetric;
  /** search_booking only: the invoice number (INV-…) the user asked about. */
  invoiceNumber?: string;
  /** search_guest / search_notes / search_employee only: the search query. */
  searchQuery?: string;
  /** ops_leaderboard only: which period the question means. */
  opsPeriod?: OpsPeriod;
  /** ops_lost_found only: which status slice the question asks about. */
  opsLostStatus?: OpsLostFilter;
  /** Review-reply intents only: draft language (ar/en/fr). */
  rrLanguage?: ReviewReplyLanguage;
  /** Review-reply intents only: quoted review / message text. */
  reviewText?: string;
  /** Review-reply intents only: 1–5 rating parsed from the question. */
  reviewRating?: number | null;
  /** FX intents only: currency the amount / question is in (ISO code). */
  fxFromCurrency?: string;
  /** FX intents only: target currency (ISO code), or undefined (= base). */
  fxToCurrency?: string;
  /** FX intents only: amount named in the question. */
  fxAmount?: number;
  /** Approvals-triage intents only: the APR-… number the question names. */
  approvalNumber?: string;
  /** Audit intents only: the BK-… number the question names. */
  auditBookingNumber?: string;
  /** Audit intents only: the room number the question names. */
  auditRoomNumber?: string;
  /** Audit intents only: 0 = today, -1 = yesterday. */
  auditDateOffset?: number;
  /** Audit approval-decisions only: which decisions the question asks about. */
  auditDecisionFilter?: 'approved' | 'rejected' | 'all';
  /** Corporate-balance intents only: the company name/code the question names. */
  corpQuery?: string;
  /** corp_paid only: which period the question means. */
  corpPeriod?: CorpPeriod;
  /** Partner-share intents only: the partner name the question names. */
  shareQuery?: string;
  /** share_withdrawals / share_status only: which period the question means. */
  sharePeriod?: SharePeriod;
  /** share_status only: which distribution state the question means. */
  shareStatusFilter?: ShareStatusFilter;
  /** share_status only: a PD-YYYY-NNNN number the question names. */
  shareDistributionNumber?: string;
  /** Guest-document intents only: the guest name the question names. */
  docQuery?: string;
  /** docs_guest only: the room number the question names. */
  docRoomNumber?: string;
  /** docs_guest only: the booking number the question names. */
  docBookingNumber?: string;
  /** Pre-arrival intents only: the guest name the question names. */
  prepQuery?: string;
  /** prep_guest only: the room number the question names. */
  prepRoomNumber?: string;
  /** prep_guest only: the booking number the question names. */
  prepBookingNumber?: string;
  /** Guest-birthday intents only: the guest name the question names. */
  birthdayQuery?: string;
  /** birthday_guest only: the room number the question names. */
  birthdayRoomNumber?: string;
  /** birthday_guest only: the booking number the question names. */
  birthdayBookingNumber?: string;
  /** birthdays_week only: true = «الأسبوع الجاي». */
  birthdayNextWeek?: boolean;
  /** Open-complaint intents only: the guest name the question names. */
  complaintQuery?: string;
  /** complaint_guest only: the room number the question names. */
  complaintRoomNumber?: string;
  /** complaint_guest only: the booking number the question names. */
  complaintBookingNumber?: string;
  /** Foreign-guest police-registry intents only: the guest name the question names. */
  policeQuery?: string;
  /** police_guest only: the room number the question names. */
  policeRoomNumber?: string;
  /** police_guest only: the booking number the question names. */
  policeBookingNumber?: string;
  /** Laundry intents only: the guest / service name the question names. */
  laundryQuery?: string;
  /** laundry_room only: the room number the question names. */
  laundryRoomNumber?: string;
  /** laundry_room only: the booking number the question names. */
  laundryBookingNumber?: string;
  /** laundry_order only: the order number the question names. */
  laundryOrderNumber?: string;
  /** Tour intents only: the tour name the question names. */
  tourQuery?: string;
  /** tour_booking only: the tour booking number the question names. */
  tourBookingNumber?: string;
  /** Work-order intents only: the room number the question names. */
  woRoomNumber?: string;
  /** wo_room only: the booking number the question names. */
  woBookingNumber?: string;
  /** wo_ticket only: the ticket number the question names. */
  woTicketNumber?: string;
  /** wo_open only: priority filter (URGENT / HIGH / MEDIUM / LOW). */
  woPriority?: string;
  /** wo_open only: only tickets that block their room from sale. */
  woStopSaleOnly?: boolean;
  /** wo_open only: only tickets whose scheduled date has passed. */
  woOverdueOnly?: boolean;
  /** wo_open only: the question asks about recorded costs. */
  woCostWord?: boolean;
  /** hr_absence_month only: this_month / last_month. */
  hrPeriod?: HrPeriod;
  /** hr_absence_month only: absent / late ranking. */
  hrSortBy?: HrSortBy;
  /** hr_performance only: the employee name the question names. */
  hrEmployeeQuery?: string;
  /** hr_absence_month / hr_performance only: department filter. */
  hrDepartment?: string;
  /** shift_recon_variance only: yesterday / week / this_month / all. */
  reconScope?: ReconScope;
  /** shift_recon_one only: the shift number (SH-YYYY-NNNN). */
  reconShiftNumber?: string;
  /** shift_recon_last only: the question is about the CURRENT open shift. */
  reconCurrent?: boolean;
  /** purch_cheapest / purch_last_price only: the item name the question names. */
  purchItemQuery?: string;
  /** purch_supplier only: the supplier name the question names. */
  purchSupplierQuery?: string;
  /** purch_month only: this_month / last_month. */
  purchPeriod?: PurchPeriod;
  /** purch_po_one only: the PO number (PO-YYYY-NNNN) or __BY_SUFFIX__:N. */
  purchPoNumber?: string;
  /** dish_cost / dish_margin only: the dish name the question names. */
  dishQuery?: string;
  /** dish_uses_ingredient only: the ingredient name the question names. */
  dishIngredientQuery?: string;
  /** dish_margin ranking only: highest / lowest. */
  dishMarginDir?: 'highest' | 'lowest';
  /** dish_whatif only: the proposed new unit price (absolute form). */
  dishNewPrice?: number;
  /** dish_whatif only: the proposed change in percent (+10 / -5). */
  dishPercentChange?: number;
  /** learn_correction only: what kind of correction (ALIAS /
      INTERPRETATION / MONEY_DISPUTE / OTHER). */
  learnKind?: LearnKind;
  /** learn_correction only: room number (room alias), dish/item name
      (dish/item alias), or the metric word (money dispute). */
  learnSubject?: string;
  /** learn_correction only: which thing a room/dish/item alias teaches. */
  learnAliasTarget?: 'room' | 'dish' | 'item' | 'service';
  /** learn_correction only: the user's label / ambiguous term. */
  learnFrom?: string;
  /** learn_correction only: the canonical reference / clarified phrase. */
  learnTo?: string;
  /** learn_correction only: the figure the user claims (dispute). */
  learnClaimed?: number;
  /** room_photos only: the room number the question names. */
  roomPhotosNumber?: string;
}

const BK_RE = /BK-\d{4}-\d{4}/i;
const JE_RE = /JE-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/i;

export function detectIntent(rawQuestion: string): DetectedIntent {
  const q = normalizeArabic(rawQuestion);
  // Astro junior knowledge + Egyptian slang (2026-12-29): an explain
  // question or distinctive colloquial phrase («اي يعني الفليو؟»,
  // «فاضل عليا كام في الأساسيات؟», «الغرفة دي عليها إيه؟») goes to
  // the versioned knowledge base first; the handler re-checks the
  // asker's permission per entry, so a term is never explained
  // outside his role. Teaching phrases never match an entry.
  {
    const entry = matchKnowledge(rawQuestion);
    if (entry) return { intent: 'knowledge', knowledgeId: entry.id };
  }
  const tokens = tokensOf(q);
  const has = (...words: string[]) => words.some((w) => q.includes(normalizeArabic(w)));
  const hasToken = (...words: string[]) => words.some((w) => tokens.includes(normalizeArabic(w)));

  // Review-reply questions (wave-2 item 6) — «رد على تقييم…» / «جهّز
  // رد بالإنجليزي…» / «رسالة وداع»: the 0c0 WhatsApp block, 0c9
  // folio, 0c7 price and 0c11 search must not steal them — a quoted
  // review text may contain «رسالة» / «سعر» / «فاتورة» / «شكوى»
  // words. The 0c13 block below owns them. «رد» is matched as a
  // WORD (token-based): plain has('رد') would also match «فرد»
  // in «جروب 50 فرد», and the old boundary regex matched the و+رد
  // inside «مورد» («أرخص مورد للسكر؟» became a reply draft —
  // wave-3 item 16 found it). A bare «ورد» token is the verb
  // "supplied" («المورد ورد لنا») — it only counts as a reply when
  // the question also names a message (رسالة).
  const reviewReplyWord =
    has('تقييم', 'تقييمات', 'ريفيو', 'review', 'وداع', 'وداعا', 'وداعًا', 'توديع') ||
    tokens.some((t) => t === 'رد' || t === 'الرد' || t === 'ردود' || t === 'اجب') ||
    (tokens.includes('ورد') && has('رسال'));

  // Audit-log questions (wave-3 item 3) — computed once, used as a
  // guard in the 0c7 price block and the 0c11 search block (same
  // pattern as reviewReplyWord): «مين غيّر سعر غرفة 101؟» is a
  // who-changed-it question, not a price suggestion, and «إيه اللي
  // اتغير في الحجز BK-2026-0001؟» is a what-changed question, not a
  // search card. The 0c15 block below owns them.
  const auditDetected = detectAuditIntent(q, rawQuestion);
  const auditWord = auditDetected !== null;

  // Corporate-balance questions (wave-3 item 4) — computed once,
  // used as a guard in the 0c6 buffet-sales branch, the 0c9 folio
  // block and the 0c11 search block (same pattern as auditWord):
  // «اشرح فاتورة شركة النيل» is a corporate question, not a folio
  // explanation, and «دوّر على شركة النيل» is a corporate question,
  // not a guest search. The 0c16 block below owns them.
  const corpDetected = detectCorpIntent(q, rawQuestion);
  const corpWord = corpDetected !== null;

  // Partner-share questions (wave-3 item 5) — computed once, used
  // as a guard in the 0c8 deeper-money profit-distribution branch,
  // the 0c9 folio block and the 0c11 search block (same pattern as
  // corpWord): «نصيب الشريك الأول كام؟» is a partner question, not
  // a folio explanation, and «دوّر على الشريك الأول» is a partner
  // question, not a guest search. The 0c17 block below owns them.
  const shareDetected = detectShareIntent(q, rawQuestion);
  const shareWord = shareDetected !== null;

  // Guest-document questions (wave-3 item 6) — computed once, used
  // as a guard in the 0c2 housekeeping room-status / ready-rooms
  // branches, the 0c9 folio block, the 0c11 search block, the 0c12
  // lost-found branch and the generic pending / low-stock rules
  // (same pattern as corpWord / shareWord): «إيه حالة مستندات
  // غرفة 101؟» is a documents question, not a housekeeping room
  // status, «فيه مستندات معلّقة للمراجعة؟» is a documents
  // question, not the approvals-pending list, and «دوّر على خالد
  // ناقصه مستندات» is a documents question, not a guest search.
  // The 0c18 block below owns them.
  const docDetected = detectDocIntent(q, rawQuestion);
  const docWord = docDetected !== null;

  // Pre-arrival preparation (wave-3 item 7) — computed once, used
  // as a guard in the 0c2 housekeeping room-status / ready-rooms
  // branches, the 0c11 search block and the generic pending /
  // low-stock rules (same pattern as docWord): «غرفة 202 جاهزة
  // لبكره؟» is a preparation question, not a housekeeping room
  // status, and «إيه اللي ناقص لوصول بكره؟» is a preparation
  // question, not the stock list. The 0c19 block below owns them.
  const prepDetected = detectPrepIntent(q, rawQuestion);
  const prepWord = prepDetected !== null;

  // Guest birthdays (wave-3 item 8) — computed once, used as a
  // guard in the 0c0 WhatsApp block and the 0c11 search block
  // (same pattern as docWord / prepWord): «عيد ميلاد» is a strong
  // draft word in 0c0, so without the guard «مين عيد ميلاده
  // النهاردة؟» would draft a greeting instead of answering, and
  // «دوّر على خالد عيد ميلاده امتى؟» is a birthday question, not
  // a guest search. A draft question («ابعت تهنئة عيد ميلاد…»)
  // returns null from detectBirthdayIntent, so the guard never
  // blocks a real draft. The 0c20 block below owns them.
  const birthdayDetected = detectBirthdayIntent(q, rawQuestion);
  const birthdayWord = birthdayDetected !== null;

  // Open complaints (wave-3 item 9) — computed once, used as a
  // guard in the 0c2 housekeeping room-status / ready-rooms
  // branches, the 0c6 buffet open-invoices / sales / low-stock
  // branches, the 0c7 price block, the 0c9 folio block, the 0c11
  // search block, the 0c12 lost-found branch, the 0c18 documents
  // block, the 0d2 guest-CRM block and the generic pending /
  // low-stock rules (same pattern as docWord / prepWord /
  // birthdayWord): «فيه شكاوى مفتوحة في البوفيه؟» is a complaints
  // question, not a buffet open-invoices question, «شكوى الغرفة
  // 101 دي إيه؟» is a complaints question, not a housekeeping room
  // status, and «الضيف في غرفة 101 اشتكى من إيه؟» is a complaints
  // question, not a guest-CRM card. A draft / reply («ابعت رسالة
  // اعتذار للضيف اللي اشتكى» / «رد على شكوى خالد») returns null
  // from detectComplaintIntent, so the guard never blocks a real
  // draft, and a keyword search («دوّر على كلمة شكوى في ملاحظات
  // الضيوف») returns null too, so the 0c11 notes search keeps it.
  // The 0c21 block below owns them.
  const complaintDetected = detectComplaintIntent(q, rawQuestion);
  const complaintWord = complaintDetected !== null;

  // Foreign-guest police registry (wave-3 item 10) — computed
  // once, used as a guard in the 0c2 housekeeping room-status /
  // ready-rooms branches, the 0c6 buffet branches, the 0c7 price
  // block, the 0c9 folio block, the 0c11 search block, the 0c12
  // lost-found branch, the 0c18 documents block, the 0c19
  // pre-arrival block, the 0d2 guest-CRM block and the generic
  // pending / low-stock rules (same pattern as docWord / prepWord
  // / birthdayWord / complaintWord): «الضيف الأجنبي في غرفة 101
  // متسجل؟» is a police question, not a guest-CRM card, «إيه اللي
  // ناقص للتسجيل؟» is a police question, not the stock list, and
  // «جواز سفر الأجنبي» is a police question, not a documents
  // question. A draft («ابعت رسالة ترحيب للضيفة الأجنبية») /
  // a birthday («عيد ميلاد الضيف الأجنبي امتى؟») returns null
  // from detectPoliceIntent, so the guard never blocks a real
  // draft or a birthday answer. The 0c22 block below owns them.
  const policeDetected = detectPoliceIntent(q, rawQuestion);
  const policeWord = policeDetected !== null;

  // Laundry status (wave-3 item 11) — computed early for the
  // same reason as policeWord above: «غسيل غرفة 101 جاهز؟» is a
  // laundry question, not a housekeeping ready-room, and «إيه
  // الغسيل اللي لسه مخلصش؟» is a laundry question, not the stock
  // list. A money question about laundry («غسيل غرفة 101 عليه
  // كام؟») returns null from detectLaundryIntent, so the guard
  // never blocks a folio / CRM answer. The 0c23 block below owns
  // them.
  const laundryDetected = detectLaundryIntent(q, rawQuestion);
  const laundryWord = laundryDetected !== null;

  // Tour manifests (wave-3 item 12) — computed early for the
  // same reason as laundryWord above: «جولة بكرة جاهزة؟» is a
  // tour question, not a housekeeping ready-room, and «رحلة
  // الأهرامات بكام؟» is a tour price, not a room-price
  // suggestion. A money question about a tour («جولة بكرة عليها
  // كام؟») returns null from detectTourIntent, so the guard
  // never blocks a folio / CRM answer. The 0c24 block below owns
  // them.
  const tourDetected = detectTourIntent(q, rawQuestion);
  const tourWord = tourDetected !== null;

  // Open work orders (wave-3 item 13) — computed early for the
  // same reason as tourWord above: «إيه حالة أمر الشغل في غرفة
  // 101؟» is a work-order question, not a housekeeping room
  // status, and «إيه طلبات الصيانة المفتوحة؟» is a triage list,
  // not the ops summary (0c12). A bare «صيانة» question («إيه
  // الصيانة المتكررة المستحقة؟» / «إيه طلبات الصيانة؟» /
  // «صيانة غرفة 302») returns null from detectWorkOrderIntent,
  // so the guard never blocks the ops answer; a draft («ابعت
  // رسالة لفني الصيانة») and an imperative («اعمل أمر شغل»)
  // return null too, so the guard never blocks a real draft or
  // the ops-action refusal. The 0c25 block below owns them.
  const workDetected = detectWorkOrderIntent(q, rawQuestion);
  const workWord = workDetected !== null;

  // HR absence & performance (wave-3 item 14) — computed early for
  // the same reason as workWord above: «مين غاب أكتر الشهر ده؟» is
  // a monthly HR ranking, not today's shift absence (0c4) or the
  // housekeeping absence (0c2), «مين الأول في النقاط الشهر ده؟»
  // is a monthly points ranking, not today's HK points leader
  // (0c), and «أداء الموظف مصطفى عامل إزاي؟» is a performance
  // question, not an employee search (0c11) or a review reply
  // (0c13). «مين غايب النهاردة؟» / «مين متأخر النهاردة؟» /
  // «مين الأول في النقاط النهاردة؟» return null from
  // detectHrIntent, so the guard never blocks the today answers.
  // The 0c26 block below owns them.
  const hrDetected = detectHrIntent(q, rawQuestion);
  const hrWord = hrDetected !== null;

  // Shift reconciliation (wave-3 item 15) — computed early for the
  // same reason as hrWord: «فيه عجز في وردية امبارح؟» is a money
  // reconciliation, not today's staffing shortage (0c4), and
  // «الوردية الحالية المتوقع فيها كام؟» is a live-envelope money
  // question, not today's staffing (0c4 shift_now). Bare
  // «فيه نقص في الورديات؟» and «مين استلم الوردية؟» return null
  // from detectReconIntent, so the guard never blocks them.
  // The 0c27 block below owns them.
  const reconDetected = detectReconIntent(q, rawQuestion);
  const reconWord = reconDetected !== null;

  // Purchasing / cheapest supplier (wave-3 item 16) — computed early
  // for the same reason as hrWord/reconWord: «أرخص مورد للسكر؟»
  // is a purchasing question, not a room-price suggestion (0c7),
  // «علينا كام للموردين؟» stays 0c8 money_payables (detectPurchIntent
  // returns null for it, so the guard never blocks it), «طلبات
  // الشراء المفتوحة» is not a notes search (0c11) and «دوّر على
  // المورد الدلتا» is not a guest search (0c11), «أوامر الشراء
  // المعلقة» is not the generic pending list (rule 12), and a bare
  // «قايمة الشراء» returns null here so the low-stock list (rule 15)
  // keeps answering the shopping list. The 0c28 block below owns them.
  const purchDetected: PurchDetected | null = detectPurchIntent(rawQuestion);
  const purchWord = purchDetected !== null;

  // Dish costing (wave-3 item 17) — computed early for the same
  // reason as purchWord: «تكلفة طبق شاي حليب كام؟» is a dish-cost
  // question, not a room-price suggestion (0c7), «لو سعر السكر
  // زاد 10%» is a what-if, not a price suggestion, «إيه الأطباق
  // اللي فيها سكر؟» is not a notes/guest search (0c11), and «أغلى
  // طبق؟» is not the generic pending list (rule 12) or the
  // shopping list (rule 15). The 0c29 block below owns them. The
  // 0c6 fb_recipe_cost trigger ((وصفة/صنف/هامش/بيكسب) + (بوفيه/
  // تكلفة)) runs BEFORE 0c29 and stays untouched — existing tests
  // pin it («تكلفة وصفة شاي حليب كام؟», «شاي أسود فتلة في البوفيه
  // بيكسب كام؟»).
  const dishDetected: DishDetected | null = detectDishIntent(rawQuestion);
  const dishWord = dishDetected !== null;

  // Month-over-month comparison (wave-3 item 18) — computed early
  // for the same reason as purchWord/dishWord: «قارن إيرادات الشهر
  // ده بالشهر اللي فات» is a comparison, not this month's P&L (0c8),
  // «مبيعات البوفيه الشهر ده مقابل اللي فات» is a comparison, not
  // today's buffet sales (0c6), and «أعلى إيراد في شهر؟» is the
  // best month, not this month's P&L (0c8). The 0c30 block below
  // owns them; 0c6 and 0c8 are guarded with !monthCompareWord.
  const monthCompareDetected: MonthCompareDetected | null = detectMonthComparisonIntent(rawQuestion);
  const monthCompareWord = monthCompareDetected !== null;

  // Cash-flow forecast (wave-3 item 19) — computed early for the same
  // reason as monthCompareWord: «الفلوس الداخلة والخارجة الأسبوع
  // الجاي؟» is a forecast, not this month's actual flow (0c8), and
  // «الفلوس المتوقعة من الإشغال الأسبوع الجاي؟» is a cash forecast,
  // not an occupancy forecast (0c10). The 0c31 block below owns them;
  // 0c8 and the 0c10 occupancy-forecast line are guarded with
  // !cashFlowForecastWord.
  const cashFlowForecastDetected: CashFlowForecastDetected | null = detectCashFlowIntent(q, rawQuestion);
  const cashFlowForecastWord = cashFlowForecastDetected !== null;

  // Weekly owner digest (wave-3 item 20) — computed early for the same
  // reason as monthCompareWord: «مبيعات البوفيه الأسبوع ده؟» is a
  // digest, not today's buffet sales (0c6), «إيرادات ومصروفات الأسبوع
  // ده» is a digest, not this month's P&L (0c8), and «إشغال الأسبوع
  // ده» is a digest, not an occupancy forecast (0c10). The 0c32
  // block below owns them; 0c6, 0c8 and the 0c10 occupancy-forecast
  // line are guarded with !weekDigestWord. «الأسبوع الجاي» (next week)
  // is a FORECAST — the detector returns null for it, so it never
  // sets this flag and stays with 0c10 / 0c31.
  const weekDigestDetected: WeeklyDigestDetected | null = detectWeeklyDigestIntent(rawQuestion);
  const weekDigestWord = weekDigestDetected !== null;

  // Room photos (wave-3 item 22) — computed early for the same
  // reason as dishWord: «وريني صور غرفة 102» is a room-photos
  // question, not a search of that room's bookings (0c11) and not
  // an availability check (0d). The 0c33 block below owns them; the
  // 0c11 search_room branch is guarded with !roomPhotosWord. A
  // photo question about the FREE rooms («وريني صور الغرف الفاضية
  // يوم 20») returns null here on purpose — it stays a 0d
  // availability question, whose free-rooms list carries the
  // photos. Document / guest photos are excluded by the detector
  // (0c18 owns them).
  const roomPhotosDetected: RoomPhotosDetected | null = detectRoomPhotosIntent(rawQuestion);
  const roomPhotosWord = roomPhotosDetected !== null;

  // Learning from corrections (wave-3 item 21) — computed early for
  // the same reason as the detectors above: a correction can mention
  // ANY topic («لا، الإيراد مش 5000، الصح 7000» / «غرفة 101 اسمها
  // الغرفة الذهبية») and must win over the money / room / price
  // blocks that would otherwise steal it. The detector is narrow —
  // it needs an explicit correction marker (or a teaching shape) plus
  // substance — so a bare marker («لا» alone, «الصح إيه؟», «فيه حاجة
  // غلط؟») returns null and never steals a normal question. The 0c1
  // block below owns it, and it runs FIRST, before 0c0.
  const learnDetected: LearnDetected | null = detectLearningIntent(rawQuestion);

  // 0c1. Learning from corrections (wave-3 item 21) — FIRST, before
  // 0c0: a correction is user feedback about the assistant's previous
  // answer, not a new question about the topic it mentions. Capture
  // stores the row (migration 050) and acknowledges; a room/dish/item
  // alias only stores when the thing exists. Money figures are NEVER
  // overwritten — a dispute is a flag for the manager, and later money
  // answers keep the live figure with a dispute note (see the
  // answerQuestion wrapper). Listing shows structured fields only —
  // never raw text — and a manager (accounting.view) sees every row
  // while anyone else sees only their own.
  // - «غرفة 101 اسمها الغرفة الذهبية» → learn_correction (ALIAS)
  // - «لما أقول الإيراد قصدي إيراد البوفيه» → learn_correction
  //   (INTERPRETATION)
  // - «لا، الإيراد مش 5000، الصح 7000» → learn_correction
  //   (MONEY_DISPUTE)
  // - «إيه التصحيحات اللي قلتها؟» → learn_list
  // NOT built here: a manager approve/reject step for learned
  // mappings (the list is the review surface); learning from a
  // correction with no substance («لا» alone).
  {
    if (learnDetected) {
      if (learnDetected.intent === 'learn_list') {
        return { intent: 'learn_list' };
      }
      return {
        intent: 'learn_correction',
        learnKind: learnDetected.kind,
        learnSubject: learnDetected.subject,
        learnAliasTarget: learnDetected.aliasTarget,
        learnFrom: learnDetected.fromText,
        learnTo: learnDetected.toText,
        learnClaimed: learnDetected.claimedValue
      };
    }
  }

  // 0c0. WhatsApp drafts (wave-1 item 9) — BEFORE money_action (rule
  // 0): the draft verbs («ابعت رسالة» / «اعمل رسالة ترحيب») ARE the
  // feature, not a money action — «اعمل» is in MONEY_ACTION_TOKENS,
  // and «ابعت رسالة ترحيب» must draft, never refuse. Strong message
  // words («رسالة»، «واتساب»، «ترحيب»…) route even with no guest
  // named — the service then asks «لمين؟» with suggestions. Weak
  // words («فكر»، «شكر»، «إنجليزي») need a guest/room context or a
  // strong draft-type phrase, so a bare «شكرًا» to the assistant and
  // «فكرني أدفع بكرة» fall through.
  {
    const strongMsgWord = has(
      'رساله', 'رسالة', 'رسايل', 'واتساب', 'whatsapp', 'مسج', 'مسجات',
      'ترحيب', 'تهنئه', 'تهنئة', 'عيد ميلاد', 'تذكير'
    );
    const weakMsgWord = has('فكر', 'فكّر', 'ذكر', 'ذكّر', 'شكر', 'انجليزي', 'إنجليزي', 'english');
    const msgWord = strongMsgWord || weakMsgWord;
    const roomMatch0 = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    const bkMatch0 = rawQuestion.match(BK_RE);
    const guestCtx =
      has('ضيف', 'نزيل', 'عميل', 'غرفه', 'الغرفه') || !!roomMatch0 || !!bkMatch0;
    const strongType = has(
      'قبل الوصول', 'قبل ما يوصل', 'بعد المغادره', 'بعد المغادرة',
      'عيد ميلاد', 'ترحيب', 'تهنئه', 'تهنئة'
    );
    // A weak draft word («فكر») with a money context («عليه فلوس»)
    // names a debtor even with no «ضيف» word — «فكّر خالد اللي عليه
    // فلوس». A self-reminder («فكرني أدفع بكرة») is not a guest
    // draft: the «فكرني/ذكرني» token blocks the weak path (the strong
    // path — «فكرني أبعت رسالة لخالد» — still routes).
    const selfReminder = hasToken('فكرني', 'فكرينى', 'فكرنى', 'ذكرني', 'ذكرينى', 'ذكرنى');
    const paymentCtx = has('عليه', 'عليها', 'فلوس', 'مستحق');
    if (msgWord && !reviewReplyWord && !birthdayWord && (strongMsgWord || guestCtx || strongType || (weakMsgWord && paymentCtx && !selfReminder))) {
      const birthdayWord = has('عيد ميلاد');
      const preArrivalWord = has('قبل الوصول', 'قبل ما يوصل', 'قبل وصول', 'تاكيد وصول', 'تأكيد وصول', 'تاكيد الحجز', 'تأكيد الحجز');
      const thankWord = has('شكر', 'بعد المغادره', 'بعد المغادرة', 'غادر', 'مغادره', 'مغادرة');
      const paymentWord = has('دفع', 'دفعه', 'دفعة', 'عليه', 'عليها', 'فلوس', 'مستحق', 'رصيد', 'تذكير');
      const englishWord = has('انجليزي', 'إنجليزي', 'english');
      let template: WaDraftTemplate = 'welcome';
      if (birthdayWord) template = 'birthday';
      else if (preArrivalWord) template = 'pre_arrival';
      else if (thankWord) template = 'thankyou';
      else if (paymentWord) template = 'payment';
      const guestQuery = extractWaGuestName(rawQuestion);
      const roomNumber = roomMatch0?.[1];
      if (englishWord) return { intent: 'wa_foreign', waTemplate: template, guestQuery, roomNumber };
      if (birthdayWord) return { intent: 'wa_birthday', guestQuery, roomNumber };
      if (preArrivalWord) return { intent: 'wa_pre_arrival', guestQuery, roomNumber };
      if (thankWord) return { intent: 'wa_thankyou', guestQuery, roomNumber };
      if (paymentWord) return { intent: 'wa_payment', guestQuery, roomNumber };
      return { intent: 'wa_welcome', guestQuery, roomNumber };
    }
  }

  // 0c0b. Price ACTION (wave-1 item 10) — BEFORE money_action (rule
  // 0): the price verbs («غيّر سعر…» / «ارفع سعر الدبل» / «اعمل سعر
  // جديد») ARE the feature's refusal, not a generic money action —
  // «اعمل» and «عدل» are in MONEY_ACTION_TOKENS, and «غيّر سعر
  // غرفة 101 لـ 900» must get the specific PRICE_ACTION_REFUSAL.
  // Only a bare imperative counts: a question word ANYWHERE or a
  // trailing ؟ makes it a question, so «نرفع الأسعار في عطلة نهاية
  // الأسبوع؟» and «إيه السعر المناسب؟» fall through to 0c7 below.
  // «اقترح» is NOT an action verb — it is a suggestion request.
  // A currency word with NO room/type word is NOT a room-price
  // action («غيّر سعر الدولار» is an FX action — 0c0d below), so
  // this block skips it — same currency guard 0c7 uses.
  {
    const priceWord = has('سعر', 'أسعار', 'اسعار', 'تسعير', 'التسعير');
    const endsWithQuestion = /[؟?]\s*$/.test(rawQuestion.trim());
    const anyQuestionWord = /(مين|كم|كام|ايه|فين|هل|ليه|ازاي|كيف)/.test(q);
    const currencyWord = has('دولار', 'يورو', 'عمله', 'عملة', 'صرف', 'usd', 'eur', 'جنيه استرليني');
    const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    const typeCode = resolvePriceTypeCode(rawQuestion);
    // NOTE: «سعّر» is deliberately NOT an action verb here — it
    // normalises to the noun «سعر», so listing it would refuse bare
    // price questions («سعر الليلة»). A «سعّر غرفة 101» imperative
    // falls through to 0c7 and gets a suggestion instead — a
    // graceful answer, not a refusal.
    if (
      priceWord &&
      !endsWithQuestion &&
      !anyQuestionWord &&
      (!currencyWord || roomMatch || typeCode) &&
      hasToken('غير', 'غيري', 'ارفع', 'ارفعي', 'خفض', 'خفضي', 'عدل', 'عدلي', 'حدد', 'حددي', 'اعمل', 'اعملي', 'زود', 'زودي', 'قلل', 'قللي', 'نزل', 'نزلي')
    ) {
      return { intent: 'price_action' };
    }
  }

  // 0c0c. Smart-operations ACTION (wave-2 item 5) — BEFORE money_action
  // (rule 0): the ops verbs («اقفل التدقيق الليلي» / «اعمل صيانة» /
  // «سجل مفقود») ARE the feature's refusal, not a generic money action
  // — «اعمل» and «سجل» are in MONEY_ACTION_TOKENS, and «سلم المفقود»
  // must get the specific OPS_ACTION_REFUSAL. Only a bare imperative
  // counts: a question word ANYWHERE or a trailing ؟ makes it a
  // question, so «اقفل التدقيق الليلي؟» and «التدقيق الليلي جاهز
  // يتقفل؟» fall through to 0c12 below. «سلم الوردية» is NOT caught
  // here (no lost word) — it stays shift_handover / shift_action.
  {
    const auditWord = has('تدقيق ليلي', 'التدقيق الليلي', 'اغلاق اليوم', 'إغلاق اليوم', 'قفل اليوم', 'اقفل اليوم');
    // A work-order create command («اعمل أمر شغل» / «سجل تذكرة
    // صيانة») is refused here too — the phrase check (not the
    // detection result, which returns null for imperatives).
    const maintWord = has('صيانه', 'صيانة') || hasWorkOrderPhrase(q);
    const lostWord = has('مفقود', 'مفقودات', 'ضايع', 'ضايعه', 'ضايعة');
    const endsWithQuestion = /[؟?]\s*$/.test(rawQuestion.trim());
    const anyQuestionWord = /(مين|كم|كام|ايه|فين|هل|ليه|ازاي|كيف)/.test(q);
    if (
      !endsWithQuestion &&
      !anyQuestionWord &&
      ((auditWord && hasToken('اقفل', 'اقفلي', 'اغلق', 'اغلقي', 'اعمل', 'اعملي', 'انهي', 'أنهي', 'ابدا', 'ابدأ')) ||
        (maintWord && hasToken('اعمل', 'اعملي', 'سجل', 'سجلي', 'انشئ', 'انشئي', 'صلح', 'اصلح', 'أصلح')) ||
        (lostWord && hasToken('سجل', 'سجلي', 'سلم', 'سلمي', 'اعمل', 'اعملي', 'انشئ', 'انشئي')))
    ) {
      return { intent: 'ops_action' };
    }
  }

  // 0c0d. FX / currency + guest exchange (wave-3 item 1) — READ-ONLY
  // answers from the STORED rates (source + time). BEFORE money_action
  // (rule 0): «حوّل» IS in MONEY_ACTION_TOKENS, so a conversion
  // question would otherwise be refused as a money action. AFTER
  // the price action (0c0b) so «غيّر سعر الدولار» gets the specific
  // FX refusal here, and AFTER the review-reply guard (a quoted
  // review text containing «سعر الدولار» stays a review question).
  // Room/type words keep room-price questions with 0c7 («سعر الدبل
  // بالدولار») and folio words keep invoice questions with 0c9 —
  // both guards live inside detectFxIntent.
  {
    if (!reviewReplyWord) {
      const fx = detectFxIntent(q, rawQuestion);
      if (fx) {
        return {
          intent: fx.intent,
          fxFromCurrency: fx.fxFromCurrency,
          fxToCurrency: fx.fxToCurrency,
          fxAmount: fx.fxAmount
        };
      }
    }
  }

  // 0. Money action — a verb asking the assistant to DO something.
  // A question that starts with مين/من/متي/فين/كم/ايه asks ABOUT a past
  // action, it does not order one.
  const asksAbout = /^(مين|من|متي|متى|فين|اين|كم|ايه|ما|هل|ليه|ازاي|كيف)/.test(q)
    // QA31: «النزيل عايز يمدد أعمل إيه؟» / «أدفع فوري إزاي؟» is a
    // how-to question, not an order — «اعمل» inside «اعمل ايه» must
    // not refuse the whole day question as a money action.
    || /(اعمل ايه|نعمل ايه|ازاي|كيف)/.test(q);
  if (!asksAbout && tokens.some((t) => MONEY_ACTION_TOKENS.has(t))) {
    return { intent: 'money_action' };
  }
  // "سجل دفعة" / "ادفع" phrased with an explicit object is an action
  // even mid-sentence; "مين سجل الدفعة" is already excluded above.
  if (!asksAbout && has('سجل دفعه', 'سجل دفعة', 'تسجيل دفعه', 'دفع مبلغ', 'تحويل مبلغ', 'صرف مبلغ')) {
    return { intent: 'money_action' };
  }

  // 0b. Housekeeping action — an imperative ordering a cleaning/room
  // action ("نضّف الغرفة", "جهّز غرفة 103"). Questions starting with
  // مين/كم/ايه are excluded above (asksAbout) and fall through to the
  // read-only HK intents below.
  const hkContext = has('غرف', 'غرفه', 'نظاف', 'تنظيف', 'مهمه', 'مهمة', 'ورديه', 'وردية', 'تسليم', 'نقاط');
  // An interrogative ANYWHERE ("غرفة 103 مين بينضفها؟") is still a
  // question about who cleans, not an order to clean.
  const asksAboutAnywhere = /(مين|كم|كام|ايه|فين|هل|ليه|ازاي|كيف)/.test(q);
  if (!asksAbout && !asksAboutAnywhere && !reviewReplyWord && !prepWord && (has('نضف', 'نظف') || (hasToken('جهز', 'جهزي', 'عين', 'عيني', 'ابدا', 'ابداي', 'ابدئي', 'وزع', 'وزعي') && hkContext))) {
    return { intent: 'hk_action' };
  }

  // 0c. Housekeeping (read-only) — same sources as the Housekeeping
  // page (/api/housekeeping/board + /tasks + /leaderboard). Placed
  // before booking_balance/occupancy: "كام غرفة متسخة؟" and "إيه الغرف
  // الجاهزة؟" would otherwise match those intents' room keywords.
  if ((has('محظور', 'حظر') && has('وصول', 'وصولات')) || (has('وصول', 'وصولات') && has('متسخ'))) {
    return { intent: 'hk_blocked_arrivals' };
  }
  {
    const rm = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    // A room-photos question («شكل غرفة 104 عامل إزاي؟») carries
    // «عامل» (as in "how is it") — the roomPhotosWord guard keeps
    // it out of here (0c33 owns it).
    if (rm && !roomPhotosWord && has('بينضف', 'بينظف', 'نضف', 'نظف', 'مسوول', 'مسؤول', 'نظاف', 'تنظيف', 'عامل')) {
      return { intent: 'hk_room_cleaner', roomNumber: rm[1] };
    }
  }
  // 0c2. Housekeeping assignment / room status / absence / late rooms
  // (wave-1 item 5) — before the generic rules below that would swallow
  // them: «الغرفة 305 جاهزة؟» must not return the whole ready list,
  // «غرف متسخة من أيام» must not return the plain dirty count, and
  // «توزيع المهام» must not return the flat task list.
  {
    const rm = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    // Specific room + ready/state words -> that room's status.
    // A documents question («إيه حالة مستندات غرفة 101؟») is
    // owned by 0c18 — the docWord guard keeps it out of here. A
    // pre-arrival question («غرفة 202 جاهزة لبكره؟») is owned by
    // 0c19 — the prepWord guard keeps it out of here. A complaints
    // question («إيه حالة شكوى غرفة 101؟») is owned by 0c21 —
    // the complaintWord guard keeps it out of here.
    if (rm && !docWord && !prepWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && (has('جاهز') || has('حال', 'حاله', 'حالة', 'وضع'))) {
      return { intent: 'hk_room_status', roomNumber: rm[1] };
    }
    // Absence + coverage: «مين غايب ومين بيغطيه؟» — «بيغطي» is the
    // coverage verb (HousekeepingPage «تغطية غياب»), so it fires on its
    // own; «غايب» needs an HK word (bare «مين غايب؟» stays late_today,
    // rule 8). A shift-only question («مين بيغطي الوردية؟») is not HK.
    const hkWord = has('نظاف', 'تنظيف', 'غرف', 'غرفه', 'عامل', 'عاملات', 'مشرف', 'فريق');
    const shiftOnly = has('ورديه', 'وردية') && !hkWord;
    if (
      !shiftOnly &&
      !hrWord &&
      ((has('غايب', 'غايبه', 'غايبين', 'متغيب', 'غياب') && hkWord) ||
        has('بيغطي', 'يغطي', 'بيغطوا', 'يغطوا') ||
        (has('تغطيه', 'تغطية') && hkWord))
    ) {
      return { intent: 'hk_absence', roomNumber: rm?.[1] };
    }
    // Late rooms: dirty for days — «الغرف المتأخرة» / «غرف وسخة من أيام».
    if (
      (has('متاخر', 'متأخر', 'متأخره', 'متأخرة') || has('منذ', 'من ايام', 'منذ ايام')) &&
      has('غرف', 'غرفه', 'وسخ', 'متسخ', 'نظاف')
    ) {
      return { intent: 'hk_late_rooms' };
    }
    // Assignment: «مين ينظف إيه النهاردة؟» / «توزيع المهام». A
    // partner-share question («توزيع الأرباح الشهر ده عامل
    // إزاي؟») also carries «توزيع» + «عامل» (an HK word here) —
    // the shareWord guard keeps it out of here (0c17 owns it).
    if (
      has('ينظف', 'ينضف', 'بينظف', 'بينضف') ||
      (has('توزيع', 'توزيعه') && !shareWord && (hkWord || has('مهام', 'مهمه', 'مهمة'))) ||
      (has('بيشتغل', 'يشتغل', 'بيشتغلوا') && hkWord)
    ) {
      return { intent: 'hk_assignment' };
    }
  }
  if (has('متسخ')) {
    return { intent: 'hk_dirty_count' };
  }
  if (has('جاهز') && has('غرف', 'غرفه') && !docWord && !prepWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
    return { intent: 'hk_ready_rooms' };
  }
  if (has('مهام')) {
    return { intent: 'hk_tasks_today' };
  }
  if (has('نقاط') && !hrWord) {
    return { intent: 'hk_points_leader' };
  }

  // 0c3. System help (v2) — «فين أعمل كذا؟» / «إيه اللي في صفحة
  // كذا؟» / «الصفحة دي فيها إيه؟». Fires only on an explicit page word
  // (صفحة/تبويب) or a where/how-to-do phrase (فين أعمل/إزاي أعمل…),
  // and only when a real page matches — so data questions («فين غرفة
  // 101؟» / «الخزنة فيها كام؟») still reach their own intents. Placed
  // before availability (0d) so «صفحة الخزنة فين؟» navigates instead
  // of answering with the cash total. The permission check happens in
  // the handler (it knows the user); detection matches any page.
  {
    const pageWord = has('صفحة', 'تبويب', 'قسم');
    const howToDo = has(
      'فين اعمل', 'ازاي اعمل', 'كيف اعمل', 'فين الاقي', 'ازاي اضيف', 'ازاي اعدل',
      'ازاي اغير', 'ازاي اسجل', 'فين اضيف', 'فين اسجل', 'ازاي افتح', 'فين افتح'
    );
    const thisPage = has('الصفحة دي', 'الصفحة دى');
    if (pageWord || howToDo || thisPage) {
      if (thisPage) return { intent: 'system_help', systemRoute: '__current__' };
      const page = matchSystemPageAny(q);
      if (page) return { intent: 'system_help', systemRoute: page.route };
    }
  }

  // 0c4. Shifts & staff (wave-1 item 6) — read-only answers from the
  // live FD shifts + attendance + approved leave. Placed after system
  // help (0c3) and before availability (0d) and rule 8 (late_today):
  // «مين غايب النهاردة؟» must reach the absence view, while bare
  // «مين غايب؟» stays late_today. Imperatives («افتح وردية») are refused.
  {
    const shiftWord = has('ورديه', 'وردية', 'ورديات', 'شيفت', 'شيفتات');
    const todayWord = has('النهارده', 'النهاردة', 'اليوم');
    const staffWord = has('موظف', 'موظفين', 'موظفه', 'موظفة', 'شغل', 'شغالين');
    // Action: an imperative to open/close/receive/hand over a shift.
    if (
      !asksAbout &&
      !asksAboutAnywhere &&
      shiftWord &&
      hasToken('افتح', 'افتحي', 'اقفل', 'اقفلي', 'اغلق', 'اغلقي', 'سلم', 'سلمي', 'استلم', 'استلمي', 'ابدا', 'ابدأ', 'ابداي', 'انهي', 'أنهي')
    ) {
      return { intent: 'shift_action' };
    }
    // Handover: «مين استلم من مين؟» / «مين سلم الوردية لمين؟» / «مين
    // استلم العهدة؟» — never a money receipt («مين استلم الدفعة؟»).
    if (
      has('استلم', 'استلمت', 'استلام', 'سلم', 'سلمت', 'تسليم', 'تسلم', 'تسلمت') &&
      (has('من مين', 'ورديه', 'وردية', 'ورديات', 'عهد', 'عهده', 'عهدة') || hasToken('مين', 'من')) &&
      !has('دفعه', 'دفعة', 'فلوس', 'مبلغ', 'حجز', 'فاتوره', 'فاتورة')
    ) {
      return { intent: 'shift_handover' };
    }
    // Current shift: «مين في الوردية دلوقتي؟» / «الوردية الحالية مين
    // فيها؟» / «مين شغال في الوردية؟». A money question about the
    // current shift («الوردية الحالية المتوقع فيها كام؟») is a
    // live-envelope reconciliation (0c27), not staffing — guarded
    // by reconWord.
    if (
      shiftWord &&
      !reconWord &&
      (has('دلوقتي', 'دلوقتى', 'الحاليه', 'الحالية', 'حاليا', 'حالياً', 'شغال', 'موجود', 'بيشتغل', 'يشتغل', 'بيشتغلوا', 'يشتغلوا') ||
        has('مين في', 'مين فى', 'مين بال', 'مين اللي في', 'مين اللى فى'))
    ) {
      return { intent: 'shift_now' };
    }
    // Next shift: «مين جاي الوردية اللي جاية؟» / «الوردية الجاية مين فيها؟».
    if (
      shiftWord &&
      (has('اللي جايه', 'اللى جايه', 'اللي جاية', 'الجايه', 'الجاية', 'التالية', 'الجاي', 'جايه', 'جاية', 'هييجي', 'هييجى') ||
        has('مين جاي', 'مين اللي جاي', 'مين اللى جاي'))
    ) {
      return { intent: 'shift_next' };
    }
    // Shortage: «فيه نقص في الورديات؟» — never stock («ناقص في المخزن»).
    // A money reconciliation («فيه عجز في وردية امبارح؟») is guarded
    // out by reconWord and answered by 0c27 instead.
    if (has('نقص', 'ناقص', 'ناقصه', 'ناقصة', 'عجز') && (shiftWord || staffWord) && !reconWord) {
      return { intent: 'shift_shortage' };
    }
    // Absence + cover: «مين غايب النهاردة؟» / «مين غايب من الموظفين؟» /
    // «مين بيغطي الوردية؟». Bare «مين غايب؟» has no today/staff/shift
    // word and stays late_today (rule 8).
    if (
      !hrWord &&
      ((has('غايب', 'غايبه', 'غايبين', 'غائب', 'غياب', 'متغيب') && (todayWord || staffWord || shiftWord)) ||
        (has('بيغطي', 'يغطي', 'بيغطوا', 'يغطوا', 'تغطيه', 'تغطية') && shiftWord))
    ) {
      return { intent: 'shift_absence' };
    }
  }

  // 0c5. Channels — Booking.com monthly receivable + commission,
  // Airbnb per-reservation settlement, collection status (wave-1 item
  // 7). AFTER shifts (0c4) so «مناوبة» questions stay shifts, and
  // BEFORE availability (0d) and the channel-receivable rule (3):
  // «بوكينج عليه كام الشهر ده؟» and «تسوية اير بي ان بي ايه؟» are
  // settlement questions, not a plain total. Money-action
  // (rule 0) already refused imperative settlement/payout verbs.
  const channelWord = has('بوكينج', 'booking', 'اير بي', 'airbnb', 'ايربنب', 'قناه', 'قناة', 'قنوات', 'القناه');
  const monthWord = has('شهر', 'شهري', 'الشهر');
  const commissionWord = has('عموله', 'عمولة', 'كوميشن', 'commission');
  const settlementWord = has('تسويه', 'تسوية', 'تسويات', 'مستحق', 'مستحقه', 'عليه كام', 'عليها كام');
  const collectionWord = has('متحصل', 'متحصله', 'اتحصل', 'اتحصلت', 'وصل', 'وصلت', 'استلم', 'استلمنا', 'محصل', 'محصله', 'تحصيل');
  const channelCode = parseChannelCode(q);
  const periodMonth = parseChannelMonth(q, formatDateISO());
  const bookingNumber = rawQuestion.match(BK_RE)?.[0]?.toUpperCase() || null;
  const roomNumber = (q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i))?.[1] || null;
  if (channelWord || (monthWord && settlementWord) || (commissionWord && (channelWord || monthWord)) || (collectionWord && (bookingNumber || roomNumber))) {
    // Action verbs aimed at a settlement/payout («سجّل دفعة بوكينج»,
    // «اعمل تسوية») are refused, not executed — never write money.
    // NOTE: no short verb like «سوي» here — it is a substring of
    // «تسوية» itself and would refuse plain settlement questions.
    if (
      has('سجل', 'سجلي', 'سجّل', 'اعمل', 'اعملي', 'انشئ', 'انشئي', 'ولد', 'ولّد', 'اشطب', 'شطب') &&
      (settlementWord || has('دفعه', 'دفعة', 'تحويل'))
    ) {
      return { intent: 'channel_action' };
    }
    // Airbnb + settlement/month/money words → per-reservation settlement.
    if (channelCode === 'AIRBNB' && (settlementWord || monthWord || commissionWord || has('ايه', 'ايه؟'))) {
      return { intent: 'channel_airbnb', periodMonth: /الشهر اللي فات|الشهر الماضي|الشهر الفائت|الشهر اللى فات|شهر\s*\d|20\d{2}|يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يوليو|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر/.test(q) ? periodMonth : undefined };
    }
    // Commission — «عمولة بوكينج كام؟» / «عمولة القنوات كام الشهر ده؟».
    if (commissionWord) {
      return { intent: 'channel_commission', channelCode, periodMonth };
    }
    // Collection — «حجز BK-… اتحصل ولا لسه؟» / «بوكينج متحصلة ولا لسه؟».
    if (collectionWord && (channelWord || bookingNumber || roomNumber)) {
      return { intent: 'channel_collection', channelCode, bookingNumber: bookingNumber || undefined, roomNumber: roomNumber || undefined };
    }
    // Monthly settlement — «بوكينج عليه كام الشهر ده؟» / «تسوية الشهر ده؟».
    if (settlementWord || monthWord) {
      return { intent: 'channel_monthly', channelCode, periodMonth };
    }
  }

  // 0c9. Guest folio (wave-2 item 2) — folio explanation / why-due /
  // free-upgrade suggestion / preferences. AFTER channels (0c5) and
  // BEFORE buffet (0c6): the 0c6 fb_action rule treats the noun
  // «ضيف» as the verb «ضيف» (add) whenever «فاتورة» is present, so
  // «اشرح فاتورة ضيف غرفة 101» would be refused as a buffet order
  // if this block came later. Also BEFORE availability (0d) and
  // guest CRM (0d2): 0d2 already catches guest+money words
  // («فاتورة», «عليه») and «تفضيلات», so the folio phrasings must
  // win here first. «حجز أحمد عليه كام» has no guest word and no
  // folio word — it falls through to rule 6 booking_balance.
  // «سعر غرفة 101» has no folio word and stays price. A bare
  // «اشرح الفاتورة» (folio + explain words, no target) routes here
  // too so the handler can ask for the room/name.
  {
    const guestWord = has('ضيف', 'نزيل', 'عميل');
    const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    const bkMatch = rawQuestion.match(BK_RE);
    const folioWord = has('فاتوره', 'فاتورة', 'كشف حساب', 'كشف الحساب');
    const explainWord = has('اشرح', 'شرح', 'فسر');
    // «ليه» as a WORD, not a substring: plain has('ليه') also matches
    // «عليه» (ع+ليه), which would steal the old «حجز أحمد عليه كام»
    // booking_balance question. The boundary regex needs a real word
    // start (space, ؟, or the و- conjunction) before «ليه».
    const whyWord = /(?:^|[\s؟?و])(ليه|لماذا|ليش)(?:[\s؟?]|$)/.test(q);
    const upgradeWord = has('ترقيه', 'ترقية');
    const prefWord = has('تفضيل', 'تفضيلات');
    const moneyWord = has('عليه', 'عليها', 'كام', 'كم', 'رصيد', 'مستحق', 'دفع', 'دفعه', 'دفعة');
    const target = guestWord || roomMatch || bkMatch;
    const folioTarget = {
      guestQuery: extractGuestName(rawQuestion, FOLIO_STOP_WORDS),
      roomNumber: roomMatch?.[1],
      bookingNumber: bkMatch?.[0].toUpperCase()
    };
    // An invoice NUMBER (INV-…) is a search question, not a folio
    // explanation: the folio handler resolves BK numbers / rooms /
    // names only, so «اشرح فاتورة رقم INV-2026-0001؟» must fall
    // through to 0c11 search_booking instead of failing to find a
    // guest named «رقم inv».
    const invMatch9 = rawQuestion.match(/INV-\d{4}-\d{4}/i);
    if (upgradeWord && !invMatch9 && !reviewReplyWord && !corpWord && !shareWord && !docWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      return { intent: 'folio_upgrade', ...folioTarget };
    }
    // A bare guest name also counts as a target («إيه تفضيلات خالد
    // منصور السيد؟» / «ليه خالد عليه كذا؟» have no «ضيف» word):
    // extractGuestName already strips the folio verbs.
    const namedTarget = target || folioTarget.guestQuery;
    if (namedTarget && prefWord && !invMatch9 && !reviewReplyWord && !corpWord && !shareWord && !docWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      return { intent: 'folio_preferences', ...folioTarget };
    }
    if (namedTarget && whyWord && moneyWord && !invMatch9 && !reviewReplyWord && !corpWord && !shareWord && !docWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      return { intent: 'folio_why_due', ...folioTarget };
    }
    if (!invMatch9 && !reviewReplyWord && !corpWord && !shareWord && !docWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && ((folioWord && explainWord) || (target && (folioWord || (explainWord && moneyWord))))) {
      return { intent: 'folio_explain', ...folioTarget };
    }
  }

  // 0c6. Buffet & stock (wave-1 item 8) — read-only answers from the
  // SAME sources as the Buffet page (/api/fb/manager + /fb/manage).
  // AFTER channels (0c5) so «بوكينج متحصلة» stays a channel question,
  // and BEFORE availability (0d) and the old buffet_sales/low_stock
  // rules (14/15): «مبيعات البوفيه النهاردة» and «إيه اللي ناقص في
  // البوفيه؟» get the rich answer now. Rule 14/15 stay as fallback
  // for any buffet question this block misses. Money-action
  // imperatives («اعمل طلب», «سجل طلب») were already refused by
  // rule 0 — this block only refuses the remaining order verbs
  // («اطلب», «ضيف») that rule 0 does not know.
  {
    const fbWord = has('بوفيه', 'بوفية', 'بوفيهات', 'البوفيه');
    const stockWord = has('مخزن', 'مخزون', 'مخازن');
    const lowWord = has('ناقص', 'ناقصه', 'ناقصة', 'نواقص', 'خلص', 'خلصت', 'خلصان', 'منخفض', 'منخفضه', 'منخفضة', 'صفر', 'نشتري', 'قايمه الشراء', 'قائمة الشراء');
    const salesWord = has('مبيعات', 'بيع', 'ربح', 'ايراد', 'النهارده', 'اليوم', 'كام', 'دخل');
    const topWord =
      has('اكتر', 'أكتر', 'الأكثر', 'الاكثر', 'اعلي', 'أعلى', 'الأعلى') &&
      has('بتتباع', 'بيتباع', 'يتباع', 'مبيع', 'مبيعات', 'بيع');
    const invoiceWord = has('فاتوره', 'فاتورة', 'فواتير', 'طلبات', 'اوردر', 'اوردرات');
    const openWord = has('متحصل', 'متحصله', 'مفتوح', 'مفتوحه', 'مفتوحة', 'مفتوحين', 'غير محصل', 'لسه ما اتحصل');
    const recipeWord = has('وصفه', 'وصفة', 'وصفات', 'بيكسب', 'هامش');
    const itemWord = has('صنف', 'الصنف', 'اصناف', 'الاصناف');
    const staffWord = has('موظف', 'موظفين', 'موظفه', 'موظفة');
    // Action: an imperative to order / add / void a buffet order.
    // («اعمل طلب» / «سجل طلب» already hit rule 0 money_action.)
    if (
      !asksAbout &&
      !asksAboutAnywhere &&
      hasToken('اطلب', 'اطلبي', 'ضيف', 'ضيفي', 'اشطب', 'اشطبي', 'احذف', 'احذفي') &&
      (fbWord || invoiceWord || has('طلب', 'اوردر'))
    ) {
      return { intent: 'fb_action' };
    }
    // Staff accounts: «حسابات الموظفين في البوفيه إيه؟» / «الموظفين
    // عليهم كام بوفيه؟» — needs the buffet word (bare «حسابات
    // الموظفين» could be payroll, so it falls through).
    if (staffWord && fbWord) {
      return { intent: 'fb_staff_accounts' };
    }
    // Recipe cost / margin: needs a recipe or item word — bare
    // «تكلفة البوفيه كام؟» is today's cost, so it falls through to
    // the sales answer below, not here.
    if ((recipeWord || itemWord) && (fbWord || has('تكلفه', 'تكلفة'))) {
      return { intent: 'fb_recipe_cost' };
    }
    // Top sellers — before sales (it shares the «مبيعات» word):
    // «إيه أكتر حاجة بتتباع؟» / «أكتر صنف بيتباع في البوفيه؟».
    if (topWord) {
      return { intent: 'fb_top_sellers' };
    }
    // Open invoices — «الطلبات اللي لسه متحصلة كام؟» / «الفواتير
    // المفتوحة في البوفيه». (A BK number + «متحصلة» already hit
    // channel_collection in 0c5.) A company question («الفواتير
    // المفتوحة لشركة النيل في البوفيه؟») is a corporate question
    // (0c16 owns it) — the corpWord guard keeps it out of here. A
    // partner question («الشريك الأول في البوفيه عليه كام؟») is a
    // partner question (0c17 owns it) — the shareWord guard keeps
    // it out of here. A complaints question («فيه شكاوى مفتوحة في
    // البوفيه؟») is a complaints question (0c21 owns it) — the
    // complaintWord guard keeps it out of here.
    if ((fbWord || invoiceWord) && openWord && !corpWord && !shareWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && !purchWord && !dishWord) {
      return { intent: 'fb_open_invoices' };
    }
    // Low stock — buffet word or stock word + a low word. The only
    // stock the assistant ever reports is FB, so «إيه ناقص في
    // المخزن؟» is a buffet question too.
    if ((fbWord || stockWord) && lowWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      return { intent: 'fb_low_stock' };
    }
    // Today's sales — «مبيعات البوفيه النهاردة كام؟». A company
    // question («شركة النيل في البوفيه عليها كام؟») is a corporate
    // question (0c16 owns it) — the corpWord guard keeps it out. A
    // partner question («الشريك الأول في البوفيه عليه كام؟») is a
    // partner question (0c17 owns it) — the shareWord guard keeps
    // it out. A complaints question («شكاوى البوفيه عليها كام؟»)
    // is a complaints question (0c21 owns it) — the complaintWord
    // guard keeps it out.
    if (fbWord && salesWord && !monthCompareWord && !weekDigestWord && !corpWord && !shareWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      return { intent: 'fb_sales_today' };
    }
  }

  // 0c7. Price suggestions (wave-1 item 10, LAST wave-1 item) —
  // suggestion ONLY: the assistant never changes a price. AFTER
  // buffet (0c6) so «سعر البوفيه كام؟» stays a buffet question, and
  // BEFORE availability (0d), rule 6 booking_balance («كام» + room
  // number), rule 3 channel_receivable, and 0e alerts: «فيه غرف
  // سعرها غلط؟» carries سعر + غلط and is a price question, while a
  // bare «فيه حاجة غلط؟» (no سعر word) still falls through to
  // alerts. Order inside: weekend → channel compare → anomalies →
  // suggest. A price word + a currency word (دولار/يورو/صرف) with NO
  // room/type word is NOT a room-price question (FX belongs to wave
  // 3) — 0c7 skips it entirely.
  {
    const priceWord = has('سعر', 'أسعار', 'اسعار', 'تسعير', 'التسعير');
    // An audit question («مين غيّر سعر غرفة 101؟») asks WHO changed
    // the price — it is not a price suggestion (0c15 owns it). A
    // complaints question («الضيف اشتكى من سعر الغرفة 101») asks
    // about the complaint — it is not a price suggestion either
    // (0c21 owns it).
    if (priceWord && !reviewReplyWord && !auditWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && !purchWord && !dishWord) {
      const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
      const typeCode = resolvePriceTypeCode(rawQuestion);
      const currencyWord = has('دولار', 'يورو', 'عمله', 'عملة', 'صرف', 'usd', 'eur', 'جنيه استرليني');
      if (!currencyWord || roomMatch || typeCode) {
        const weekendWord = has('ويك', 'عطله', 'عطلة', 'نهايه الاسبوع', 'نهاية الأسبوع', 'نهاية الاسبوع', 'جمعه', 'الجمعة', 'سبت', 'السبت');
        const channelWordP = has('بوكينج', 'booking', 'اير بي', 'airbnb', 'ايربنب', 'قناه', 'قناة', 'قنوات');
        const compareWord = has('ارخص', 'أرخص', 'اغلى', 'أغلى', 'مقارنه', 'مقارنة', 'قارن', 'فرق', 'ولا');
        const oddWord = has('غلط', 'شاذ', 'شاذه', 'شاذة', 'غريب', 'غريبه', 'غريبة', 'مش مظبوط', 'مش طبيعي', 'مبالغ', 'اقل بكتير', 'أقل بكثير');
        const suggestWord = has('اقترح', 'اقترحلي', 'المناسب', 'مناسب', 'ايه السعر', 'كام السعر', 'سعر الليله', 'سعر الليلة', 'راس السنه', 'رأس السنة');
        const priceDate = resolvePriceDate(rawQuestion, formatDateISO());
        if (weekendWord) {
          return { intent: 'price_weekend' };
        }
        if (channelWordP && compareWord) {
          return { intent: 'price_channel_compare', priceTypeCode: typeCode, priceDate: priceDate?.iso };
        }
        if (oddWord) {
          return { intent: 'price_anomalies' };
        }
        if (suggestWord || roomMatch || typeCode || priceDate) {
          return {
            intent: 'price_suggest',
            roomNumber: roomMatch?.[1],
            priceTypeCode: typeCode,
            priceDate: priceDate?.iso
          };
        }
        // Any other price question («سعر الغرفة كام؟») still gets the
        // per-type table for tonight — it IS a price question.
        return { intent: 'price_suggest' };
      }
    }
  }

  // 0c8. Deeper money (wave-2 item 1) — read-only answers from the
  // SAME sources as the GL page. AFTER price (0c7) so «سعر» questions
  // stay price questions, and BEFORE availability (0d) and the old
  // money rules below: «كسبنا كام الشهر ده؟» (rule 5) and «مصروفات
  // الشهر» (rule 16) and «إيراد اليوم» (rule 17) keep their existing
  // answers — this block only catches the DEEPER phrasings (detail /
  // revenue+expense together / cash flow in-out / biggest expense /
  // supplier payables / profit distribution). Only this month and
  // last month are supported: a NAMED month («ديسمبر»، «2026-11»)
  // is deliberately NOT routed here, so the assistant never answers
  // a named month with this month's numbers — it falls through and
  // says it does not understand instead of giving a wrong figure.
  {
    const namedMonth =
      /يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يوليو|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر|20\d{2}-\d{2}/.test(q);
    // monthCompareWord guard: «قارن إيرادات الشهر ده بالشهر اللي
    // فات» and «أعلى إيراد في شهر؟» are month comparisons (0c30),
    // not this month's P&L — the (revenueWord && monthWord) trigger
    // would otherwise steal them. weekDigestWord guard: «إيرادات
    // ومصروفات الأسبوع ده» and «أكبر مصروف الأسبوع ده» are a weekly
    // digest (0c32), not this month's P&L — the (revenueWord &&
    // expenseWord) trigger would otherwise answer with this month's
    // numbers.
    if (!namedMonth && !monthCompareWord && !cashFlowForecastWord && !weekDigestWord) {
      const moneyWord = has('فلوس', 'نقود', 'كاش', 'نقدي', 'نقد');
      const profitWord = has('ربح', 'ارباح', 'الأرباح', 'كسبنا', 'صافي');
      const revenueWord = has('ايراد', 'ايرادات', 'الإيرادات', 'دخل');
      const expenseWord = has('مصروف', 'مصروفات', 'مصاريف', 'صرفنا');
      const detailWord = has('تفصيل', 'بالتفصيل', 'تفصيلي', 'تفاصيل');
      const supplierWord = has('مورد', 'موردين', 'الموردين');
      const distWord = has('توزيع', 'توزيعات');
      const flowWord = has('داخل', 'داخله', 'الداخله', 'خارج', 'خارجه', 'الخارجه', 'تدفق');
      const topWord = has('اكبر', 'أكبر', 'اعلي', 'أعلى');
      const monthWord = has('الشهر', 'شهر');
      const todayWord = has('النهارده', 'اليوم', 'النهاردة');
      const lastMonthWord = has(
        'الشهر اللي فات', 'الشهر الماضي', 'الشهر الفائت', 'الشهر اللى فات', 'الشهر السابق'
      );
      const period: 'today' | 'month' | 'last_month' = lastMonthWord
        ? 'last_month'
        : todayWord
          ? 'today'
          : 'month';
      // Profit distribution — «توزيعات الأرباح وصلت لفين؟». A
      // partner-share question («توزيع الأرباح الشهر ده عامل
      // إزاي؟») is owned by 0c17 — the shareWord guard keeps it
      // out of here.
      if (distWord && profitWord && !shareWord) {
        return { intent: 'money_profit_distribution' };
      }
      // Supplier payables — «علينا كام للموردين؟». A purchasing
      // question («أرخص مورد للسكر؟») is owned by 0c28 — the
      // purchWord guard keeps it out of here (detectPurchIntent
      // returns null for «علينا كام للموردين؟», so the guard never
      // blocks the real payables question).
      if (supplierWord && has('علينا', 'كام', 'كم', 'مستحق', 'مديون', 'دين') && !purchWord && !dishWord) {
        return { intent: 'money_payables' };
      }
      // Cash flow — «الفلوس الداخلة والخارجة النهاردة/الشهر ده؟».
      if (flowWord && (moneyWord || has('خزن', 'خزينه', 'الخزنه'))) {
        return { intent: 'money_cash_flow', moneyPeriod: period };
      }
      // Top expense — «أكبر مصروف الشهر ده إيه؟» (month only: a
      // TODAY question must fall through to the old rules).
      if (topWord && expenseWord && period !== 'today') {
        return { intent: 'money_top_expense', moneyPeriod: period };
      }
      // P&L detail — «إيرادات الشهر ده كام؟ ومصروفاته؟» / «كسبنا كام
      // الشهر ده بالتفصيل؟» / «إيراد الشهر ده كام؟» (month only:
      // «كم إيراد اليوم ومصروف اليوم؟» must stay revenue_today —
      // never answer a today question with month numbers).
      if (
        period !== 'today' &&
        ((detailWord && (profitWord || revenueWord || expenseWord)) ||
          (revenueWord && expenseWord) ||
          (revenueWord && monthWord))
      ) {
        return { intent: 'money_pnl_detail', moneyPeriod: period };
      }
    }
  }


  // 0c10. Forecasting & offers (wave-2 item 3) — occupancy forecast
  // / empty nights / peak demand / offer suggestion. AFTER price
  // (0c7) so «نرفع الأسعار في عطلة نهاية الأسبوع؟» stays
  // price_weekend, and AFTER deeper money (0c8) so «الفلوس الداخلة
  // والخارجة» stays cash flow. BEFORE availability (0d) and the old
  // occupancy rule (19): «إيه الإشغال المتوقع الأسبوع الجاي؟» carries
  // «إشغال» and would otherwise fall to plain occupancy, and «فيه
  // ليالي فاضية الأسبوع الجاي؟» carries «فاضية» and would otherwise
  // fall to plain availability. The triggers are narrow on purpose:
  // - a forecast word («متوقع»/«توقع»/«تنبؤ») + an occupancy word, or
  //   an occupancy word + a RANGE word («الأسبوع الجاي»/«الأيام
  //   الجاية») — so «إيه الإشغال النهاردة؟» (today, no range, no
  //   forecast word) still falls through to rule 19 occupancy;
  // - empty nights need the range word too, so «هل فيه غرف فاضية
  //   يوم 20؟» (a single named date) and bare «هل فيه غرف فاضية؟»
  //   still fall through to 0d availability;
  // - «عرض» is matched as a WORD (boundary regex), not a substring —
  //   plain has('عرض') would also match «اعرض» («اعرض لي
  //   الحجوزات»). Same for the peak-demand word «الطلب» («اطلب»
  //   must not trigger it).
  {
    const forecastWord = has('متوقع', 'توقع', 'توقعات', 'تنبو', 'تنبؤ', 'تتنبا', 'تتنبأ');
    const occWord = has('اشغال', 'إشغال');
    const rangeWord = has(
      'الاسبوع الجاي', 'الأسبوع الجاي', 'الاسبوع القادم', 'الأسبوع القادم',
      'الايام الجايه', 'الأيام الجاية', 'الايام الجاية', 'الأيام الجايه',
      'الشهر الجاي', 'الشهر القادم', 'الاسبوع ده', 'الأسبوع ده', 'الاسبوع دا'
    );
    const emptyWord = has('فاضي', 'فاضيه', 'فاضية', 'فاضيين', 'خاليه', 'خالية');
    // «عرض»/«خصم» as a real word: «اعرض» must not match.
    const offerWord = /(?:^|[\s؟?و])(عروض|عرض|خصم|تخفيضات|تخفيض)(?:[\s؟?]|$)/.test(q);
    // Peak demand: «الطلب» as a real word («اطلب» must not match) +
    // a high-demand word.
    const peakWord =
      /(?:^|[\s؟?و])(الطلب|طلب)(?:[\s؟?]|$)/.test(q) &&
      has('عالي', 'عالى', 'مرتفع', 'قوي', 'ذروه', 'ذروة', 'موسم', 'زحمه', 'زحمة');
    const weekWord = has('الاسبوع', 'الأسبوع', 'الايام', 'الأيام');
    // Offer — «اقترح عرض لليالي الفاضية» — needs an offer word +
    // an empty/range/forecast/week context.
    if (offerWord && (emptyWord || rangeWord || forecastWord || weekWord)) {
      return { intent: 'forecast_offer' };
    }
    // Peak — «إمتى الطلب هيكون عالي؟».
    if (peakWord) {
      return { intent: 'forecast_peak' };
    }
    // Empty nights — «فيه ليالي فاضية الأسبوع الجاي؟».
    if (emptyWord && rangeWord) {
      return { intent: 'forecast_empty_nights' };
    }
    // Occupancy forecast — «إيه الإشغال المتوقع الأسبوع الجاي؟».
    // Guarded out when the question is really about CASH («الفلوس
    // المتوقعة من الإشغال الأسبوع الجاي؟» → 0c31 cash-flow forecast)
    // and when it is really about the CURRENT week («إشغال الأسبوع
    // ده» → 0c32 weekly digest — the same (occWord && rangeWord)
    // trigger would otherwise answer with a forecast).
    if (((forecastWord && occWord) || (occWord && rangeWord)) && !cashFlowForecastWord && !weekDigestWord) {
      return { intent: 'forecast_occupancy' };
    }
  }

  // 0c11. Natural-language search (wave-2 item 4) — find things by
  // name/number/keyword from the SAME live sources as the top-bar
  // global search (GET /api/search): guests, bookings, invoices, a
  // room's bookings, guest notes, employees. AFTER folio (0c9) so
  // «فين فاتورة رقم BK-…؟» keeps its folio explanation, and AFTER
  // forecast (0c10) so «اعرض لي الحجوزات» (the «اعرض» verb) never
  // lands here. BEFORE availability (0d) so «إيه حجوزات الغرفة 101؟»
  // is a search of THAT room's bookings, not an availability check.
  // The search verb «دور» is a word-boundary match followed by
  // على/عن/لي or a guest word — plain has('دور') would also match the
  // noun in «دور الموظف» (the employee's role). A money word keeps a
  // room question in rule 6 booking_balance, and an availability
  // word / date hint keeps it in 0d availability.
  {
    const bkMatch11 = rawQuestion.match(BK_RE);
    const invMatch11 = rawQuestion.match(/INV-\d{4}-\d{4}/i);
    const roomMatch11 =
      q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    const bookingsWord = has('حجز', 'حجوزات');
    const moneyWord = has('عليه', 'عليها', 'كام', 'كم', 'رصيد', 'مستحق', 'فاتوره', 'فاتورة', 'دفع', 'دفعه', 'دفعة');
    // Booking / invoice by number — «فين فاتورة رقم BK-2026-0001؟»
    // was already handled by folio (0c9) when it carries a folio word;
    // a bare number question lands here. But a BK number WITH a money
    // word («حجز BK-2026-0001 كم عليه؟») is a BALANCE question — it
    // stays in rule 6 booking_balance, which answers the official due
    // and the pending-as-paid due, not a search card. And a BK number
    // with a what-changed word («إيه اللي اتغير في الحجز BK-…؟») is
    // an audit question (0c15 owns it), not a search card.
    if (bkMatch11 && !moneyWord && !reviewReplyWord && !auditWord && !docWord && !prepWord && !birthdayWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      return { intent: 'search_booking', bookingNumber: bkMatch11[0].toUpperCase() };
    }
    if (invMatch11 && !reviewReplyWord) {
      return { intent: 'search_booking', invoiceNumber: invMatch11[0].toUpperCase() };
    }
    // A room's bookings — «إيه حجوزات الغرفة 101؟» — but NOT when a
    // money word is present («حجز غرفة 101 عليه كام؟» is rule 6) and
    // NOT when it is an availability question («حجز غرفة 101 متاح
    // يوم 20؟» is 0d) and NOT when it is an audit question («إيه
    // اللي اتغير في حجز غرفة 101؟» is 0c15).
    const availWord11 = has('متاح', 'متاحه', 'متاحة', 'فاضي', 'فاضيه', 'فاضية', 'شاغر', 'شاغره', 'متوفر', 'متوفره', 'متوفرة');
    const dateHint11 =
      /يوم|بكر[ةه]|بكره|النهارد[ةه]|غد[اأ]|شهر|\d{1,2}\s*[/-]\s*\d{1,2}/.test(q) ||
      has('الجمعة', 'الجمعه', 'السبت', 'الأحد', 'الاحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس');
    if (roomMatch11 && bookingsWord && !moneyWord && !availWord11 && !dateHint11 && !auditWord && !birthdayWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && !roomPhotosWord) {
      return { intent: 'search_room', roomNumber: roomMatch11[1] };
    }
    // Guest notes by keyword — «دوّر على كلمة عسل في ملاحظات الضيوف».
    // A maintenance question is not a notes search: «إيه طلبات
    // الصيانة؟» is the ops maintenance summary (0c12 owns it) —
    // unless it explicitly asks about notes («… في ملاحظات
    // الضيوف») or carries a search verb.
    const notesWord = has('ملاحظات', 'ملاحظه', 'شكاوي', 'شكوى', 'طلبات');
    const notesSearchVerb =
      /(?:^|[\s؟?و])(?:ت|ي)?(دور|ابحث|بحث|لاقي|اوجد|فتش)(?:\s+(علي|عن|لي|لل|ضيف|نزيل|عميل|الضيف|النزيل|العميل))/.test(q);
    const maintWithoutNotes = has('صيانه') && !has('ملاحظات', 'ملاحظه') && !notesSearchVerb;
    if (notesWord && !maintWithoutNotes && !reviewReplyWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && !purchWord && !dishWord) {
      const keyword = extractNotesKeyword(rawQuestion);
      if (keyword) {
        return { intent: 'search_notes', searchQuery: keyword };
      }
    }
    // Employees by name — «مين الموظف اللي اسمه مصطفى؟». Job words
    // are stopped too, so «موظف الاستقبال مين؟» (a role question)
    // never searches for a person called «الاستقبال».
    const employeeWord = has('موظف', 'موظفين', 'موظفه');
    if (employeeWord && !hrWord) {
      const name = extractGuestName(rawQuestion, [
        ...SEARCH_STOP_WORDS,
        'استقبال', 'الاستقبال', 'محاسب', 'المحاسب', 'مدير', 'المدير',
        'شيف', 'الشيف', 'نظافه', 'النظافه', 'صيانه', 'الصيانه', 'امن', 'الامن'
      ]);
      if (name) {
        return { intent: 'search_employee', searchQuery: name };
      }
    }
    // Guests by name / phone — «دوّر على أحمد». The verb (optionally
    // with a ت/ي prefix: «تدوّر») must be followed by على/عن/لي or a
    // guest word, so «دور الموظف» and «إيه دور موظف الاستقبال؟»
    // never search.
    const searchVerb =
      /(?:^|[\s؟?و])(?:ت|ي)?(دور|ابحث|بحث|لاقي|اوجد|فتش)(?:\s+(علي|عن|لي|لل|ضيف|نزيل|عميل|الضيف|النزيل|العميل))/.test(q);
    if (searchVerb && !corpWord && !shareWord && !docWord && !prepWord && !birthdayWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && !purchWord && !dishWord) {
      const name = extractGuestName(rawQuestion, SEARCH_STOP_WORDS);
      if (name) {
        return { intent: 'search_guest', searchQuery: name };
      }
    }
  }

  // 0c12. Smart operations (wave-2 item 5) — night-audit readiness,
  // repeated (preventive) maintenance, housekeeping leaderboard, lost &
  // found. AFTER search (0c11) so «موظف الصيانة مين؟» stays an
  // employee search and «دوّر على مفقود» stays a guest search, and
  // BEFORE availability (0d) so «فيه مفقودات في غرفة 101؟» is a
  // lost-found question, not an availability check. The leaderboard
  // here is period-aware (day/week/month) — the existing
  // `hk_points_leader` (0c, word «نقاط») only ever shows today, so
  // «مين الأول في النقاط؟» keeps its existing answer and «مين الأول
  // في النظافة؟» / «لوحة صدارة النظافة» land here.
  {
    const roomMatch12 =
      q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    // Night audit — «التدقيق الليلي جاهز يتقفل؟» / «نقفل اليوم؟» /
    // «إغلاق اليوم» / «إيه اللي ناقص عشان نقفل اليوم؟». Imperatives
    // («اقفل التدقيق الليلي») were already refused by 0c0c above.
    const auditWord =
      (has('تدقيق') && has('ليلي')) ||
      ((has('قفل') || has('اغلاق', 'إغلاق')) && has('اليوم', 'النهارده', 'النهاردة'));
    if (auditWord) {
      return { intent: 'ops_night_audit' };
    }
    // Repeated (preventive) maintenance — «إيه الصيانة المتكررة
    // المستحقة؟» / «فيه صيانة متأخرة؟» / «إيه طلبات الصيانة؟» /
    // «صيانة غرفة 302». «موظف الصيانة مين؟» never reaches here (0c11
    // employee search runs first, and it carries no maintenance
    // context word below). A work-order TRIAGE question («إيه طلبات
    // الصيانة المفتوحة؟» / «أقدم طلب صيانة؟») is owned by 0c25 —
    // the workWord guard keeps it out of here.
    const maintWord = has('صيانه', 'صيانة');
    const maintCtx = has(
      'مستحق', 'مستحقه', 'متاخر', 'متأخر', 'متأخره', 'مفتوح', 'مفتوحه',
      'دوري', 'دوريه', 'متكرر', 'متكرره', 'وقائي', 'وقائيه', 'طلبات',
      'اعطال', 'أعطال', 'ايه', 'فيه', 'هل', 'كام', 'كم'
    );
    if (maintWord && (maintCtx || roomMatch12) && !workWord) {
      return { intent: 'ops_maintenance', roomNumber: roomMatch12?.[1] };
    }
    // Housekeeping leaderboard — «مين الأول في النظافة؟» / «لوحة
    // صدارة النظافة» / «ترتيب النظافة الأسبوع ده؟». Period from the
    // question: week («الأسبوع») / month («الشهر») / day (default).
    // «مين الأول في النقاط؟» never reaches here — 0c fires first.
    const boardWord =
      (has('صداره', 'صدارة') && has('نظاف', 'تنظيف', 'نقاط')) ||
      (has('ترتيب') && has('نظاف', 'تنظيف')) ||
      (has('الاول', 'الأول') && has('نظاف', 'تنظيف'));
    if (boardWord) {
      const period: OpsPeriod = has('الاسبوع', 'الأسبوع')
        ? 'week'
        : has('الشهر')
          ? 'month'
          : 'day';
      return { intent: 'ops_leaderboard', opsPeriod: period };
    }
    // Lost & found — «فيه مفقودات؟» / «إيه المفقودات اللي لسه عندنا؟»
    // / «فيه حاجات ضايعة؟». Status slice: returned («اتسلمت») /
    // disposed («اتلفت») / held (default overview).
    const lostWord = has('مفقود', 'مفقودات', 'ضايع', 'ضايعه', 'ضايعة', 'ضايعين');
    // A documents question («إيه المستندات المفقودة؟») is owned
    // by 0c18 — the docWord guard keeps it out of here. A
    // complaints question («إيه الشكاوى المفقودة؟») is owned by
    // 0c21 — the complaintWord guard keeps it out of here.
    if (lostWord && !docWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      const lostStatus: OpsLostFilter = has('اتسلم', 'اتسلمت', 'مستلمه', 'مستلمة', 'استلم')
        ? 'RETURNED'
        : has('اتلف', 'أتلف', 'اتلفت', 'اتلفت')
          ? 'DISPOSED'
          : null;
      return { intent: 'ops_lost_found', opsLostStatus: lostStatus };
    }
  }

  // 0c13. Foreign-guest + review reply drafts (wave-2 item 6) —
  // DRAFTS ONLY, never sent or published. AFTER ops (0c12) and BEFORE
  // availability (0d): a reply question names a room («ضيف غرفة
  // 202») but is a draft, not an availability check. The 0c0/0c9/0c7/
  // 0c11 guards above (reviewReplyWord) keep a quoted review text
  // from being stolen by WhatsApp / folio / price / search.
  // - «جهّز رد بالإنجليزي على رسالة إيلينا» → rr_foreign_reply (en)
  // - «جهّز رسالة وداع بالإنجليزي لضيف غرفة 202» → rr_farewell
  // - «رد على تقييم سلبي: الغرفة كانت وسخة» → rr_review_negative
  //   (the text + rating come FROM the question — there are no review
  //   records in the system, so nothing is invented)
  // - «رد على تقييم إيجابي» → rr_review_positive
  // - «رد على تقييم» (no sentiment word) → rr_review, which asks
  //   for the sentiment + text.
  // Language: an explicit English/French word wins; otherwise the
  // guest's language (foreign → English, Egyptian → Arabic); review
  // replies default to Arabic unless the question names a language.
  {
    const reviewWord = has('تقييم', 'تقييمات', 'ريفيو', 'review');
    // Token-based (same مورد fix as reviewReplyWord above): the old
    // boundary regex matched the و+رد inside «مورد», stealing every
    // supplier question («أرخص مورد للسكر؟» → rr_foreign_reply).
    const replyWord =
      tokens.some((t) => t === 'رد' || t === 'الرد' || t === 'ردود' || t === 'اجب') ||
      (tokens.includes('ورد') && has('رسال'));
    const farewellWord = has('وداع', 'وداعا', 'وداعًا', 'توديع');
    if ((reviewWord && !hrWord) || replyWord || farewellWord) {
      const englishWord = has('انجليزي', 'إنجليزي', 'english');
      const frenchWord = has('فرنسي', 'فرنساوي', 'فرانساوي', 'french');
      const rrLanguage: ReviewReplyLanguage | undefined = frenchWord
        ? 'fr'
        : englishWord
          ? 'en'
          : undefined;
      const roomMatch13 =
        q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
      const guestWord13 = has('ضيف', 'نزيل', 'عميل', 'اجنبي', 'الأجنبي', 'اجنبيه', 'الأجنبيه');
      // The name comes from the part BEFORE any ':' or quote — a
      // quoted review text («الغرفة كانت وسخة») must never leak
      // words into the guest name.
      const nameSource = rawQuestion.split(/[:«"]/)[0];
      const guestQuery = extractGuestName(nameSource, REVIEW_STOP_WORDS);
      const reviewText = extractReviewText(rawQuestion);
      const reviewRating = extractReviewRating(rawQuestion);
      const target = guestWord13 || roomMatch13 || guestQuery;
      if (reviewWord) {
        const negativeWord = has('سلبي', 'سلبية', 'سلبيه', 'سيئ', 'سيء', 'وحش', 'غاضب', 'زعلان', 'مستاء');
        const positiveWord = has('ايجابي', 'إيجابي', 'ايجابيه', 'إيجابية', 'ممتاز', 'رائع', 'جميل', 'مبهر', 'مدهش', 'حلو');
        if (negativeWord) {
          return { intent: 'rr_review_negative', rrLanguage, reviewText, reviewRating, guestQuery, roomNumber: roomMatch13?.[1] };
        }
        if (positiveWord) {
          return { intent: 'rr_review_positive', rrLanguage, reviewText, reviewRating, guestQuery, roomNumber: roomMatch13?.[1] };
        }
        return { intent: 'rr_review', rrLanguage, reviewText, reviewRating, guestQuery, roomNumber: roomMatch13?.[1] };
      }
      if (farewellWord && target) {
        return { intent: 'rr_farewell', rrLanguage, reviewText, reviewRating, guestQuery, roomNumber: roomMatch13?.[1] };
      }
      if (replyWord && (has('رسال', 'رسالة', 'رساله') || target || englishWord || frenchWord)) {
        return { intent: 'rr_foreign_reply', rrLanguage, reviewText, reviewRating, guestQuery, roomNumber: roomMatch13?.[1] };
      }
    }
  }

  // 0c14. Pending-approvals triage (wave-3 item 2) — READ-ONLY.
  // AFTER review replies (0c13) and BEFORE availability (0d), and
  // after rule 0, so an approval imperative («اعتمد الموافقة دي»)
  // is already refused as money_action before it can reach the
  // detail intent. The generic «إيه الموافقات؟» (no «معلقة» /
  // «أهم» / «من مين» / APR number) does NOT match here and still
  // falls through to the existing `approvals_pending` intent
  // (rule 9) unchanged.
  // - «إيه الموافقات المعلقة؟» → appr_list
  // - «إيه أهم موافقة معلقة؟» → appr_urgent
  // - «الموافقات المعلقة من مين؟» → appr_by_requester
  // - «الموافقة APR-2026-0001 دي بتاعت إيه؟» → appr_detail
  {
    const appr = detectApprovalsTriageIntent(q, rawQuestion);
    if (appr) {
      return { intent: appr.intent, approvalNumber: appr.approvalNumber };
    }
  }

  // 0c15. Audit-log questions (wave-3 item 3) — READ-ONLY answers
  // from the same live source as the Audit Log page (`audit_logs`).
  // AFTER triage (0c14) and BEFORE availability (0d). The detection
  // was already computed up top as `auditDetected` (it also guards
  // the 0c7 price block and the 0c11 search block, so «مين غيّر سعر
  // غرفة 101؟» never becomes a price suggestion and «إيه اللي اتغير
  // في الحجز BK-2026-0001؟» never becomes a search card). The
  // generic «إيه الموافقات؟» never matches here and still falls
  // through to `approvals_pending` (rule 9); «التدقيق الليلي جاهز
  // يتقفل؟» never matches here («تدقيق ليلي» is not an audit-log
  // word) and still reaches `ops_night_audit` (0c12).
  // - «مين عمل إيه النهاردة؟» → audit_today
  // - «إيه اللي اتغير في الحجز BK-2026-0001؟» → audit_booking_history
  // - «مين غيّر سعر غرفة 101؟» → audit_price_change
  // - «مين دخل على النظام امبارح؟» → audit_logins
  // - «فيه حد رفض موافقة النهاردة؟» → audit_approval_decisions
  {
    if (auditDetected) {
      return {
        intent: auditDetected.intent,
        auditBookingNumber: auditDetected.bookingNumber,
        auditRoomNumber: auditDetected.roomNumber,
        auditDateOffset: auditDetected.dateOffset,
        auditDecisionFilter: auditDetected.decisionFilter
      };
    }
  }

  // 0c16. Corporate balances (wave-3 item 4) — READ-ONLY answers
  // from the same live sources as the booking card / folio (folio
  // totals + payment rows of the company's linked bookings). AFTER
  // audit (0c15) and BEFORE availability (0d). The detection was
  // already computed up top as `corpDetected` (it also guards the
  // 0c6 buffet-sales branch, the 0c9 folio block and the 0c11 search
  // block, so «اشرح فاتورة شركة النيل» never becomes a folio
  // explanation and «دوّر على شركة النيل» never becomes a guest
  // search). The generic «إيه الشركات؟» (a company word with no
  // balance word) does NOT match here and falls through to unknown
  // — the assistant asks what the user wants to know about the
  // company instead of guessing a balance.
  // - «شركة النيل عليها كام؟» → corp_balance
  // - «إيه أرصدة الشركات؟» → corp_all
  // - «شركة النيل دفعت كام الشهر ده؟» → corp_paid (this month;
  //   «الشهر اللي فات» → last month, «النهاردة» → today)
  {
    if (corpDetected) {
      return {
        intent: corpDetected.intent,
        corpQuery: corpDetected.query,
        corpPeriod: corpDetected.period
      };
    }
  }

  // 0c17. Partner profit shares (wave-3 item 5) — READ-ONLY answers
  // from the same live sources as the Profit Distribution page
  // (partners + distributions + withdrawals + the 2305 ledger).
  // AFTER corporate (0c16) and BEFORE availability (0d). The
  // detection was already computed up top as `shareDetected` (it
  // also guards the 0c8 deeper-money profit-distribution branch,
  // the 0c9 folio block and the 0c11 search block, so «نصيب الشريك
  // الأول كام؟» never becomes a folio explanation and «دوّر على
  // الشريك الأول» never becomes a guest search). The deeper-money
  // «توزيعات الأرباح وصلت لفين؟» is deliberately NOT caught here
  // and stays `money_profit_distribution`.
  // - «نصيب الشريك الأول كام؟» → share_partner
  // - «توزيع الأرباح الشهر ده عامل إزاي؟» → share_status (the
  //   period word routes the question; the answer always shows the
  //   latest distributions with their periods named. «إيه
  //   التوزيعات المعلقة؟» → pending only; a PD-… number → that
  //   distribution)
  // - «الشريك الأول سحب كام الشهر ده؟» → share_withdrawals (this
  //   month; «الشهر اللي فات» → last month, «النهاردة» → today,
  //   no period → all time)
  {
    if (shareDetected) {
      return {
        intent: shareDetected.intent,
        shareQuery: shareDetected.query,
        sharePeriod: shareDetected.period,
        shareStatusFilter: shareDetected.statusFilter,
        shareDistributionNumber: shareDetected.distributionNumber
      };
    }
  }

  // 0c18. Guest documents (wave-3 item 6) — READ-ONLY answers
  // from the same live sources as the Guests page / OCR page
  // (ocr_documents + active stays). AFTER partner shares (0c17)
  // and BEFORE availability (0d). The detection was already
  // computed up top as `docDetected` (it also guards the 0c2
  // housekeeping room-status / ready-rooms branches, the 0c9 folio
  // block, the 0c11 search block, the 0c12 lost-found branch and
  // the generic pending / low-stock rules, so «إيه حالة مستندات
  // غرفة 101؟» never becomes a housekeeping room status and «فيه
  // مستندات معلّقة للمراجعة؟» never becomes the approvals-pending
  // list). The assistant never asks for a document and never
  // changes a document's state.
  // - «مين من الضيوف ناقصه مستندات؟» → docs_missing (current
  //   guests missing a front / back / passport / marriage
  //   certificate, pending scans shown separately)
  // - «الضيف في غرفة 101 ناقصه إيه؟» → docs_guest (one guest by
  //   room, booking number or name)
  // - «فيه مستندات معلّقة للمراجعة؟» → docs_pending (the OCR
  //   review queue, oldest first, unlinked drafts included)
  // A complaints question («الضيف اشتكى إن مستنداته ناقصة») is
  // owned by 0c21 — the complaintWord guard keeps it out of here.
  {
    if (docDetected && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord) {
      return {
        intent: docDetected.intent,
        docQuery: docDetected.query,
        docRoomNumber: docDetected.roomNumber,
        docBookingNumber: docDetected.bookingNumber
      };
    }
  }

  // 0c19. Pre-arrival preparation (wave-3 item 7) — READ-ONLY
  // answers from the same live sources as the front-desk board
  // (CONFIRMED stays + rooms.hk_status + open housekeeping tasks +
  // document slots + the booking financial summary). AFTER guest
  // documents (0c18) and BEFORE availability (0d). The detection
  // was already computed up top as `prepDetected` (it also guards
  // the 0c2 housekeeping room-status / ready-rooms branches, the
  // 0c11 search block and the generic pending / low-stock rules,
  // so «غرفة 202 جاهزة لبكره؟» never becomes a housekeeping room
  // status and «إيه اللي ناقص لوصول بكره؟» never becomes the
  // stock list). A bare «مين جاي؟» (no future date) is NOT prep
  // — rule 18 owns today's arrivals. The welcome / pre-arrival
  // MESSAGE draft already exists (wave-1 item 9, 0c0 WhatsApp) —
  // this track adds no second draft system; it only routes
  // «رسالة تأكيد وصول» to the pre_arrival template there.
  // - «مين جاي بكره؟» → arrivals_tomorrow (tomorrow, the day
  //   after, or a named date — the dispatch resolves the date)
  // - «الضيف ده محتاج إيه قبل ما ييجي؟» → prep_guest (one
  //   guest's checklist by room, booking number or name)
  {
    if (prepDetected && !policeWord && !laundryWord && !tourWord && !workWord) {
      return {
        intent: prepDetected.intent,
        prepQuery: prepDetected.query,
        prepRoomNumber: prepDetected.roomNumber,
        prepBookingNumber: prepDetected.bookingNumber
      };
    }
  }

  // 0c20. Guest birthdays (wave-3 item 8) — READ-ONLY answers
  // from the live guest files (`guests.date_of_birth`) joined to
  // the live stays. AFTER pre-arrival (0c19) and BEFORE
  // availability (0d). The detection was already computed up top
  // as `birthdayDetected` (it also guards the 0c0 WhatsApp block
  // — «عيد ميلاد» is a strong draft word there — and the 0c11
  // search block, so «دوّر على خالد عيد ميلاده امتى؟» never
  // becomes a guest search). Day + month only — the birth year
  // is never shown. Employee birthdays are HR data, out of scope.
  // - «مين عيد ميلاده النهاردة؟» → birthdays_today (current
  //   guests: checked-in + arriving today)
  // - «مين عيد ميلاده امبارح؟» → birthdays_yesterday
  // - «مين عيد ميلاده الأسبوع ده؟» → birthdays_week (today..+6;
  //   «الأسبوع الجاي» = +7..+13)
  // - «الضيف في غرفة 101 عيد ميلاده امتى؟» → birthday_guest (one
  //   guest by room, booking number or name)
  {
    if (birthdayDetected) {
      return {
        intent: birthdayDetected.intent,
        birthdayQuery: birthdayDetected.query,
        birthdayRoomNumber: birthdayDetected.roomNumber,
        birthdayBookingNumber: birthdayDetected.bookingNumber,
        birthdayNextWeek: birthdayDetected.nextWeek
      };
    }
  }

  // 0c21. Open complaints (wave-3 item 9) — READ-ONLY answers
  // from the live guest notes (`guest_notes` note_type =
  // 'COMPLAINT'). AFTER birthdays (0c20) and BEFORE availability
  // (0d). The detection was already computed up top as
  // `complaintDetected` (it also guards the 0c2 housekeeping
  // room-status / ready-rooms branches, the 0c6 buffet branches,
  // the 0c7 price block, the 0c9 folio block, the 0c11 search
  // block, the 0c12 lost-found branch, the 0c18 documents block,
  // the 0d2 guest-CRM block and the generic pending / low-stock
  // rules, so «فيه شكاوى مفتوحة في البوفيه؟» never becomes a
  // buffet open-invoices question and «شكوى الغرفة 101 دي إيه؟»
  // never becomes a housekeeping room status). There is NO
  // standalone complaints system — a complaint is a guest note,
  // and the CRM already shows one guest's open complaints; this
  // is the hotel-wide list + one guest's detail + today's list.
  // - «فيه شكاوى مفتوحة؟» → complaints_open (oldest first)
  // - «مين اشتكى النهاردة؟» → complaints_today
  // - «مين اشتكى امبارح؟» → complaints_yesterday
  // - «شكوى الغرفة 101 دي إيه؟» → complaint_guest (one guest by
  //   room, booking number or name; open first, resolved as history)
  {
    if (complaintDetected) {
      return {
        intent: complaintDetected.intent,
        complaintQuery: complaintDetected.query,
        complaintRoomNumber: complaintDetected.roomNumber,
        complaintBookingNumber: complaintDetected.bookingNumber
      };
    }
  }

  // 0c22. Foreign-guest police registry (wave-3 item 10) —
  // READ-ONLY answers from the live guest files (`guests.
  // nationality` / `document_type` / `date_of_birth`) joined to
  // the live stays + the passport scans in `ocr_documents`.
  // AFTER open complaints (0c21) and BEFORE availability (0d).
  // The detection was already computed up top as
  // `policeDetected` (it also guards the 0c2 housekeeping
  // room-status / ready-rooms branches, the 0c6 buffet branches,
  // the 0c7 price block, the 0c9 folio block, the 0c11 search
  // block, the 0c12 lost-found branch, the 0c18 documents block,
  // the 0c19 pre-arrival block, the 0d2 guest-CRM block and the
  // generic pending / low-stock rules, so «الضيف الأجنبي في غرفة
  // 101 متسجل؟» never becomes a guest-CRM card and «إيه اللي
  // ناقص للتسجيل؟» never becomes the stock list). There is NO
  // police registry in the system — no registration-status field
  // anywhere — so the answers are REGISTRATION READINESS
  // (approved passport scan on file + nationality + date of
  // birth recorded), and every answer says the actual filing
  // happens in the police register outside the system.
  // - «مين من الأجانب لسه متسجلش في الشرطة؟» → police_unregistered
  //   (current foreign guests, not-ready first)
  // - «الضيف الأجنبي في غرفة 101 متسجل؟» → police_guest (one
  //   guest by room, booking number or name; an Egyptian guest
  //   answers «مصري — لا يحتاج تسجيل شرطة»)
  // - «إيه اللي ناقص للتسجيل؟» → police_missing (hotel-wide
  //   missing items with counts)
  {
    if (policeDetected) {
      return {
        intent: policeDetected.intent,
        policeQuery: policeDetected.query,
        policeRoomNumber: policeDetected.roomNumber,
        policeBookingNumber: policeDetected.bookingNumber
      };
    }
  }

  // 0c23. Laundry status (wave-3 item 11) — READ-ONLY answers
  // from the live laundry orders (`laundry_orders` +
  // `laundry_order_items` + the price list `laundry_services`).
  // AFTER police registry (0c22) and BEFORE availability (0d).
  // The detection was already computed up top as
  // `laundryDetected` (it also guards the 0c2 housekeeping
  // room-status / ready-rooms branches, the 0c6 buffet branches,
  // the 0c7 price block, the 0c9 folio block, the 0c11 search
  // block, the 0c12 lost-found branch, the 0c18 documents block,
  // the 0c19 pre-arrival block, the 0d2 guest-CRM block and the
  // generic pending / low-stock rules, so «غسيل غرفة 101 جاهز؟»
  // never becomes a housekeeping ready-room and «إيه الغسيل اللي
  // لسه مخلصش؟» never becomes the stock list). A money question
  // about laundry («غسيل غرفة 101 عليه كام؟») returns null from
  // detection, so the folio / CRM blocks own it — the laundry
  // answers carry the order TOTAL (what the Laundry page shows)
  // but never answer "how much does the guest owe".
  // - «إيه الغسيل اللي لسه مخلصش؟» → laundry_open (unfinished
  //   orders, oldest first, with per-stage counts + overdue flags)
  // - «غسيل الغرفة 305 فين؟» → laundry_room (one room's / guest's
  //   orders by room, booking number or name, newest first)
  // - «طلب الغسيل LND-2026-0001 فين؟» → laundry_order (one order
  //   by number)
  // - «أسعار الغسيل إيه؟» → laundry_prices (the live price list,
  //   optionally filtered to one service)
  // Guarded with !weekDigestWord: «غسيل الأسبوع ده كام؟» is a weekly
  // digest metric (0c32), not the live price list — the laundry
  // detector fires on «غسيل» + «كام» and would otherwise steal it.
  {
    if (laundryDetected && !weekDigestWord) {
      return {
        intent: laundryDetected.intent,
        laundryQuery: laundryDetected.query,
        laundryRoomNumber: laundryDetected.roomNumber,
        laundryBookingNumber: laundryDetected.bookingNumber,
        laundryOrderNumber: laundryDetected.orderNumber
      };
    }
  }

  // 0c24. Tour manifests (wave-3 item 12) — READ-ONLY answers
  // from the live tour bookings (`tour_bookings` joined to
  // `tours` / `guests` / `bookings` / `stays` / `rooms`).
  // AFTER laundry (0c23) and BEFORE availability (0d).
  // The detection was already computed up top as
  // `tourDetected` (it also guards the 0c2 housekeeping
  // room-status / ready-rooms branches, the 0c6 buffet branches,
  // the 0c7 price block, the 0c9 folio block, the 0c11 search
  // block, the 0c12 lost-found branch, the 0c18 documents block,
  // the 0c19 pre-arrival block, the 0d2 guest-CRM block and the
  // generic pending / low-stock rules, so «جولة بكرة جاهزة؟»
  // never becomes a housekeeping ready-room and «رحلة الأهرامات
  // بكام؟» never becomes a room-price suggestion). A money
  // question about a tour («جولة بكرة عليها كام؟») returns null
  // from detection, so the folio / CRM blocks own it — the
  // manifest answers carry each booking's TOTAL (what the Tours
  // page shows) but never answer "how much does the guest owe".
  // - «جولة بكرة فيها كام فرد؟» → tour_day (all tours on the
  //   date, per-tour manifest + remaining seats)
  // - «جولة الأهرامات فيها كام؟» → tour_named (one tour by
  //   name, next occurrence or the named date)
  // - «حجز الجولة TUR-2026-0001» → tour_booking (one booking
  //   by number)
  // - «أسعار الرحلات إيه؟» → tour_prices (the live tour
  //   catalogue, optionally filtered to one tour)
  {
    if (tourDetected) {
      return {
        intent: tourDetected.intent,
        tourQuery: tourDetected.query,
        tourBookingNumber: tourDetected.bookingNumber
      };
    }
  }

  // 0c25. Open work orders (wave-3 item 13) — READ-ONLY triage
  // answers from the live maintenance requests
  // (`maintenance_requests`). AFTER tour manifests (0c24) and
  // BEFORE availability (0d). The detection was already computed
  // up top as `workDetected` (it also guards the 0c2 housekeeping
  // room-status / ready-rooms branches, the 0c6 buffet branches,
  // the 0c7 price block, the 0c9 folio block, the 0c11 search
  // block, the 0c12 lost-found branch and the 0c12 ops-maintenance
  // branch, the 0c18 documents block, the 0c19 pre-arrival block,
  // the 0d2 guest-CRM block and the generic pending / low-stock
  // rules, so «إيه حالة أمر الشغل في غرفة 101؟» never becomes a
  // housekeeping room status and «إيه طلبات الصيانة المفتوحة؟»
  // never becomes the ops summary). A bare «صيانة» question
  // («إيه الصيانة المتكررة المستحقة؟» / «إيه طلبات الصيانة؟» /
  // «صيانة غرفة 302») returns null from detection, so the ops
  // block (0c12) keeps it; a complaint ABOUT maintenance stays
  // a complaint (0c21); «موظف الصيانة مين؟» stays an employee
  // search (0c11). Costs come from the ticket's own recorded
  // parts + labor — never from the guest folio.
  // - «إيه أوامر الشغل المفتوحة؟» → wo_open (the open list,
  //   oldest first, with age / priority / assignee / stop-sale,
  //   optionally filtered by priority / stop-sale / overdue)
  // - «أقدم أمر شغل إيه؟» → wo_oldest (the single oldest open
  //   order, full detail)
  // - «أمر الشغل في الغرفة 101 إيه؟» → wo_room (one room's
  //   orders — open first, completed as history — by room or BK)
  // - «تذكرة MNT-2026-0001 دي إيه؟» → wo_ticket (one ticket
  //   by number, full detail)
  {
    if (workDetected) {
      return {
        intent: workDetected.intent,
        woRoomNumber: workDetected.roomNumber,
        woBookingNumber: workDetected.bookingNumber,
        woTicketNumber: workDetected.ticketNumber,
        woPriority: workDetected.priority,
        woStopSaleOnly: workDetected.stopSaleOnly,
        woOverdueOnly: workDetected.overdueOnly,
        woCostWord: workDetected.costWord
      };
    }
  }

  // 0c26. HR absence & performance (wave-3 item 14) — READ-ONLY
  // answers from the live HR sources (attendance_events + approved
  // leaves via computeMonthAttendance(), housekeeping points
  // ledger via leaderboard()). AFTER work orders (0c25) and
  // BEFORE availability (0d). The detection was already computed
  // up top as `hrDetected` (it also guards the 0c HK points-leader
  // branch, the 0c2 housekeeping absence branch, the 0c4 shift
  // absence branch, the 0c11 employee-search branch and the 0c13
  // review-reply branch, so «مين غاب أكتر الشهر ده؟» never
  // becomes today's shift absence and «أداء الموظف مصطفى عامل
  // إزاي؟» never becomes an employee search). «مين متأخر
  // النهاردة؟» and «مين غايب النهاردة؟» are NOT built here —
  // rule 8 late_today and shifts 0c4 shift_absence already answer
  // them, and detectHrIntent returns null for them. No salaries
  // ever — the answers carry no payroll amount; another
  // employee's figures are manager/HR-manager only, an employee
  // sees only his own (the scoping lives in the service).
  // - «مين غاب أكتر الشهر ده؟» → hr_absence_month (most-absent
  //   this/last month; «مين متأخر الشهر ده؟» sorts by lateness)
  // - «أداء الموظف فلان عامل إزاي؟» → hr_performance (one
  //   employee's month: attendance + HK points)
  // - «مين الأول في النقاط الشهر ده؟» → hr_points_month
  {
    if (hrDetected) {
      return {
        intent: hrDetected.intent,
        hrPeriod: hrDetected.period,
        hrSortBy: hrDetected.sortBy,
        hrEmployeeQuery: hrDetected.employeeQuery,
        hrDepartment: hrDetected.departmentFilter
      };
    }
  }

  // 0c27. Shift reconciliation (wave-3 item 15) — READ-ONLY answers
  // from the live fd_shifts envelope data (stored close-time figures:
  // expected/counted/variance + per-method breakdown). AFTER HR
  // (0c26) and BEFORE availability (0d). The detection was already
  // computed up top as `reconDetected` (it also guards the 0c4
  // shift-shortage and shift-now branches, so «فيه عجز في وردية
  // امبارح؟» never becomes today's staffing shortage and «الوردية
  // الحالية المتوقع فيها كام؟» never becomes today's staffing list).
  // «مين استلم الوردية؟» is NOT built here — 0c4 shift_handover
  // already answers the last shift's receiver (+ time), and
  // detectReconIntent returns null for استلم/تسليم questions.
  // - «الوردية اللي فاتت اتقفلت صح؟» → shift_recon_last (last closed
  //   shift: expected vs counted, variance, per-method breakdown,
  //   who closed / who received)
  // - «فيه عجز في وردية امبارح؟» → shift_recon_variance (money
  //   shortage/overage scan: yesterday / week / this month / last 10)
  // - «إيه الورديات اللي لسه متقفلتش؟» → shift_recon_open (open +
  //   closed-but-not-received shifts)
  // - «وردية SH-2026-0003 اتقفلت صح؟» → shift_recon_one
  {
    if (reconDetected) {
      return {
        intent: reconDetected.intent,
        reconScope: reconDetected.scope,
        reconShiftNumber: reconDetected.shiftNumber,
        reconCurrent: reconDetected.current
      };
    }
  }

  // 0c28. Purchasing / cheapest supplier (wave-3 item 16) — READ-ONLY
  // answers from the live purchasing data (suppliers, purchase_orders
  // + purchase_order_lines, purchase_invoices, inventory_items —
  // the same sources as the Inventory page). AFTER shift recon
  // (0c27) and BEFORE availability (0d). The detection was already
  // computed up top as `purchDetected` (it also guards the 0c7 price
  // block, the 0c8 payables branch, 0c6 fb_open_invoices, the 0c11
  // notes/search branches, and generic rules 12 pending / 15
  // low_stock, so a purchasing question never becomes a room price,
  // a payables total, a buffet invoice list, a notes search, a
  // guest search, a pending list or the shopping list).
  // - «أرخص مورد للسكر؟» → purch_cheapest (each supplier's NEWEST
  //   PO-line price for the item, cheapest first)
  // - «آخر سعر اشترينا بيه الرز؟» → purch_last_price (newest PO
  //   line; fallback newest RECEIPT movement)
  // - «اشترينا إيه الشهر ده؟» → purch_month (invoices + POs, this /
  //   last month only — a named month returns null, same rule as 0c8)
  // - «إيه أوامر الشراء المفتوحة؟» → purch_open_pos (DRAFT /
  //   REQUESTED / APPROVED / PARTIAL_RECEIVED, oldest first)
  // - «المورد الدلتا ورد لنا إيه؟» → purch_supplier (POs + invoices
  //   + totals for one supplier)
  // - «أمر شراء رقم 3» / «PO-2026-0001» → purch_po_one
  // NOT built here: «علينا كام للموردين؟» stays 0c8 money_payables;
  // «قايمة الشراء» / «إيه اللي محتاجين نشتريه؟» stay low_stock;
  // buying imperatives («اشتري…») are refused by rule 0.
  {
    if (purchDetected) {
      return {
        intent: purchDetected.intent,
        purchItemQuery: purchDetected.itemQuery,
        purchSupplierQuery: purchDetected.supplierQuery,
        purchPeriod: purchDetected.period,
        purchPoNumber: purchDetected.poNumber
      };
    }
  }

  // 0c29. Dish costing (wave-3 item 17) — READ-ONLY answers from
  // the live dish/recipe data (menu_items, recipe_ingredients,
  // inventory_items — the same sources as the Buffet page). AFTER
  // purchasing (0c28) and BEFORE availability (0d). The detection
  // was already computed up top as `dishDetected` (it also guards
  // the 0c7 price block, the 0c8 payables branch, 0c6
  // fb_open_invoices, the 0c11 notes/search branches, and generic
  // rules 12 pending / 15 low_stock, so a dish-cost question never
  // becomes a room price, a payables total, a buffet invoice list,
  // a notes search, a guest search, a pending list or the shopping
  // list). The 0c6 fb_recipe_cost trigger ((وصفة/صنف/هامش/بيكسب) +
  // (بوفيه/تكلفة)) runs BEFORE this block and stays untouched.
  // - «تكلفة طبق شاي حليب كام؟» → dish_cost (ingredient-by-
  //   ingredient breakdown: qty × unit price = line, total)
  // - «أغلى طبق؟» → dish_most_expensive (by live cost)
  // - «أرخص طبق؟» → dish_cheapest (by live cost)
  // - «هامش شاي حليب كام؟» / «أعلى الأطباق هامشًا؟» → dish_margin
  // - «إيه الأطباق اللي فيها سكر؟» → dish_uses_ingredient
  // - «لو السكر بقى 0.10، شاي حليب هيكلف كام؟» → dish_whatif
  //   (hypothetical only — nothing is written to the DB)
  // NOT built here: bare «سعر <dish> كام؟» stays 0c7 price_suggest
  // (a known follow-up, same as item 16's «سعر السكر كام؟»);
  // price-change imperatives («غيّر سعر…») are refused by rule 0 /
  // price_action; room costs («تكلفة غرفة 101؟») are excluded by
  // detectDishIntent (a room is not a dish).
  {
    if (dishDetected) {
      return {
        intent: dishDetected.intent,
        dishQuery: dishDetected.dishQuery,
        dishIngredientQuery: dishDetected.ingredientQuery,
        dishMarginDir: dishDetected.marginDir,
        dishNewPrice: dishDetected.newPrice,
        dishPercentChange: dishDetected.percentChange
      };
    }
  }

  // 0c30. Month-over-month comparison (wave-3 item 18) — READ-ONLY
  // answers from the live data, same sources as Reports/GL (journals
  // for revenue/expenses/profit, stays for occupancy, APPROVED
  // payments for collections, pos_orders for buffet sales). AFTER
  // dish costing (0c29) and BEFORE availability (0d): the generic
  // rules below (rule 11 collected_today fires on ANY «تحصيل») must
  // not steal a collections comparison, and 0c6/0c8 are guarded with
  // !monthCompareWord (see the up-top computation). A month with no
  // data answers «مفيش بيانات» — never an invented figure — and a
  // zero previous month has NO percentage (never divide by zero).
  // - «الشهر ده مقابل الشهر اللي فات؟» → month_compare (all metrics)
  // - «قارن إيرادات الشهر ده بالشهر اللي فات» → month_compare (revenue)
  // - «نوفمبر مقابل أكتوبر؟» → month_compare (named months)
  // - «أحسن شهر في الإيرادات؟» → month_best (last 12 months)
  // - «أسوأ شهر في آخر 6 شهور؟» → month_worst
  // NOT built here: a single month with no comparison word
  // («إيرادات الشهر ده كام؟» → 0c8 money_pnl_detail;
  // «إيرادات نوفمبر كام؟» → nobody yet, a known follow-up).
  {
    if (monthCompareDetected) {
      if (monthCompareDetected.intent === 'month_compare') {
        return {
          intent: 'month_compare',
          monthA: monthCompareDetected.monthA,
          monthB: monthCompareDetected.monthB,
          monthMetric: monthCompareDetected.metric || 'all'
        };
      }
      return {
        intent: monthCompareDetected.intent,
        monthRange: monthCompareDetected.rangeMonths,
        monthRangeLabel: monthCompareDetected.rangeLabel,
        monthMetric: monthCompareDetected.metric || 'revenue'
      };
    }
  }

  // 0c31. Cash-flow forecast (wave-3 item 19) — READ-ONLY answers
  // from the live data, same sources as the cash / collections pages
  // (payment schedules + upcoming dues, scheduled expense templates,
  // supplier payables 2101 + channel commission 2110, current
  // cash-box balances). AFTER month comparison (0c30) and BEFORE
  // availability (0d): the generic rules below (rule 7b collections
  // fires on «تحصيل», rule 11 collected_today fires on ANY «تحصيل»)
  // must not steal a forecast question, and 0c8 / the 0c10
  // occupancy-forecast line are guarded with !cashFlowForecastWord
  // (see the up-top computation). Every figure is labelled a
  // forecast / estimate — never a promise. Payroll runs appear by
  // period + status only, never with amounts, and are EXCLUDED from
  // the projected position (see the service header). The block
  // itself is guarded with !weekDigestWord: item 19 treats «الأسبوع
  // ده» as a forecast window, but a bare «إيرادات الأسبوع ده كام؟»
  // (no forecast word, no future marker) is an ACTUAL — the weekly
  // digest (0c32) owns it, and the forecast keeps every question
  // that carries «متوقع»/«هتكفي»/«الجاي» (the detector excludes
  // those, so the guard never steals a real forecast).
  // - «الفلوس هتكفي الأسبوع الجاي؟» → cashflow_forecast (7 days)
  // - «التحصيلات المتوقعة الأسبوع الجاي؟» → cashflow_collections
  // - «المصروفات المتوقعة الأسبوع الجاي؟» → cashflow_outflows
  // - «فيه عجز متوقع الأسبوع الجاي؟» → cashflow_shortage
  // - «بوكينج هيدفع امتى؟» → cashflow_channel
  // - «الضيف أحمد هيدفع امتى؟» → cashflow_guest
  // NOT built here: «الفلوس الداخلة والخارجة النهاردة؟» stays 0c8
  // (actual, today); «مين عليه فلوس؟» stays the collections rule;
  // «علينا كام للموردين؟» stays 0c8 payables.
  {
    if (cashFlowForecastDetected && !weekDigestWord) {
      if (cashFlowForecastDetected.intent === 'cashflow_channel') {
        return {
          intent: 'cashflow_channel',
          cashFlowDays: cashFlowForecastDetected.days,
          cashFlowStartOffset: cashFlowForecastDetected.startOffset,
          cashFlowChannelCode: cashFlowForecastDetected.channelCode
        };
      }
      if (cashFlowForecastDetected.intent === 'cashflow_guest') {
        return {
          intent: 'cashflow_guest',
          cashFlowDays: cashFlowForecastDetected.days,
          cashFlowStartOffset: cashFlowForecastDetected.startOffset,
          cashFlowGuestQuery: cashFlowForecastDetected.guestQuery
        };
      }
      return {
        intent: cashFlowForecastDetected.intent,
        cashFlowDays: cashFlowForecastDetected.days,
        cashFlowStartOffset: cashFlowForecastDetected.startOffset
      };
    }
  }

  // 0c32. Weekly owner digest (wave-3 item 20) — READ-ONLY answers
  // from the live data, same sources as Reports/GL (journals for
  // revenue/expenses/profit, stays for occupancy, APPROVED payments
  // for collections, pos_orders for buffet sales, laundry_orders for
  // laundry, tour_bookings for tours, the anomaly-alerts service for
  // anomalies). AFTER cash-flow forecast (0c31) and BEFORE
  // availability (0d): the generic rules below (rule 11
  // collected_today fires on ANY «تحصيل») must not steal a digest,
  // and 0c6 / 0c8 / the 0c10 occupancy-forecast line are guarded with
  // !weekDigestWord (see the up-top computation). Week = Saturday–
  // Friday (Egyptian week, same rule as src/lib/weeklyCalendar.ts
  // weekStartISO); the current week contains the property date.
  // - «ملخص الأسبوع؟» / «الأسبوع ده عامل إزاي؟» → week_digest (all)
  // - «ملخص الأسبوع اللي فات» → week_digest (previous week)
  // - «إيرادات الأسبوع ده كام؟» → week_digest (revenue only)
  // - «مقارنة بالأسبوع اللي فات» → week_compare (all metrics)
  // NOT built here: the next week («الأسبوع الجاي» — a forecast,
  // owned by 0c10 / 0c31; the detector returns null for it), and a
  // single booking of the week («أكبر حجز في الأسبوع ده» — the
  // booking word keeps it out; the biggest booking IS in the digest).
  {
    if (weekDigestDetected) {
      if (weekDigestDetected.intent === 'week_digest') {
        return {
          intent: 'week_digest',
          weekOffset: weekDigestDetected.weekOffset ?? 0,
          weekMetric: weekDigestDetected.metric || 'all'
        };
      }
      return {
        intent: 'week_compare',
        weekMetric: weekDigestDetected.metric || 'all'
      };
    }
  }

  // 0c33. Room photos (wave-3 item 22) — READ-ONLY answers showing
  // a room's stored photos (rooms.images_json, same room data as
  // GET /api/rooms). AFTER the weekly digest (0c32) and BEFORE
  // availability (0d): a photo question names a room, and the 0d
  // single-room check would otherwise answer it as availability.
  // - «وريني صور غرفة 102» / «شكل غرفة 102 عامل إزاي؟» → room_photos
  // - «وريني صور الغرفة» (no number) → room_photos, handler asks
  //   which room.
  // NOT built here: photos of the FREE rooms («وريني صور الغرف
  // الفاضية يوم 20» — the detector returns null, it stays 0d and
  // the free-rooms list carries the photos); document / guest photos
  // (excluded by the detector, 0c18 owns them); bare «سعر غرفة 101
  // كام؟» (0c7) and «غرفة 101 فاضية يوم 20؟» (0d — its rich now
  // carries the room's photos too).
  {
    if (roomPhotosDetected) {
      return {
        intent: 'room_photos',
        roomPhotosNumber: roomPhotosDetected.roomNumber
      };
    }
  }

  // 0d. Availability / group fit — before arrivals/occupancy (rules
  // 18–19): «هل فيه غرف فاضية يوم 20؟» and «جروب 50 فرد يوم 20 متاح؟»
  // are availability questions, not occupancy. Money-action
  // imperatives («احجز…») were already refused by rule 0 above, so
  // this block only ever ANSWERS — it never books anything.
  {
    const roomAv = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    const guests = extractGroupSize(rawQuestion);
    // «خاليهم 70» with no open context — the size is known, the date
    // is not: still a group question; the handler asks for the date.
    // (With context, resolveFollowUp rewrites it before detection.)
    const changeSize = q.match(/(?:خاليهم|خلهم|خليهم|غيرهم|بدلهم)\s*(?:ل|الى)?\s*(\d{1,4})/);
    if (changeSize) return { intent: 'group_availability', guests: Number(changeSize[1]) };
    const isGroup = guests !== null || has('جروب', 'مجموعة', 'مجموعه', 'جروبات');
    const availWord = has('متاح', 'متاحه', 'متاحة', 'فاضي', 'فاضيه', 'فاضية', 'شاغر', 'شاغره', 'اتاحه', 'إتاحة', 'الاتاحه', 'الإتاحة', 'متوفر', 'متوفره', 'متوفرة');
    const dateHint = /يوم|بكر[ةه]|بكره|النهارد[ةه]|غد[اأ]|شهر|\d{1,2}\s*[/\-]\s*\d{1,2}/.test(q) ||
      has('الجمعة', 'الجمعه', 'السبت', 'الأحد', 'الاحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس');
    const roomWord = has('غرف', 'غرفه', 'غرفة');
    if (roomAv && availWord) return { intent: 'availability', roomNumber: roomAv[1] };
    if (isGroup && (availWord || dateHint || roomWord)) {
      return { intent: 'group_availability', guests: guests ?? undefined };
    }
    if (availWord && (roomWord || dateHint)) return { intent: 'availability' };
    if (roomWord && dateHint && has('فيه', 'هل')) return { intent: 'availability' };
    // Bare «هل متاح؟» — the answer asks for the date. Money/HK
    // contexts (خزنة/بوفيه/مخزن) are NOT availability; they fall
    // through to their own intents below.
    if (availWord && !has('خزن', 'خزينه', 'الخزنه', 'بوفيه', 'مخزن', 'نقدي')) return { intent: 'availability' };
  }

  // 0d2. Guest CRM — «الضيف ده جه كام مرة؟» / «أحمد ده VIP؟» /
  // «الضيف ده فيه مشكلة؟» / «ضيف الغرفة 305». Placed after
  // availability (0d) and BEFORE alerts (0e): «الضيف ده فيه مشكلة؟»
  // carries «مشكله», which 0e would otherwise catch as a general
  // alert — with a guest word it is a guest question. A bare «فيه
  // مشكلة؟» (no guest) still falls through to alerts. «حجز أحمد عليه
  // كام» stays booking_balance (rule 6): it has no CRM word and no
  // guest word. «سجل الضيف» is deliberately NOT a trigger — rule 0
  // already refuses a bare «سجل…» as a money action.
  {
    const guestWord = has('ضيف', 'نزيل', 'عميل');
    const crmWord = has('مره', 'مرات', 'زياره', 'زيارات', 'vip', 'في اي بي', 'قائمه سوداء', 'القائمه السوداء', 'قائمه السوداء', 'بلاك', 'تفضيل', 'تفضيلات', 'ملف');
    const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
    const roomGuest = roomMatch && guestWord;
    const moneyWord = has('عليه', 'عليها', 'كام', 'كم', 'رصيد', 'مستحق', 'فاتوره', 'فاتورة', 'دفع', 'دفعه', 'دفعة');
    const problemWithGuest = guestWord && has('مشكله', 'مشاكل');
    if (!complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && (crmWord || roomGuest || problemWithGuest || (guestWord && moneyWord))) {
      return { intent: 'guest_crm', guestQuery: extractGuestName(rawQuestion), roomNumber: roomMatch?.[1] };
    }
  }

  // 0e. Anomaly / attention alerts — «فيه حاجة غلط؟» / «إيه اللي محتاج
  // انتباه؟» / «نبّهني». Placed after availability: «فيه غرف فاضية؟»
  // has no alert word and stays availability; a general "is something
  // wrong" question lands here. Before collections rule 7b («إيه
  // المتأخر؟») — no shared words, but the alerts question is broader
  // and must win when both readings exist.
  if (
    has('غلط', 'مشكله', 'مشاكل', 'انتباه', 'تنبيه', 'نبهني', 'شذوذ', 'مش مظبوط', 'غير طبيعي', 'حاجه تمام')
  ) {
    return { intent: 'alerts' };
  }

  // 1. Journal trace — JE number, or an amount + "راحت فين".
  const jeMatch = rawQuestion.match(JE_RE);
  if (jeMatch) {
    return { intent: 'journal_trace', journalNumber: jeMatch[0].toUpperCase() };
  }
  if (has('راحت فين', 'راح فين', 'فين راحت', 'تتبع قيد', 'قيد رقم')) {
    const amount = extractAmount(rawQuestion);
    return { intent: 'journal_trace', amount: amount ?? undefined };
  }
  if (hasToken('قيد') && extractAmount(rawQuestion) !== null) {
    return { intent: 'journal_trace', amount: extractAmount(rawQuestion) ?? undefined };
  }

  // 2. Cash snapshot yesterday (before plain cash).
  if (has('خزن') && (has('امس', 'امبارح', 'البارح'))) {
    return { intent: 'cash_snapshot_yesterday', dateOffset: has('اول امس', 'اول أمس') ? -2 : -1 };
  }

  // 3. Channel receivable.
  if (has('بوكينج', 'booking', 'اير بي', 'airbnb', 'قناه', 'قنوات', 'مستحق عليها', 'القنوات')) {
    return { intent: 'channel_receivable' };
  }

  // 4. Trial balance.
  if (has('ميزان', 'متوازن', 'فيه فرق')) {
    return { intent: 'trial_balance' };
  }

  // 5. Profit this month.
  if (has('كسبنا', 'ربح الشهر', 'صافي الربح', 'صافي ربح', 'ارباح الشهر', 'كسبنا كام')) {
    return { intent: 'profit_month' };
  }

  // 6. Booking balance — BK number, room number, or guest name.
  const bkMatch = rawQuestion.match(BK_RE);
  if (bkMatch) {
    return { intent: 'booking_balance', bookingNumber: bkMatch[0].toUpperCase() };
  }
  const roomMatch = q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  if (roomMatch && has('عليه', 'عليها', 'كم', 'كام', 'رصيد', 'مستحق', 'فاتوره', 'فاتورة')) {
    return { intent: 'booking_balance', roomNumber: roomMatch[1] };
  }
  if (has('حجز') && (has('عليه', 'عليها', 'كم', 'كام', 'رصيد', 'مستحق'))) {
    const guestQuery = extractGuestQuery(rawQuestion);
    return { intent: 'booking_balance', guestQuery };
  }

  // 7. Checked out with balance.
  if ((has('غادر', 'غادروا', 'مشي', 'مشوا', 'ماشي') && has('عليه', 'عليها', 'فلوس', 'مستحق', 'رصيد')) ||
      has('غادر وعليه', 'غادروا وعليهم')) {
    return { intent: 'checked_out_with_balance' };
  }

  // 7b. Collections / debts — «مين عليه فلوس؟» / «إيه المتأخر؟» /
  // «مين أكلم النهاردة؟» / «غرف عليها تحصيل؟» — the daily collection
  // list. Before rule 8 (late_today, STAFF lateness): «إيه المتأخر؟»
  // asks WHAT is overdue (money), while «مين متأخر النهاردة؟» asks
  // WHO is late (staff) and stays with late_today. Before rule 11
  // (collected_today): «حصلنا كام النهاردة؟» has no «مين عليه»/debt
  // words and still falls through to the collected total.
  {
    const moneyCtx = has('فلوس', 'تحصيل', 'تحصيلات', 'دفع', 'دفعه', 'دفعة', 'مستحق', 'مستحقه', 'ديون', 'مديون', 'عليه', 'عليها', 'حجز', 'حجوزات', 'غرف', 'غرفه', 'غرفة');
    const lateMoney = has('المتاخر', 'متاخر', 'المتاخرات', 'متاخرات');
    const whoOwes = hasToken('مين', 'من') && has('عليه', 'عليها', 'مستحق', 'مديون', 'فلوس');
    const callToday = hasToken('اكلم', 'اتصل') && hasToken('مين', 'من');
    if (
      whoOwes ||
      has('ديون', 'الديون', 'مديون', 'مديونين') ||
      has('ايه المتاخر', 'ايه المتاخرات') ||
      (lateMoney && moneyCtx) ||
      (has('غرف', 'غرفه', 'غرفة') && has('عليها', 'عليه', 'تحصيل', 'تحصيلات', 'فلوس', 'مستحق')) ||
      callToday
    ) {
      return { intent: 'collections' };
    }
  }

  // 8. Late today.
  if (has('متاخر', 'متأخر', 'تاخير', 'التاخير', 'غايب', 'غائب')) {
    return { intent: 'late_today' };
  }

  // 9. Approvals pending (before plain pending).
  if (has('موافقات', 'موافقه', 'موافقة', 'اعتماد')) {
    return { intent: 'approvals_pending' };
  }

  // 10. Collected by method.
  if ((has('حصلنا', 'تحصيل', 'محصل', 'جمعنا', 'اتحصل') &&
       has('نقدي', 'انستاباي', 'انستا', 'بطاقه', 'بطاقة', 'محفظه', 'محفظة', 'بنك', 'طريقه', 'طريقة')) ||
      has('من اي طريقه', 'حسب الطريقه', 'نقدي وكام انستاباي', 'كام نقدي')) {
    return { intent: 'collected_by_method' };
  }

  // 11. Collected today.
  if (has('حصلنا', 'تحصيل', 'محصل', 'جمعنا', 'اتحصل', 'المحصل')) {
    return { intent: 'collected_today' };
  }

  // 12. Pending. A partner-share question about pending
  // distributions («إيه التوزيعات المعلقة؟») is owned by 0c17 —
  // the shareWord guard keeps it out of here. A documents
  // question about pending scans («فيه مستندات معلّقة
  // للمراجعة؟») is owned by 0c18 — the docWord guard keeps it
  // out of here. A pre-arrival question («فيه حاجة معلقة لوصول
  // بكره؟») is owned by 0c19 — the prepWord guard keeps it out
  // of here. A complaints question («فيه شكاوى معلقة؟») is owned
  // by 0c21 — the complaintWord guard keeps it out of here.
  if (has('معلق', 'المعلق', 'معلقه') && !shareWord && !docWord && !prepWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && !purchWord && !dishWord) {
    return { intent: 'pending' };
  }

  // 13. Cash boxes.
  if (has('خزن', 'خزينه', 'الخزنه', 'رصيد الخزن')) {
    return { intent: 'cash_boxes' };
  }

  // 14. Buffet sales / profit.
  if (has('بوفيه') && (has('مبيعات', 'بيع', 'ربح', 'ايراد', 'النهارده', 'اليوم', 'كام'))) {
    return { intent: 'buffet_sales' };
  }

  // 15. Low stock. A documents question («الضيف ناقصه إيه؟» /
  // «مين من الضيوف ناقصه مستندات؟») is owned by 0c18 — the
  // docWord guard keeps the «ناقص» substring out of here. A
  // pre-arrival question («إيه اللي ناقص لوصول بكره؟») is owned
  // by 0c19 — the prepWord guard keeps it out of here. A
  // complaints question («إيه اللي ناقص في شكوى غرفة 101؟») is
  // owned by 0c21 — the complaintWord guard keeps it out of here.
  if (has('نواقص', 'ناقص', 'مخزن', 'نشتري', 'قايمه الشراء', 'قائمة الشراء') && !docWord && !prepWord && !complaintWord && !policeWord && !laundryWord && !tourWord && !workWord && !purchWord && !dishWord) {
    return { intent: 'low_stock' };
  }

  // 16. Expenses this month.
  if (has('مصاريف', 'مصروفات', 'صرفنا', 'مصروف الشهر', 'مصاريف الشهر')) {
    return { intent: 'expenses_month' };
  }

  // 17. Revenue today.
  if (has('ايراد', 'دخل اليوم', 'الايراد', 'ايراد اليوم')) {
    return { intent: 'revenue_today' };
  }

  // 18. Arrivals / departures.
  if (has('واصل', 'وصول', 'جاي', 'وصولات')) {
    return { intent: 'arrivals' };
  }
  if (has('ماشي', 'مغادر', 'مغادره', 'مغادرة', 'مغادرات', 'ماشيين')) {
    return { intent: 'departures' };
  }

  // 19. Occupancy.
  if (has('اشغال', 'إشغال', 'نسبه الاشغال', 'غرف جاهزه', 'غرف متسخه', 'كم غرفه')) {
    return { intent: 'occupancy' };
  }

  // 19b. Daily briefing — «إيه أخبار النهاردة؟» / «تقرير اليوم» /
  // «إيه أخبار 20 يونيو 2027؟».
  // Before morning_summary (rule 20) and greeting (rule 21): a
  // date-qualified «أخبار» is a report, not a greeting. Bare «ايه
  // الاخبار؟» has no date word and still greets; «ملخص» still goes
  // to morning_summary. «أمس» is token-matched (the substring also
  // occurs inside «الخامس»). A specific date («20 يونيو 2027») counts
  // as a date word too — parsed with the same Arabic date parser as
  // availability, so the briefing and the availability answers agree
  // on what «يوم 20» means.
  {
    const hasYesterday =
      tokens.includes('امس') || tokens.includes('امبارح') || tokens.includes('البارح');
    const dateWord =
      has('النهارده', 'اليوم', 'بكره', 'بكرا', 'الغد', 'غدا') || hasYesterday;
    const hasSpecificDate = parseArabicDate(q, formatDateISO()) !== null;
    const isBriefing =
      (has('اخبار', 'أخبار') && (dateWord || hasSpecificDate)) ||
      (has('تقرير') && (dateWord || hasSpecificDate || has('الصباح', 'الصباحي', 'اليومي'))) ||
      has('ايه اللي عندنا', 'عندنا ايه', 'فيه ايه النهارده', 'النهارده فيه ايه', 'بكره فيه ايه', 'امس فيه ايه');
    if (isBriefing) {
      return { intent: 'briefing' };
    }
  }

  // 20. Morning summary.
  if (has('ملخص الصباح', 'ملخص اليوم', 'ملخص', 'صباح الخير')) {
    return { intent: 'morning_summary' };
  }

  // 21. Greeting / capabilities.
  if (
    has('سلام', 'اهلا', 'مرحبا', 'ازيك', 'ايه الاخبار', 'بتعمل ايه', 'تقدر تعمل ايه',
        'ايه اللي تقدر', 'ممكن تساعدني', 'مساء الخير', 'صباح النور', 'هاي', 'هلا') ||
    q === 'hi' || q === 'hello'
  ) {
    return { intent: 'greeting' };
  }

  return { intent: 'unknown' };
}

/** Arabic tens words → numbers (for «سبعين»-style follow-ups). */
const ARABIC_NUM_WORDS: Record<string, number> = {
  عشرين: 20,
  ثلاثين: 30,
  اربعين: 40,
  خمسين: 50,
  ستين: 60,
  سبعين: 70,
  ثمانين: 80,
  تسعين: 90,
  مئة: 100,
  مائة: 100,
  مائه: 100
};

/** A number written as digits or as an Arabic tens word. */
function wordOrDigitsToNumber(s: string): number | null {
  const d = toWesternDigits(s).match(/(\d{1,4})/);
  if (d) return Number(d[1]);
  for (const [w, n] of Object.entries(ARABIC_NUM_WORDS)) {
    if (s.includes(w)) return n;
  }
  return null;
}

/** «اليوم اللي بعده» / «بكره» → +1; «قبله» / «امبارح» → −1; otherwise 0. (No \b — it never matches Arabic letters.) */
function parseRelativeDayShift(q: string): number {
  const n = normalizeArabic(q);
  if (n.includes('بعده') || n.includes('بكره') || n.includes('بكرا') || n.includes('غدا') || n.includes('التالي') || n.includes('التاني')) return 1;
  if (n.includes('قبله') || n.includes('امبارح') || n.includes('امس') || n.includes('البارح')) return -1;
  return 0;
}

/**
 * Multi-turn context resolution (v2).
 *
 * A follow-up is a question that only makes sense against the open chat
 * context. This rewrites it into a complete question the normal detector
 * can understand and returns the question to detect with — or null when
 * the question is self-contained and needs no context.
 *
 * Rules (first match wins):
 *  - «خاليهم 70» / «غيّرهم لـ70» / «بدل 50 بـ70» → group of 70 on the
 *    context date (context guests are REPLACED, never added to).
 *  - a bare number or tens word («50» / «سبعين») → group size, when a
 *    date is open.
 *  - «واليوم اللي بعده؟» / «وبكره؟» → same question shifted one day.
 *  - «وزّعهم» / «وزّعهم لي» → distribute the open group on the open date.
 *  - «طيب وغرفة 201؟» → room check on the open date.
 *
 * Every rewrite needs an open context with a date; without one it
 * returns null and the caller answers honestly («في أي تاريخ؟» /
 * «كام فرد؟»).
 */
export function resolveFollowUp(question: string, ctx: AssistantContext | null | undefined): string | null {
  if (!ctx) return null;
  const q = question.trim();
  const norm = normalizeArabic(q);
  const todayISO = formatDateISO();
  const numPat = '\\d{1,4}|[٠-٩]+|عشرين|ثلاثين|اربعين|خمسين|ستين|سبعين|ثمانين|تسعين|مئة|مائة';

  // 7. Date-only follow-up — «يوم 21؟» / «21؟» / «21 يونيو؟» while a
  // group or a room is open: same group/room, new date. This is the
  // only rule that does not need an open date (it SETS one) — e.g.
  // «خاليهم 70» → «في أي تاريخ؟» → «يوم 20» completes the group.
  if (ctx.guests || ctx.roomNumber) {
    const dayOnly = norm.match(/^(?:و\s*)?(?:طيب\s*)?(?:يوم\s*)?(\d{1,2})\s*[؟?]?$/);
    if (dayOnly) {
      const d = Number(dayOnly[1]);
      if (d >= 1 && d <= 31) {
        if (ctx.guests) return `معاي ${ctx.guests} فرد يوم ${d}`;
        if (ctx.roomNumber) return `غرفة ${ctx.roomNumber} متاحة يوم ${d}؟`;
        return `متاح يوم ${d}؟`;
      }
    }
    const dateOnlyFull =
      norm.match(/^(?:و\s*)?(?:طيب\s*)?(?:يوم\s*)?\d{1,2}\s*(?:يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر)(?:\s*\d{4})?\s*[؟?]?$/) ||
      norm.match(/^(?:و\s*)?(?:طيب\s*)?(?:يوم\s*)?\d{1,2}\s*[/\-]\s*\d{1,2}(?:\s*[/\-]\s*\d{4})?\s*[؟?]?$/);
    if (dateOnlyFull) {
      const parsed = parseArabicDate(q, todayISO);
      if (parsed) {
        if (ctx.guests) return `معاي ${ctx.guests} فرد يوم ${parsed.iso}`;
        if (ctx.roomNumber) return `غرفة ${ctx.roomNumber} متاحة يوم ${parsed.iso}؟`;
        return `متاح يوم ${parsed.iso}؟`;
      }
    }
  }
  if (!ctx.checkIn) return null;

  // 1. Change the group size — «خاليهم 70» / «غيرهم لـ70» / «بدل 50 بـ70».
  const change =
    norm.match(new RegExp(`(?:خاليهم|خلهم|خليهم|غيرهم|بدلهم|خليها)\\s*(?:ل|الى|إلى)?\\s*(${numPat})`)) ||
    norm.match(new RegExp(`(?:بدل|غير)\\s*\\d+\\s*(?:ب|بـ)?\\s*(${numPat})`));
  if (change) {
    const n = wordOrDigitsToNumber(change[1]);
    if (n) return `معاي ${n} فرد يوم ${ctx.checkIn}`;
  }
  // 2. Bare number / tens word («50» / «سبعين») while a date is open
  // and NO group size is open yet — i.e. the answer to «كام فرد؟».
  // (When a size IS open, a bare number is a day — rule 7.)
  if (!ctx.guests) {
    const bare = norm.match(new RegExp(`^\\s*(${numPat})\\s*(?:فرد|شخص|نزيل|ضيف)?\\s*[؟?]?$`));
    if (bare) {
      const n = wordOrDigitsToNumber(bare[1]);
      if (n) return `معاي ${n} فرد يوم ${ctx.checkIn}`;
    }
  }
  // 3. Next / previous day — «واليوم اللي بعده؟» / «وبكره؟» / «وقبله؟».
  const shifted = parseRelativeDayShift(q);
  if (shifted !== 0) {
    const next = addDaysISO(ctx.checkIn, shifted);
    if (ctx.guests) return `معاي ${ctx.guests} فرد يوم ${next}`;
    if (ctx.roomNumber) return `غرفة ${ctx.roomNumber} متاحة يوم ${next}؟`;
    return `متاح يوم ${next}؟`;
  }
  // 4. «وزّعهم» — distribute the open group on the open date.
  if (norm.includes('وزع') && ctx.guests) {
    return `وزع ${ctx.guests} فرد يوم ${ctx.checkIn}`;
  }
  // 5. Room follow-up — «طيب وغرفة 201؟» / «وغرفة 201؟».
  const roomMatch = norm.match(/غرفه\s*(\d{1,4})/);
  if (roomMatch) {
    return `غرفة ${roomMatch[1]} متاحة يوم ${ctx.checkIn}؟`;
  }
  // 6. Group size without a date — «جروب 50 فرد» / «50 فرد» while a
  // date is open: same date, new size (replaces the old one).
  const gs = extractGroupSize(q);
  if (gs !== null && !parseArabicDate(q, todayISO) && !parseArabicRange(q, todayISO)) {
    return `معاي ${gs} فرد يوم ${ctx.checkIn}`;
  }
  return null;
}

/** First number in the question (Arabic or Western digits, commas allowed). */
function extractAmount(rawQuestion: string): number | null {
  const m = toWesternDigits(rawQuestion).replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Guest-name words left after removing CRM filler words. Short digit
    tokens (room numbers) are dropped — the room is carried in
    `roomNumber` instead; a long digit run (a phone number) is kept. */
function extractGuestName(rawQuestion: string, extraStop: string[] = []): string | undefined {
  const q = normalizeArabic(rawQuestion);
  const extraStopSet = new Set(extraStop.map((w) => normalizeArabic(w)));
  const stop = new Set([
    'ضيف', 'الضيف', 'نزيل', 'النزيل', 'عميل', 'العميل', 'ده', 'دي', 'دا',
    'جه', 'جاي', 'كام', 'كم', 'مره', 'المره', 'مرات', 'المرات', 'زياره',
    'الزياره', 'زيارات', 'الزيارات', 'vip', 'في', 'اي', 'بي', 'قائمه',
    'القائمه', 'سوداء', 'السوداء', 'بلاك', 'مشكله', 'المشكله', 'مشاكل',
    'المشاكل', 'تفضيل', 'التفضيل', 'تفضيلات', 'التفضيلات', 'عليه',
    'عليها', 'عند', 'عنده', 'ملف', 'الملف', 'بتاع', 'اللي', 'من', 'اخر',
    'امتي', 'فين', 'دفع', 'دفعه', 'دفعة', 'رصيد', 'مستحق', 'فاتوره',
    'فاتورة', 'حجز', 'الحجز', 'غرفه', 'الغرفه', 'هل', 'سنه', 'سنة',
    'ايه', 'هو', 'هي', 'كان', 'كانت', 'فيه', 'لسه', 'موجود', 'بقي',
    'بقى', 'اسمه', 'اسم', 'مين', 'معلومات', 'عنه', 'عن', '؟', '?',
    'فلوس', 'الدفع'
  ]);
  // tokensOf keeps the Arabic question mark (U+061F sits inside the
  // Arabic block) attached to the last word — strip it first, or
  // «مره؟» survives the stop list and poisons the name lookup.
  const words = tokensOf(q)
    .map((t) => t.replace(/[؟?]/g, ''))
    .filter((t) => t.length > 0)
    .filter((t) => {
      // A stop word with a clitic prefix («لتذكير»، «بالدفع») is the
      // same stop word. Only the stop CHECK strips the prefix — the
      // token itself is kept, so a real name starting with ل/ب
      // («ليلى»، «بدر») is never corrupted.
      if (stop.has(t) || extraStopSet.has(t)) return false;
      const stripped = t.replace(/^[لب]/, '');
      if (stripped !== t && (stop.has(stripped) || extraStopSet.has(stripped))) return false;
      if (/^\d+$/.test(t) && t.length < 7) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/** WhatsApp-draft name words: the draft verbs and type words must not
 * pollute the guest-name query («ابعت رسالة ترحيب لخالد» → «خالد»). */
const WA_STOP_WORDS = [
  'رساله', 'الرساله', 'رسايل', 'واتساب', 'مسج', 'مسجات',
  'ابعت', 'ابعتي', 'اعمل', 'اعملي', 'جهز', 'جهزي', 'فكر', 'فكّر', 'فكري',
  'ذكر', 'ذكّر', 'تذكير', 'التذكير', 'ترحيب', 'الترحيب', 'تهنئه', 'التهنئه',
  'تهنئة', 'شكر', 'الشكر', 'عيد', 'ميلاد', 'الميلاد', 'انجليزي', 'الانجليزي',
  'بالانجليزي', 'إنجليزي', 'english', 'قبل', 'الوصول', 'وصول', 'بعد', 'المغادره', 'المغادرة',
  'مغادره', 'غادر', 'لضيف', 'للضيف', 'ضيفه', 'الضيفه', 'للضيفه', 'لغرفه', 'للغرفه', 'بغرفه',
  'اجنبي', 'الاجنبي', 'اجنبيه', 'الاجنبيه', 'في', 'فى',
  'من', 'الي', 'إلى', 'على', 'عن', 'مع', 'يا', 'لو', 'سمحت', 'ممكن',
];

/** Folio name words: the folio verbs and type words must not pollute
 * the guest-name query («اشرح فاتورة ضيف غرفة 101» → no name, room
 * resolution instead; «ليه خالد عليه كذا؟» → «خالد»). */
const FOLIO_STOP_WORDS = [
  'اشرح', 'شرح', 'فسر', 'فاتوره', 'فاتورة', 'كشف', 'حساب',
  'ترقيه', 'ترقية', 'مجانيه', 'مجانية', 'مجانا', 'اقترح', 'اقترحي',
  'ليه', 'لماذا', 'ليش', 'كذا', 'كده'
];

/** Natural-search name words: the search verbs and type words must not
 * pollute the name query («دوّر على أحمد» → «أحمد»، «مين الموظف اللي
 * اسمه مصطفى؟» → «مصطفى»). The verb itself is matched separately
 * (see 0c11) and only counts when followed by على/عن/لي or a guest
 * word — so «دور الموظف» (the employee's ROLE) never searches. */
const SEARCH_STOP_WORDS = [
  'دور', 'ابحث', 'لاقي', 'اوجد', 'فتش',
  'كلمه', 'علي', 'لي', 'لل', 'ل', 'رقم',
  'حجوزات', 'الحجوزات', 'ملاحظات', 'الملاحظات',
  'موظف', 'الموظف', 'موظفين', 'الموظفين', 'موظفه', 'الموظفه'
];

/** Review-reply name words: the reply/review verbs and type words must
 * not pollute the guest-name query («جهّز رد بالإنجليزي على رسالة
 * إيلينا» → «إيلينا»). The name is taken from the part of the
 * question BEFORE any ':' or quote — a quoted review text («الغرفة
 * كانت وسخة») must never leak words into the name. */
const REVIEW_STOP_WORDS = [
  'رد', 'الرد', 'ردود', 'اجب', 'أجب', 'تقييم', 'التقييم', 'تقييمات',
  'التقييمات', 'سلبي', 'السلبية', 'سلبية', 'سلبيه', 'ايجابي', 'إيجابي',
  'الايجابي', 'الايجابيه', 'ايجابيه', 'رساله', 'الرساله', 'رسايل',
  'وداع', 'الوداع', 'وداعا', 'توديع', 'جهز', 'جهزي', 'ابعت', 'ابعتي',
  'اعمل', 'اعملي', 'انجليزي', 'الانجليزي', 'بالانجليزي', 'فرنسي',
  'الفرنسي', 'بالفرنسي', 'فرنساوي', 'french', 'english', 'اجنبي',
  'الاجنبي', 'اجنبيه', 'الاجنبيه', 'رسالة', 'قبل', 'بعد', 'على', 'عن',
  'مع', 'يا', 'لو', 'سمحت', 'ممكن', 'لغرفه', 'للغرفه', 'لضيف', 'للضيف',
  'من', 'الي', 'إلى', 'في', 'فى', 'ل', 'لل', 'نجوم', 'نجمه', 'نجمة',
  'واحده', 'واحدة', 'نجمتين', 'ثلاث', 'اربع', 'خمس', 'نص', 'النص',
];

/** Notes keyword words: everything but the searched word itself
 * («دوّر على كلمة عسل في ملاحظات الضيوف» → «عسل»). */
function extractNotesKeyword(rawQuestion: string): string | undefined {
  const q = normalizeArabic(rawQuestion);
  const stop = new Set([
    'دور', 'ابحث', 'لاقي', 'اوجد', 'فتش', 'كلمه', 'ملاحظات', 'الملاحظات',
    'ملاحظه', 'شكاوي', 'الشكاوي', 'شكوى', 'الشكوى', 'ضيوف', 'الضيوف',
    'ضيف', 'الضيف', 'في', 'من', 'عن', 'علي', 'لي', 'لل', 'يا', 'ايه',
    'طلبات', 'الطلبات', 'تفضيلات', 'التفضيلات', 'قايمه', 'القايمه'
  ]);
  const words = tokensOf(q)
    .map((t) => t.replace(/[؟?]/g, ''))
    .filter((t) => t.length > 0 && !stop.has(t));
  return words.length > 0 ? words.join(' ') : undefined;
}

function extractWaGuestName(rawQuestion: string): string | undefined {
  return extractGuestName(rawQuestion, WA_STOP_WORDS);
}

/** Guest-name words left after removing booking/balance filler words. */
function extractGuestQuery(rawQuestion: string): string | undefined {
  const q = normalizeArabic(rawQuestion);
  const stop = ['حجز', 'كم', 'كام', 'عليه', 'عليها', 'رصيد', 'مستحق', 'فلان', 'بتاع', 'الغرفه', 'غرفه', '؟', '?'];
  const words = tokensOf(q).filter((t) => !stop.includes(t) && !/^\d+$/.test(t));
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------- shared board data -------------------------
   Same queries as GET /api/frontdesk/board (pmsRoutes.ts) — approved
   payments only, pending never reduces a due, FX via stored rates. */

export interface BoardData {
  today: string;
  baseCurrency: string;
  arrivals: Array<Record<string, unknown>>;
  departures: Array<Record<string, unknown>>;
  arrivalsDone: number;
  departuresDone: number;
  inHouseCount: number;
  occupancyPct: number;
  roomStats: { total: number; available: number; occupied: number; reserved: number; dirty: number; cleaning: number; maintenance: number };
  revenueToday: number;
  expensesToday: number;
  collectedToday: number;
  collectedFxUnconverted: string[];
  collectedByMethod: Array<{ method: string; label_ar: string; amount: number; count: number }>;
  pendingAmount: number;
  pendingCount: number;
  pendingFxUnconverted: string[];
  receivablesBase: number;
  receivablesFxUnconverted: string[];
  pendingApprovalsCount: number;
  checkedOutWithBalance: Array<{ booking_id: number; booking_number: string; guest_name: string; room_number: string; check_out_date: string; balance_due: number; guest_due: number; pending_amount: number; pending_covered_due: number; currency: string }>;
}

export async function getBoardData(db: Db, propertyId: number): Promise<BoardData> {
  const today = formatDateISO();
  const tomorrow = addDaysISO(today, 1);
  const thirtyDaysAgo = addDaysISO(today, -30);
  const baseCurrency = await getBaseCurrency(db, propertyId);

  const baseQuery = `
    SELECT s.*, r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, rt.name_ar AS room_type_name_ar,
           bk.booking_number, bk.currency AS booking_currency, g.id AS guest_id, g.full_name, g.full_name_ar, g.phone, g.vip_level
    FROM stays s
    JOIN rooms r ON r.id = s.room_id
    JOIN room_types rt ON rt.id = s.room_type_id
    JOIN bookings bk ON bk.id = s.booking_id
    JOIN guests g ON g.id = bk.primary_guest_id
    WHERE s.property_id = ?
  `;
  const balanceCache = new Map<number, { balanceDue: number; guestDue: number; pendingAmount: number; pendingCoveredDue: number }>();
  const balanceDueFor = async (bookingId: number): Promise<number> => {
    const hit = balanceCache.get(bookingId);
    if (hit !== undefined) return hit.balanceDue;
    const fin = await getBookingFinancialSummary(db, bookingId);
    const v = {
      balanceDue: Math.max(0, roundMoney(fin.balanceDue)),
      guestDue: Math.max(0, roundMoney(fin.guestDue)),
      pendingAmount: roundMoney(fin.pendingApprovalAmount),
      pendingCoveredDue: roundMoney(fin.pendingCoveredDue)
    };
    balanceCache.set(bookingId, v);
    return v.balanceDue;
  };
  const finFor = async (bookingId: number) => {
    await balanceDueFor(bookingId);
    return balanceCache.get(bookingId)!;
  };
  const withBalance = async (rows: Array<Record<string, unknown>>) =>
    await Promise.all(rows.map(async (row) => {
      const { booking_currency, ...rest } = row;
      const currency = String(booking_currency || baseCurrency);
      const fin = await finFor(Number(row.booking_id));
      return { ...rest, balance_due: fin.balanceDue, guest_due: fin.guestDue, pending_amount: fin.pendingAmount, pending_covered_due: fin.pendingCoveredDue, balance_currency: currency };
    }));

  const arrivalRows = await db.prepare(`${baseQuery} AND s.check_in_date = ? AND s.status = 'CONFIRMED' ORDER BY r.room_number`).all(propertyId, today) as Array<Record<string, unknown>>;
  const departureRows = await db.prepare(`${baseQuery} AND s.check_out_date = ? AND s.status = 'CHECKED_IN' ORDER BY r.room_number`).all(propertyId, today) as Array<Record<string, unknown>>;
  const checkedOutRows = await db
    .prepare(`${baseQuery} AND s.status = 'CHECKED_OUT' AND s.check_out_date >= ? AND s.check_out_date <= ? ORDER BY s.check_out_date ASC, r.room_number`)
    .all(propertyId, thirtyDaysAgo, today) as Array<Record<string, unknown>>;
  // QA 2026-12-26 (perf): preload every candidate booking's summary
  // via the batched twin (was one full summary per arrival/departure
  // and per checked-out row scanned until 20 balances were found —
  // ~2,345 statements on a pending-dues question). Identical values;
  // finFor below now only reads the cache.
  {
    const candidateIds = [...arrivalRows, ...departureRows, ...checkedOutRows].map((r) => Number(r.booking_id));
    const fins = await getBookingFinancialSummaries(db, candidateIds);
    for (const [bookingId, fin] of fins) {
      if (!balanceCache.has(bookingId)) {
        balanceCache.set(bookingId, {
          balanceDue: Math.max(0, roundMoney(fin.balanceDue)),
          guestDue: Math.max(0, roundMoney(fin.guestDue)),
          pendingAmount: roundMoney(fin.pendingApprovalAmount),
          pendingCoveredDue: roundMoney(fin.pendingCoveredDue)
        });
      }
    }
  }
  const arrivals = await withBalance(arrivalRows);
  const departures = await withBalance(departureRows);
  const inHouseCount = Number(
    (await db.prepare(`SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND status = 'CHECKED_IN'`).get(propertyId) as { cnt: number }).cnt
  );

  const checkedOutWithBalance: BoardData['checkedOutWithBalance'] = [];
  {
    for (const row of checkedOutRows) {
      const fin = await finFor(Number(row.booking_id));
      if (fin.balanceDue <= 0) continue;
      checkedOutWithBalance.push({
        booking_id: Number(row.booking_id),
        booking_number: String(row.booking_number),
        guest_name: String(row.full_name_ar || row.full_name),
        room_number: String(row.room_number),
        check_out_date: String(row.check_out_date),
        balance_due: fin.balanceDue,
        guest_due: fin.guestDue,
        pending_amount: fin.pendingAmount,
        pending_covered_due: fin.pendingCoveredDue,
        currency: String(row.booking_currency || baseCurrency)
      });
      if (checkedOutWithBalance.length >= 20) break;
    }
  }

  const arrivalsDone = Number(
    (await db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_in_date = ? AND status = 'CHECKED_IN'").get(propertyId, today) as { cnt: number }).cnt
  );
  const departuresDone = Number(
    (await db.prepare("SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND check_out_date = ? AND status = 'CHECKED_OUT'").get(propertyId, today) as { cnt: number }).cnt
  );
  const roomStats = await db
    .prepare(
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available,
         SUM(CASE WHEN status = 'OCCUPIED' THEN 1 ELSE 0 END) AS occupied,
         SUM(CASE WHEN status = 'RESERVED' THEN 1 ELSE 0 END) AS reserved,
         SUM(CASE WHEN status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN status IN ('MAINTENANCE','OUT_OF_SERVICE') THEN 1 ELSE 0 END) AS maintenance
       FROM rooms WHERE property_id = ? AND is_active`
    )
    .get(propertyId) as BoardData['roomStats'];
  const totalRooms = Number(roomStats.total || 0);
  const occupancyPct = totalRooms > 0 ? roundMoney((Number(roomStats.occupied || 0) / totalRooms) * 100) : 0;

  const revenueToday = Number(
    (await db.prepare(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS amt FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status = 'POSTED' AND je.entry_date = ? AND coa.account_type = 'REVENUE'`
    ).get(propertyId, today) as { amt: number }).amt || 0
  );
  const expensesToday = Number(
    (await db.prepare(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS amt FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status = 'POSTED' AND je.entry_date = ? AND coa.account_type = 'EXPENSE'`
    ).get(propertyId, today) as { amt: number }).amt || 0
  );

  const paymentCols = `
    SELECT p.id, p.amount, p.currency, p.amount_booking_currency, p.payment_method,
           p.container_id, p.created_at,
           bk.currency AS booking_currency, cc.kind AS container_kind
    FROM payments p
    LEFT JOIN bookings bk ON bk.id = p.booking_id
    LEFT JOIN cash_containers cc ON cc.id = p.container_id
  `;
  const approvedToday = await db
    .prepare(`${paymentCols} WHERE p.property_id = ? AND p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.created_at >= ? AND p.created_at < ?`)
    .all(propertyId, today, tomorrow) as Array<Record<string, unknown>>;
  const pendingRows = await db
    .prepare(`${paymentCols} WHERE p.property_id = ? AND p.status = 'PENDING_APPROVAL' AND p.direction = 'INBOUND'`)
    .all(propertyId) as Array<Record<string, unknown>>;
  const paymentBaseItem = (p: Record<string, unknown>): { amount: number; currency: string } => {
    if (p.amount_booking_currency != null && p.booking_currency) {
      return { amount: Number(p.amount_booking_currency), currency: String(p.booking_currency) };
    }
    return { amount: Number(p.amount), currency: String(p.currency) };
  };
  const collectedConv = await sumInBaseCurrency(db, propertyId, approvedToday.map(paymentBaseItem));
  const pendingConv = await sumInBaseCurrency(db, propertyId, pendingRows.map(paymentBaseItem));

  const METHOD_LABELS: Record<string, string> = {
    CASH: 'نقدي', INSTAPAY: 'إنستاباي', CARD: 'بطاقة', BANK: 'تحويل بنكي', WALLET: 'محفظة', OTHER: 'أخرى'
  };
  const deriveMethod = (p: Record<string, unknown>): string => {
    const kind = String(p.container_kind || '').toUpperCase();
    if (kind) {
      if (kind === 'INSTAPAY') return 'INSTAPAY';
      if (kind === 'WALLET') return 'WALLET';
      if (kind === 'CASH') return 'CASH';
      if (kind === 'BANK') return 'BANK';
      if (kind === 'FAWRY') return 'OTHER';
      if (kind === 'POS_SETTLEMENT') return 'CARD';
      if (kind === 'OTHER') {
        const pm = String(p.payment_method || '').toUpperCase();
        if (pm === 'CARD') return 'CARD';
      }
      return 'OTHER';
    }
    const pm = String(p.payment_method || '').toUpperCase();
    if (pm === 'CASH') return 'CASH';
    if (pm === 'CARD') return 'CARD';
    if (pm === 'WALLET') return 'WALLET';
    if (pm === 'BANK_TRANSFER') return 'BANK';
    return 'OTHER';
  };
  const byMethod = new Map<string, { amount: number; count: number }>();
  // QA 2026-12-26 (perf): one stored-rate lookup per distinct
  // currency instead of a sumInBaseCurrency call per payment; the
  // per-payment conversion/rounding below is that function's exact
  // arithmetic for a single item.
  const rateByCurrency = new Map<string, number | null>();
  for (const p of approvedToday) {
    const item = paymentBaseItem(p);
    const cur2 = String(item.currency || baseCurrency).toUpperCase();
    if (!rateByCurrency.has(cur2)) {
      rateByCurrency.set(cur2, await storedRateOrNull(db, propertyId, cur2, baseCurrency));
    }
    const rate = rateByCurrency.get(cur2) ?? null;
    const amount = Number(item.amount || 0);
    if (amount !== 0 && rate === null) continue; // unconverted: skipped, as before
    const convTotal = amount === 0 ? 0 : roundMoney(amount * (rate as number));
    const method = deriveMethod(p);
    const cur = byMethod.get(method) || { amount: 0, count: 0 };
    cur.amount = roundMoney(cur.amount + convTotal);
    cur.count += 1;
    byMethod.set(method, cur);
  }
  const collectedByMethod = [...byMethod.entries()]
    .map(([method, v]) => ({ method, label_ar: METHOD_LABELS[method] || 'أخرى', amount: roundMoney(v.amount), count: v.count }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.amount - a.amount);

  // QA 2026-12-25 (perf): receivables over ALL bookings via the
  // batched twin (was one full summary per booking ever made:
  // 81k statements / 3.8s at 9k bookings on a dues question).
  // Identical balanceDue values; cache filled the same way.
  const allBookings = await db.prepare('SELECT id, currency FROM bookings WHERE property_id = ?').all(propertyId) as Array<{ id: number; currency: string }>;
  const allFins = await getBookingFinancialSummaries(db, allBookings.map((b) => b.id));
  const receivablesItems: Array<{ amount: number; currency: string }> = allBookings.map((b) => {
    const fin = allFins.get(Number(b.id));
    const v = {
      balanceDue: Math.max(0, roundMoney(fin?.balanceDue ?? 0)),
      guestDue: Math.max(0, roundMoney(fin?.guestDue ?? 0)),
      pendingAmount: roundMoney(fin?.pendingApprovalAmount ?? 0),
      pendingCoveredDue: roundMoney(fin?.pendingCoveredDue ?? 0)
    };
    if (!balanceCache.has(Number(b.id))) balanceCache.set(Number(b.id), v);
    return { amount: balanceCache.get(Number(b.id))!.balanceDue, currency: String(b.currency || baseCurrency) };
  });
  const receivablesConv = await sumInBaseCurrency(db, propertyId, receivablesItems);

  const pendingApprovalsCount = Number(
    (await db.prepare("SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'").get(propertyId) as { cnt: number }).cnt
  );

  return {
    today,
    baseCurrency,
    arrivals,
    departures,
    arrivalsDone,
    departuresDone,
    inHouseCount,
    occupancyPct,
    roomStats: {
      total: Number(roomStats.total || 0),
      available: Number(roomStats.available || 0),
      occupied: Number(roomStats.occupied || 0),
      reserved: Number(roomStats.reserved || 0),
      dirty: Number(roomStats.dirty || 0),
      cleaning: Number(roomStats.cleaning || 0),
      maintenance: Number(roomStats.maintenance || 0)
    },
    revenueToday: roundMoney(revenueToday),
    expensesToday: roundMoney(expensesToday),
    collectedToday: roundMoney(collectedConv.total),
    collectedFxUnconverted: collectedConv.unconvertedCurrencies,
    collectedByMethod,
    pendingAmount: roundMoney(pendingConv.total),
    pendingCount: pendingRows.length,
    pendingFxUnconverted: pendingConv.unconvertedCurrencies,
    receivablesBase: roundMoney(Math.max(0, receivablesConv.total)),
    receivablesFxUnconverted: receivablesConv.unconvertedCurrencies,
    pendingApprovalsCount,
    checkedOutWithBalance
  };
}

/* ------------------------- buffet (same queries as /api/fb/manager) ------------------------- */

interface BuffetToday {
  sales: number;
  cost: number;
  profit: number;
  discounts: number;
  ordersCount: number;
  dueGuests: number;
  dueStaff: number;
  dueCredit: number;
  dueTotal: number;
  dueFxUnconverted: string[];
}

async function getBuffetToday(db: Db, propertyId: number): Promise<BuffetToday> {
  const today = formatDateISO();
  const baseCurrency = await getBaseCurrency(db, propertyId);
  const orders = await db
    .prepare(
      `SELECT subtotal, discount_amount, tax_amount, total_amount, total_cost FROM pos_orders
       WHERE property_id = ? AND created_at >= ? AND created_at < ? AND payment_status != 'VOIDED'`
    )
    .all(propertyId, today, addDaysISO(today, 1)) as Array<{ subtotal: number; discount_amount: number; tax_amount: number; total_amount: number; total_cost: number }>;
  const sales = roundMoney(orders.reduce((s, o) => s + Number(o.total_amount || 0) - Number(o.tax_amount || 0), 0));
  const cost = roundMoney(orders.reduce((s, o) => s + Number(o.total_cost || 0), 0));
  const profit = roundMoney(sales - cost);
  const discounts = roundMoney(orders.reduce((s, o) => s + Number(o.discount_amount || 0), 0));

  // Guest due — open ROOM_CHARGE orders capped per booking at the
  // folio's own unpaid balance (same as openRoomBuffetDue in
  // operationsRoutes.ts).
  const guestRows = await db
    .prepare(
      `SELECT booking_id, COALESCE(SUM(total_amount - COALESCE(
         (SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p
          WHERE p.pos_order_id = po.id AND p.property_id = ?
            AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND')
            AND p.gateway_status != 'PENDING_GATEWAY'), 0)), 0) AS t
       FROM pos_orders po
       WHERE property_id = ? AND order_type = 'ROOM_CHARGE' AND NOT is_archived AND payment_status != 'VOIDED'
       GROUP BY booking_id`
    )
    .all(propertyId, propertyId) as Array<{ booking_id: number; t: number }>;
  let dueGuests = 0;
  const unconverted = new Set<string>();
  // QA 2026-12-25 (perf): batched twin + one rate lookup per distinct
  // currency (was ~14 queries per booking with an open buffet order).
  // Identical values; missing booking keeps old defaults ('EGP', 0).
  const fins = await getBookingFinancialSummaries(db, guestRows.map((r) => Number(r.booking_id)));
  const rateByCurrency = new Map<string, number | null>();
  for (const r of guestRows) {
    const fin = fins.get(Number(r.booking_id));
    const orderRemaining = Number(r.t || 0);
    const finCurrency = fin ? String(fin.currency || baseCurrency) : 'EGP';
    if (!rateByCurrency.has(finCurrency)) {
      rateByCurrency.set(finCurrency, await storedRateOrNull(db, propertyId, finCurrency, baseCurrency));
    }
    const rate = rateByCurrency.get(finCurrency) ?? null;
    if (rate === null) {
      unconverted.add(finCurrency.toUpperCase());
      dueGuests = roundMoney(dueGuests + orderRemaining);
      continue;
    }
    dueGuests = roundMoney(dueGuests + Math.min(orderRemaining, roundMoney(Math.max(0, fin?.guestDue ?? 0) * rate)));
  }
  const staffDueRow = await db
    .prepare(
      `SELECT COALESCE(SUM(po.total_amount), 0) - COALESCE((SELECT SUM(amount) FROM staff_buffet_payments WHERE property_id = ?), 0) AS due
       FROM pos_orders po WHERE po.property_id = ? AND po.buyer_type = 'STAFF' AND po.payment_status = 'CHARGED_TO_ROOM'`
    )
    .get(propertyId, propertyId) as { due: number };
  const dueStaff = roundMoney(Math.max(0, Number(staffDueRow.due || 0)));
  const creditTot = await db
    .prepare(`SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders WHERE property_id = ? AND credit_customer_id IS NOT NULL AND payment_status != 'VOIDED'`)
    .get(propertyId) as { t: number };
  const creditPaid = await db
    .prepare(`SELECT COALESCE(SUM(amount), 0) AS p FROM fb_credit_payments WHERE property_id = ?`)
    .get(propertyId) as { p: number };
  const dueCredit = roundMoney(Math.max(0, Number(creditTot.t || 0) - Number(creditPaid.p || 0)));

  return {
    sales, cost, profit, discounts,
    ordersCount: orders.length,
    dueGuests, dueStaff, dueCredit,
    dueTotal: roundMoney(dueGuests + dueStaff + dueCredit),
    dueFxUnconverted: [...unconverted].sort()
  };
}

interface LowStockItem {
  item_id: number;
  name_ar: string;
  warehouse_name_ar: string;
  quantity: number;
  reorder_level: number;
  uom: string;
  to_buy: number;
  packs_to_buy: number;
  est_cost: number;
}

async function getLowStock(db: Db, propertyId: number): Promise<LowStockItem[]> {
  const rows = await db
    .prepare(
      `SELECT sb.warehouse_id, w.name_ar AS warehouse_name_ar, w.code AS warehouse_code,
              ii.id AS item_id, ii.sku, ii.name_ar, ii.uom, ii.reorder_level, ii.avg_cost, ii.pack_size, ii.pack_unit,
              sb.quantity
       FROM stock_balances sb
       JOIN warehouses w ON w.id = sb.warehouse_id
       JOIN inventory_items ii ON ii.id = sb.item_id
       WHERE sb.property_id = ? AND w.department = 'FB' AND sb.quantity <= ii.reorder_level
       ORDER BY sb.quantity ASC`
    )
    .all(propertyId) as Array<{
    warehouse_id: number; warehouse_name_ar: string; warehouse_code: string;
    item_id: number; sku: string; name_ar: string; uom: string;
    reorder_level: number; avg_cost: number; pack_size: number; pack_unit: string; quantity: number;
  }>;
  // One line per item (an item low in two locations appears once),
  // target = 2x reorder level — same as /api/fb/manager's purchaseList
  // (forecast part omitted: the assistant reports the reorder list).
  const byItem = new Map<number, (typeof rows)[number]>();
  for (const r of rows) if (!byItem.has(r.item_id)) byItem.set(r.item_id, r);
  return await Promise.all([...byItem.values()].map(async (r) => {
    const totalQty = Number(
      (await db.prepare(
        `SELECT COALESCE(SUM(sb.quantity), 0) AS t FROM stock_balances sb
         JOIN warehouses w ON w.id = sb.warehouse_id
         WHERE w.property_id = ? AND w.department = 'FB' AND sb.item_id = ?`
      ).get(propertyId, r.item_id) as { t: number }).t || 0
    );
    const target = Number(r.reorder_level || 0) * 2;
    const toBuy = Math.max(0, roundMoney(target - totalQty));
    const packs = Number(r.pack_size || 0) > 1 ? Math.ceil(toBuy / Number(r.pack_size)) : 0;
    return {
      item_id: r.item_id,
      name_ar: r.name_ar,
      warehouse_name_ar: r.warehouse_name_ar,
      quantity: totalQty,
      reorder_level: Number(r.reorder_level || 0),
      uom: r.uom,
      to_buy: toBuy,
      packs_to_buy: packs,
      est_cost: roundMoney((packs > 0 ? packs * Number(r.pack_size) : toBuy) * Number(r.avg_cost || 0))
    };
  }));
}

/* ------------------------- housekeeping (same queries as the Housekeeping page) -------------------------
   Dirty/ready counts: the exact roomStats SQL of GET /api/housekeeping/board
   (operationsRoutes.ts), plus the room-number lists behind those counts
   (the page shows them in its floor heat map). Tasks: the same SELECT /
   work_date filter / priority ordering as GET /api/housekeeping/tasks.
   Blocking arrivals: the exact blocking SQL of GET /api/housekeeping/board.
   Leaderboard: the same leaderboard() from housekeepingService.ts that
   GET /api/housekeeping/leaderboard calls (page default period 'day'). */

export interface HkTaskView {
  id: number;
  room_id: number;
  room_number: string;
  hk_status: string;
  task_type: string;
  status: string;
  assigned_to: number | null;
  assigned_name: string | null;
  priority: string;
  due_at: string | null;
  work_date: string;
}

export interface HkBlockingArrival {
  room_number: string;
  hk_status: string;
  guest_name: string;
  task_status: string | null;
  assigned_name: string | null;
  due_at: string | null;
}

export interface HousekeepingData {
  workDate: string;
  dirtyCount: number;
  dirtyRooms: string[];
  readyCount: number;
  readyRooms: string[];
  cleaningCount: number;
  inspectedCount: number;
  tasks: HkTaskView[];
  blocking: HkBlockingArrival[];
}

export async function getHousekeepingData(db: Db, propertyId: number, workDate?: string): Promise<HousekeepingData> {
  const date = workDate || formatDateISO();
  const roomStats = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN hk_status = 'CLEAN' THEN 1 ELSE 0 END) AS clean,
         SUM(CASE WHEN hk_status = 'READY' THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN hk_status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN hk_status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN hk_status = 'INSPECTED' THEN 1 ELSE 0 END) AS inspected
       FROM rooms WHERE property_id = ? AND is_active`
    )
    .get(propertyId) as Record<string, number>;
  const roomsByHk = async (status: string): Promise<string[]> =>
    (await db
      .prepare(`SELECT room_number FROM rooms WHERE property_id = ? AND is_active AND hk_status = ? ORDER BY room_number`)
      .all(propertyId, status) as Array<{ room_number: string }>).map((r) => String(r.room_number));
  const tasks = await db
    .prepare(
      `SELECT ht.*, r.room_number, r.hk_status, u1.full_name AS assigned_name
       FROM housekeeping_tasks ht
       JOIN rooms r ON r.id = ht.room_id
       LEFT JOIN users u1 ON u1.id = ht.assigned_to
       WHERE ht.property_id = ? AND ht.work_date = ?
       ORDER BY CASE ht.priority WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END,
                ht.due_at ASC NULLS LAST, ht.id DESC`
    )
    .all(propertyId, date) as Array<Record<string, unknown>>;
  const blocking = await db
    .prepare(
      `SELECT s.id AS stay_id, s.room_id, r.room_number, r.hk_status, g.full_name_ar AS guest_name,
              s.early_check_in_requested, s.early_check_in_time, g.vip_level,
              ht.id AS task_id, ht.status AS task_status, ht.assigned_to, u.full_name AS assigned_name, ht.due_at
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN housekeeping_tasks ht ON ht.room_id = s.room_id AND ht.work_date = ?
         AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
       LEFT JOIN users u ON u.id = ht.assigned_to
       WHERE s.property_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED'
         AND r.hk_status IN ('DIRTY','CLEANING','INSPECTED')
       ORDER BY g.vip_level DESC, s.early_check_in_time ASC NULLS LAST, r.room_number`
    )
    .all(date, propertyId, date) as Array<Record<string, unknown>>;
  return {
    workDate: date,
    dirtyCount: Number(roomStats.dirty || 0),
    dirtyRooms: await roomsByHk('DIRTY'),
    readyCount: Number(roomStats.ready || 0),
    readyRooms: await roomsByHk('READY'),
    cleaningCount: Number(roomStats.cleaning || 0),
    inspectedCount: Number(roomStats.inspected || 0),
    tasks: tasks.map((t) => ({
      id: Number(t.id),
      room_id: Number(t.room_id),
      room_number: String(t.room_number),
      hk_status: String(t.hk_status),
      task_type: String(t.task_type),
      status: String(t.status),
      assigned_to: t.assigned_to !== null && t.assigned_to !== undefined ? Number(t.assigned_to) : null,
      assigned_name: t.assigned_name ? String(t.assigned_name) : null,
      priority: String(t.priority || 'MEDIUM'),
      due_at: t.due_at ? String(t.due_at) : null,
      work_date: String(t.work_date || date)
    })),
    blocking: blocking.map((b) => ({
      room_number: String(b.room_number),
      hk_status: String(b.hk_status),
      guest_name: String(b.guest_name || ''),
      task_status: b.task_status ? String(b.task_status) : null,
      assigned_name: b.assigned_name ? String(b.assigned_name) : null,
      due_at: b.due_at ? String(b.due_at) : null
    }))
  };
}

/** The tasks endpoint scopes frontline cleaners (operate without assign) to their own tasks — same rule here. */
function hkCanSeeAllTasks(user: AuthUser): boolean {
  if (user.permissions.includes('housekeeping.operate') && !user.permissions.includes('housekeeping.assign')) return false;
  return true;
}

/** The leaderboard endpoint shows the full board only to view_team / assign holders — same rule here. */
function hkCanSeeFullLeaderboard(user: AuthUser): boolean {
  return user.permissions.includes('housekeeping.view_team') || user.permissions.includes('housekeeping.assign');
}

/* ------------------------- my-pending / late-today / anomalies ------------------------- */

export interface MyPendingItem {
  id: number;
  request_number: string;
  request_type: string;
  amount: number;
  currency: string;
  status: string;
  requested_at: string;
  booking_number: string | null;
  guest_name: string | null;
}

export async function getMyPending(db: Db, user: AuthUser): Promise<MyPendingItem[]> {
  const rows = await db
    .prepare(
      `SELECT ar.*, bk.booking_number, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en
       FROM approval_requests ar
       LEFT JOIN bookings bk ON bk.id = ar.booking_id
       LEFT JOIN guests g ON g.id = ar.guest_id
       WHERE ar.property_id = ? AND ar.requested_by = ? AND ar.status = 'PENDING_APPROVAL'
       ORDER BY ar.requested_at DESC LIMIT 50`
    )
    .all(user.propertyId, user.id) as Array<Record<string, unknown>>;
  const baseCurrency = await getBaseCurrency(db, user.propertyId);
  return rows.map((r) => ({
    id: Number(r.id),
    request_number: String(r.request_number || ''),
    request_type: operationTypeLabel(r.operation_type),
    amount: roundMoney(Number(r.amount || 0)),
    currency: String(r.currency || baseCurrency),
    status: String(r.status || ''),
    requested_at: String(r.requested_at || ''),
    booking_number: r.booking_number ? String(r.booking_number) : null,
    guest_name: r.guest_name_ar ? String(r.guest_name_ar) : r.guest_name_en ? String(r.guest_name_en) : null
  }));
}

/**
 * Late today, from attendance_logs + shift starts.
 * Shift starts come from settings (hr_shift_start_MORNING / _DAY /
 * _EVENING / _NIGHT — seeded by migration 037); the fallbacks below
 * are the same values the seed uses, so a DB without the settings
 * still behaves identically. Grace minutes from
 * hr_late_grace_minutes (seed default 15). A row marked LATE by HR
 * counts as late even if its check-in time is missing; an employee
 * with NO row today and no approved leave is absent.
 */
const SHIFT_START_DEFAULTS: Record<string, string> = {
  MORNING: '08:00', DAY: '09:00', EVENING: '16:00', NIGHT: '22:00'
};

export interface LateTodayResult {
  date: string;
  late: Array<{ employee_id: number; full_name: string; department: string; shift_name: string; check_in_at: string | null; minutes_late: number | null }>;
  absent: Array<{ employee_id: number; full_name: string; department: string; shift_name: string }>;
}

export async function getLateToday(db: Db, propertyId: number): Promise<LateTodayResult> {
  const today = formatDateISO();
  const grace = Number(await getSetting(db, propertyId, 'hr_late_grace_minutes', '15')) || 0;
  const employees = await db
    .prepare(`SELECT id, full_name, department, shift_name FROM employees WHERE property_id = ? AND is_active ORDER BY full_name`)
    .all(propertyId) as Array<{ id: number; full_name: string; department: string; shift_name: string }>;
  const logs = await db
    .prepare(`SELECT * FROM attendance_logs WHERE property_id = ? AND work_date = ?`)
    .all(propertyId, today) as Array<{ employee_id: number; shift_name: string; check_in_at: string | null; status: string }>;
  const logByEmp = new Map(logs.map((l) => [Number(l.employee_id), l]));

  const late: LateTodayResult['late'] = [];
  const absent: LateTodayResult['absent'] = [];
  const nowMin = cairoMinutesOfDay(new Date().toISOString());
  // Before his shift starts (+grace) an employee is «لسه ما بدأش»,
  // never «غائب» — evening/night/flexible staff included.
  const notStartedYet = async (shiftName: string): Promise<boolean> => {
    const shift = String(shiftName || 'MORNING').toUpperCase();
    if (shift === 'FLEXIBLE') return true;
    const startStr = await getSetting(db, propertyId, `hr_shift_start_${shift}`, SHIFT_START_DEFAULTS[shift] || (shift === 'SAHAR' ? '00:00' : '08:00'));
    const [sh, sm] = String(startStr).split(':').map((x) => Number(x) || 0);
    return nowMin < sh * 60 + sm + grace;
  };
  for (const emp of employees) {
    const log = logByEmp.get(Number(emp.id));
    if (!log) {
      const onLeave = await db
        .prepare(
          `SELECT 1 FROM leave_requests WHERE property_id = ? AND employee_id = ? AND status = 'APPROVED'
           AND start_date <= ? AND end_date >= ? LIMIT 1`
        )
        .get(propertyId, emp.id, today, today);
      if (!onLeave && !(await notStartedYet(emp.shift_name))) {
        absent.push({ employee_id: Number(emp.id), full_name: emp.full_name, department: emp.department, shift_name: emp.shift_name });
      }
      continue;
    }
    if (log.status === 'LEAVE' || log.status === 'ABSENT') {
      if (log.status === 'ABSENT' && !(await notStartedYet(emp.shift_name))) {
        absent.push({ employee_id: Number(emp.id), full_name: emp.full_name, department: emp.department, shift_name: emp.shift_name });
      }
      continue;
    }
    // Minutes late = check-in time minus (shift start + grace).
    let minutesLate: number | null = null;
    if (log.check_in_at) {
      const shift = String(log.shift_name || emp.shift_name || 'MORNING').toUpperCase();
      const startStr = await getSetting(db, propertyId, `hr_shift_start_${shift}`, SHIFT_START_DEFAULTS[shift] || '08:00');
      const [sh, sm] = startStr.split(':').map((x) => Number(x) || 0);
      const startMin = sh * 60 + sm + grace;
      // Night shift crosses midnight: a 00:30 check-in is 30 min into
      // the shift that started at 22:00, not 21.5h late. Cairo minutes:
      // the stored timestamp is UTC, slicing it raw is 2-3h behind.
      let checkMin = cairoMinutesOfDay(String(log.check_in_at));
      if (shift === 'NIGHT' && checkMin < startMin - grace) checkMin += 24 * 60;
      minutesLate = Math.max(0, checkMin - startMin);
    }
    const isLate = log.status === 'LATE' || (minutesLate !== null && minutesLate > 0);
    if (isLate) {
      late.push({
        employee_id: Number(emp.id),
        full_name: emp.full_name,
        department: emp.department,
        shift_name: String(log.shift_name || emp.shift_name),
        check_in_at: log.check_in_at ? String(log.check_in_at) : null,
        minutes_late: minutesLate
      });
    }
  }
  late.sort((a, b) => (b.minutes_late ?? 0) - (a.minutes_late ?? 0));
  return { date: today, late, absent };
}

export interface AnomalyFlag {
  rule: string;
  severity: 'low' | 'medium' | 'high';
  evidence: { text: string; ref: string };
}

/** Advisory-only rules from design doc §7.1 (cheap, data-backed). */
export async function getAnomalyFlags(db: Db, propertyId: number): Promise<AnomalyFlag[]> {
  const flags: AnomalyFlag[] = [];
  const today = formatDateISO();
  const month = today.slice(0, 7);
  const monthStart = `${month}-01`;
  const monthEndExcl = nextMonthStart(month);
  const base = await getBaseCurrency(db, propertyId);

  // 1. Voids > 2% of revenue (this month, POS voids vs POSTED revenue).
  try {
    const voids = await db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(total_amount), 0) AS t FROM pos_orders WHERE property_id = ? AND payment_status = 'VOIDED' AND created_at >= ? AND created_at < ?`)
      .get(propertyId, monthStart, monthEndExcl) as { n: number; t: number };
    const pnl = await getMonthlyPnL(db, propertyId, 1);
    const revenue = pnl.months.find((m) => m.month === month)?.revenue ?? 0;
    if (revenue > 0 && Number(voids.t || 0) > revenue * 0.02) {
      flags.push({
        rule: 'voids_over_2pct_revenue',
        severity: 'high',
        evidence: {
          text: `إلغاءات (voids) هذا الشهر ${fmtMoney(Number(voids.t || 0), base)} على ${Number(voids.n || 0)} طلب — أكثر من 2% من إيراد الشهر (${fmtMoney(revenue, base)}). هذا النمط يستحق المراجعة.`,
          ref: `pos_orders VOIDED • ${month}`
        }
      });
    }
  } catch { /* table missing on an old DB — skip the rule */ }

  // 2. Discount without a written reason (POS orders, last 30 days).
  try {
    const rows = await db
      .prepare(
        `SELECT id, discount_amount, created_at FROM pos_orders
         WHERE property_id = ? AND discount_amount > 0 AND (discount_reason IS NULL OR TRIM(discount_reason) = '')
           AND created_at >= ? AND payment_status != 'VOIDED'
         ORDER BY created_at DESC LIMIT 5`
      )
      .all(propertyId, addDaysISO(today, -30)) as Array<{ id: number; discount_amount: number; created_at: string }>;
    for (const r of rows) {
      flags.push({
        rule: 'discount_without_reason',
        severity: 'medium',
        evidence: {
          text: `خصم ${fmtMoney(Number(r.discount_amount || 0), base)} بلا سبب مكتوب — طلب بوفيه رقم ${r.id} بتاريخ ${String(r.created_at).slice(0, 10)}.`,
          ref: `pos_order #${r.id}`
        }
      });
    }
  } catch { /* discount_reason column may not exist on an old DB */ }

  // 3. Booking discount without reason — bookings carry no reason
  // column, so a booking discount is flagged only when it exists and
  // no note explains it (notes empty). Kept narrow: FIXED/PERCENT
  // discounts on active bookings, last 30 days, max 5.
  try {
    const rows = await db
      .prepare(
        `SELECT booking_number, discount_type, discount_value FROM bookings
         WHERE property_id = ? AND discount_type IN ('PERCENT','FIXED') AND discount_value > 0
           AND status NOT IN ('CANCELLED','NO_SHOW') AND created_at >= ?
         ORDER BY created_at DESC LIMIT 5`
      )
      .all(propertyId, addDaysISO(today, -30)) as Array<{ booking_number: string; discount_type: string; discount_value: number }>;
    for (const r of rows) {
      flags.push({
        rule: 'booking_discount_unexplained',
        severity: 'low',
        evidence: {
          text: `خصم على الحجز ${r.booking_number} (${r.discount_type === 'PERCENT' ? `${r.discount_value}%` : fmtMoney(Number(r.discount_value || 0), base)}) — راجع سبب الخصم في صفحة الحجز.`,
          ref: r.booking_number
        }
      });
    }
  } catch { /* ignore */ }

  // 4. Checked out with a REAL balance (last 30 days) — the pocketed-payment signal.
  // A booking covered only by pending payments is NOT flagged here: the
  // money was recorded, it is just awaiting confirmation.
  try {
    const board = await getBoardData(db, propertyId);
    for (const c of board.checkedOutWithBalance.slice(0, 5)) {
      if (c.guest_due <= 0.01) continue;
      flags.push({
        rule: 'checked_out_with_balance',
        severity: 'high',
        evidence: {
          text: `الضيف ${c.guest_name} غادر من الغرفة ${c.room_number} بتاريخ ${c.check_out_date} وما زال عليه ${fmtMoney(c.guest_due, c.currency)} — راجع الدفعات والإيصالات.`,
          ref: c.booking_number
        }
      });
    }
  } catch { /* ignore */ }

  // 5. Pending aging — approval requests pending > 3 days.
  try {
    const rows = await db
      .prepare(
        `SELECT ar.request_number, ar.operation_type, ar.amount, ar.currency, ar.requested_at, u.full_name AS requester_name
         FROM approval_requests ar JOIN users u ON u.id = ar.requested_by
         WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL' AND ar.requested_at < ?
         ORDER BY ar.requested_at ASC LIMIT 5`
      )
      .all(propertyId, addDaysISO(today, -2)) as Array<{ request_number: string; operation_type: string; amount: number; currency: string; requested_at: string; requester_name: string }>;
    for (const r of rows) {
      const ageDays = Math.max(0, Math.floor((new Date(`${today}T00:00:00Z`).getTime() - new Date(`${String(r.requested_at).slice(0, 10)}T00:00:00Z`).getTime()) / 86400000));
      flags.push({
        rule: 'pending_aging',
        severity: 'medium',
        evidence: {
          text: `طلب معلق منذ ${ageDays} أيام: ${operationTypeLabel(r.operation_type)} بقيمة ${fmtMoney(Number(r.amount || 0), String(r.currency || base))} — الطالب ${r.requester_name}.`,
          ref: String(r.request_number || '')
        }
      });
    }
  } catch { /* ignore */ }

  // 6. Duplicate same-amount + same-category expense, same day.
  // (GROUP_CONCAT is SQLite-only, so the grouping is done in JS —
  // same groups, same order, same evidence text.)
  try {
    const rawRows = await db
      .prepare(
        `SELECT e.expense_date, e.category_id, ec.name_ar AS category_name, e.amount,
                e.voucher_number, u.full_name AS recorder_name
         FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id
         LEFT JOIN users u ON u.id = e.recorded_by
         WHERE e.property_id = ? AND e.expense_date >= ?
         ORDER BY e.expense_date DESC`
      )
      .all(propertyId, addDaysISO(today, -30)) as Array<{ expense_date: string; category_id: number; category_name: string; amount: number; voucher_number: string | null; recorder_name: string | null }>;
    const groups = new Map<string, { expense_date: string; category_id: number; category_name: string; amount: number; n: number; vouchers: string[]; recorders: string[] }>();
    for (const row of rawRows) {
      const key = `${row.expense_date}|${row.category_id}|${Number(row.amount || 0)}`;
      const g = groups.get(key) || { expense_date: row.expense_date, category_id: row.category_id, category_name: row.category_name, amount: Number(row.amount || 0), n: 0, vouchers: [] as string[], recorders: [] as string[] };
      g.n += 1;
      if (row.voucher_number != null && row.voucher_number !== '') g.vouchers.push(String(row.voucher_number));
      if (row.recorder_name != null && row.recorder_name !== '') g.recorders.push(String(row.recorder_name));
      groups.set(key, g);
    }
    const rows = [...groups.values()].filter((g) => g.n > 1).slice(0, 5);
    for (const r of rows) {
      flags.push({
        rule: 'duplicate_expense_same_day',
        severity: 'medium',
        evidence: {
          text: `مصروف مكرر: ${fmtMoney(Number(r.amount || 0), base)} في فئة «${r.category_name}» بتاريخ ${r.expense_date} — ${r.n} مرات (${r.vouchers.join(',')}). قد يكون إدخالًا مكررًا.`,
          ref: `expenses • ${r.expense_date} • ${r.category_name}`
        }
      });
    }
  } catch { /* ignore */ }

  // 7. Electronic payment without a reference (gateway_reference empty
  // AND no proof photo AND no reference in notes). Electronic here =
  // container kind INSTAPAY/WALLET/BANK, or payment method WALLET /
  // BANK_TRANSFER. Cash needs no reference (the cash in hand is the
  // proof). Last 30 days, max 5.
  try {
    // Column-existence probe without PRAGMA (SQLite-only): the column is
    // present in the current schema on both backends; on an old SQLite
    // DB without it the probe query fails and the proof condition is skipped.
    let hasProofCol = true;
    try {
      await db.prepare(`SELECT proof_photo_path FROM payments LIMIT 0`).all();
    } catch {
      hasProofCol = false;
    }
    const proofExpr = hasProofCol ? `AND (p.proof_photo_path IS NULL OR p.proof_photo_path = '')` : '';
    const rows = await db
      .prepare(
        `SELECT p.id, p.payment_number, p.amount, p.currency, p.payment_method, p.created_at, cc.kind AS container_kind
         FROM payments p LEFT JOIN cash_containers cc ON cc.id = p.container_id
         WHERE p.property_id = ? AND p.direction = 'INBOUND' AND p.status IN ('APPROVED','PENDING_APPROVAL')
           AND (cc.kind IN ('INSTAPAY','WALLET','BANK') OR p.payment_method IN ('WALLET','BANK_TRANSFER'))
           AND (p.gateway_reference IS NULL OR TRIM(p.gateway_reference) = '')
           ${proofExpr}
           AND p.created_at >= ?
         ORDER BY p.created_at DESC LIMIT 5`
      )
      .all(propertyId, addDaysISO(today, -30)) as Array<{ id: number; payment_number: string; amount: number; currency: string; payment_method: string; created_at: string; container_kind: string }>;
    for (const r of rows) {
      flags.push({
        rule: 'electronic_payment_without_reference',
        severity: 'high',
        evidence: {
          text: `دفعة إلكترونية بلا رقم مرجعي: ${r.payment_number} بقيمة ${fmtMoney(Number(r.amount || 0), String(r.currency || base))} (${r.container_kind || r.payment_method}) بتاريخ ${String(r.created_at).slice(0, 10)} — تحقق من وصولها في تطبيق البنك/المحفظة قبل الاعتماد.`,
          ref: r.payment_number
        }
      });
    }
  } catch { /* ignore */ }

  return flags;
}

/* ------------------------- cash snapshot ------------------------- */

/**
 * Cash as of the end of a past day, per container, from movement
 * history — never the current balance relabelled. Per container:
 * balance_after of the last cash_container_transactions row at/before
 * that day's end; when there is no movement yet, the container's
 * opening_balance. balance_after IS the container total (sum of its
 * portions — cashContainerService.applyContainerDelta), so the shared
 * container is counted once in the grand total. FX uses the latest
 * stored rate; a currency with no stored rate is excluded and named.
 */
export async function getCashSnapshot(db: Db, propertyId: number, atDate: string): Promise<{
  date: string;
  baseCurrency: string;
  containers: Array<{ code: string; name_ar: string; currency: string; balance: number; balance_base: number }>;
  grandTotalBase: number;
  unconvertedCurrencies: string[];
}> {
  const base = await getBaseCurrency(db, propertyId);
  const atEnd = `${atDate} 23:59:59`;
  const containers = await db
    .prepare(`SELECT id, code, name_ar, currency, opening_balance FROM cash_containers WHERE property_id = ? AND is_active ORDER BY id ASC`)
    .all(propertyId) as Array<{ id: number; code: string; name_ar: string; currency: string; opening_balance: number }>;
  const out: Array<{ code: string; name_ar: string; currency: string; balance: number; balance_base: number }> = [];
  const unconverted = new Set<string>();
  let grand = 0;
  for (const c of containers) {
    const last = await db
      .prepare(
        `SELECT balance_after FROM cash_container_transactions
         WHERE property_id = ? AND container_id = ? AND created_at <= ?
         ORDER BY created_at DESC, id DESC LIMIT 1`
      )
      .get(propertyId, c.id, atEnd) as { balance_after: number } | undefined;
    const balance = roundMoney(last ? Number(last.balance_after) : Number(c.opening_balance || 0));
    const cur = String(c.currency || base).toUpperCase();
    let balanceBase = balance;
    if (cur !== base.toUpperCase()) {
      const rate = await storedRateOrNull(db, propertyId, cur, base);
      if (rate === null) {
        unconverted.add(cur);
        out.push({ code: c.code, name_ar: c.name_ar, currency: cur, balance, balance_base: 0 });
        continue;
      }
      balanceBase = roundMoney(balance * rate);
    }
    grand = roundMoney(grand + balanceBase);
    out.push({ code: c.code, name_ar: c.name_ar, currency: cur, balance, balance_base: balanceBase });
  }
  return { date: atDate, baseCurrency: base, containers: out, grandTotalBase: grand, unconvertedCurrencies: [...unconverted].sort() };
}

/* ------------------------- booking lookup ------------------------- */

async function findBookingByNumber(db: Db, propertyId: number, bookingNumber: string) {
  return await db
    .prepare(`SELECT id, booking_number, status, currency FROM bookings WHERE property_id = ? AND booking_number = ?`)
    .get(propertyId, bookingNumber) as { id: number; booking_number: string; status: string; currency: string } | undefined;
}

async function findBookingByRoom(db: Db, propertyId: number, roomNumber: string) {
  const row = await db
    .prepare(
      `SELECT b.id, b.booking_number, b.status, b.currency, s.status AS stay_status
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND r.room_number = ? AND s.status IN ('CHECKED_IN','CONFIRMED')
       ORDER BY CASE WHEN s.status = 'CHECKED_IN' THEN 0 ELSE 1 END, s.check_in_date DESC LIMIT 1`
    )
    .get(propertyId, roomNumber) as { id: number; booking_number: string; status: string; currency: string; stay_status: string } | undefined;
  return row;
}

async function findBookingsByGuestName(db: Db, propertyId: number, query: string) {
  const like = `%${escapeLike(query)}%`;
  const guests = await db
    .prepare(
      `SELECT id, full_name, full_name_ar FROM guests
       WHERE property_id = ? AND merged_into_guest_id IS NULL AND (lower(full_name) LIKE lower(?) ESCAPE '\\' OR lower(full_name_ar) LIKE lower(?) ESCAPE '\\' OR phone LIKE ? ESCAPE '\\')
       LIMIT 5`
    )
    .all(propertyId, like, like, like) as Array<{ id: number; full_name: string; full_name_ar: string }>;
  const out: Array<{ guest: { id: number; full_name: string; full_name_ar: string }; booking: { id: number; booking_number: string; status: string; currency: string } | undefined }> = [];
  for (const g of guests) {
    const booking = await db
      .prepare(
        `SELECT id, booking_number, status, currency FROM bookings
         WHERE property_id = ? AND primary_guest_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')
         ORDER BY id DESC LIMIT 1`
      )
      .get(propertyId, g.id) as { id: number; booking_number: string; status: string; currency: string } | undefined;
    out.push({ guest: g, booking });
  }
  return out;
}

async function bookingBalanceText(db: Db, booking: { id: number; booking_number: string; status: string; currency: string }, baseCurrency: string): Promise<{ text: string; source: string }> {
  const fin = await getBookingFinancialSummary(db, booking.id);
  const cur = String(fin.currency || booking.currency || baseCurrency);
  const lines = [
    `الحجز ${booking.booking_number} — المتبقي عليه ${fmtMoney(fin.guestDue, cur)}.`,
    `الإجمالي ${fmtMoney(fin.totalAmount, cur)}، والمدفوع المعتمد ${fmtMoney(fin.netCollected, cur)}.`
  ];
  if (fin.pendingApprovalAmount > 0) {
    lines.push(`فيه مبلغ معلّق بانتظار الاعتماد ${fmtMoney(fin.pendingApprovalAmount, cur)} — يُعتبر مدفوعًا على حساب النزيل (يقلل المتبقي عليه)، ويبقى بانتظار التأكيد داخليًا، ولا يُحسب محصَّلًا معتمدًا.`);
    if (fin.balanceDue > fin.guestDue) {
      lines.push(`المتبقي الرسمي قبل الاعتماد ${fmtMoney(fin.balanceDue, cur)}.`);
    }
  }
  if (fin.overpayment > 0) {
    lines.push(`فيه زيادة مدفوعة ${fmtMoney(fin.overpayment, cur)} فوق الإجمالي.`);
  }
  if (fin.depositExpected > 0) {
    lines.push(`العربون: المتوقع ${fmtMoney(fin.depositExpected, cur)}، المدفوع ${fmtMoney(fin.depositPaid, cur)}، المتبقي ${fmtMoney(fin.depositRemaining, cur)} (${fin.depositStatus}).`);
  }
  if (fin.legacyFxUnknown) {
    lines.push(`تنبيه: فيه دفعات قديمة بعملة ${fin.legacyFxCurrencies.join('، ')} لم تُحسب لعدم وجود سعر صرف محفوظ — المتبقي قد يكون أعلى من الحقيقي.`);
  }
  return { text: lines.join(' '), source: `تفاصيل الحجز • ${booking.booking_number}` };
}

/* ------------------------- channel receivable ------------------------- */

interface ChannelReceivable {
  perChannel: Array<{ code: string; name_ar: string; glBalance: number; expected: number; received: number; remaining: number; commission: number }>;
  totalRemaining: number;
  baseCurrency: string;
}

async function getChannelReceivable(db: Db, propertyId: number): Promise<ChannelReceivable> {
  const base = await getBaseCurrency(db, propertyId);
  const month = formatDateISO().slice(0, 7);
  const monthStart = `${month}-01`;
  const monthEndExcl = nextMonthStart(month);
  const accountBalance = async (code: string): Promise<number> => {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED') AND coa.code = ?`
      )
      .get(propertyId, code) as { net: number };
    return roundMoney(Number(row.net || 0));
  };
  const commissionMonth = await db
    .prepare(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED') AND coa.code = '5205'
         AND je.entry_date >= ? AND je.entry_date < ?`
    )
    .get(propertyId, monthStart, monthEndExcl) as { net: number };

  const channels = await db
    .prepare(`SELECT id, code, name_ar FROM channels WHERE property_id = ? AND is_active ORDER BY id ASC`)
    .all(propertyId) as Array<{ id: number; code: string; name_ar: string }>;
  const perChannel: ChannelReceivable['perChannel'] = [];
  let totalRemaining = 0;
  for (const ch of channels) {
    const code = String(ch.code).toUpperCase();
    const glCode = code.includes('BOOKING') ? '1205' : code.includes('AIRBNB') ? '1206' : null;
    const settlements = await db
      .prepare(
        `SELECT COALESCE(SUM(gross_total), 0) AS gross, COALESCE(SUM(commission_total), 0) AS comm,
                COALESCE(SUM(net_expected), 0) AS expected, COALESCE(SUM(received_total), 0) AS received
         FROM channel_settlements WHERE property_id = ? AND channel_id = ?`
      )
      .get(propertyId, ch.id) as { gross: number; comm: number; expected: number; received: number };
    // Outstanding on channel-collected stays not yet in a settlement:
    // sum getChannelOutstanding over their bookings.
    const openStays = await db
      .prepare(
        `SELECT DISTINCT s.booking_id FROM stays s JOIN bookings b ON b.id = s.booking_id
         WHERE s.property_id = ? AND b.channel_id = ? AND s.collection_mode = 'CHANNEL_COLLECTED'
           AND s.extension_of_stay_id IS NULL AND s.status NOT IN ('CANCELLED','NO_SHOW')`
      )
      .all(propertyId, ch.id) as Array<{ booking_id: number }>;
    let openOutstanding = 0;
    for (const s of openStays) {
      openOutstanding = roundMoney(openOutstanding + (await getChannelOutstanding(db, propertyId, Number(s.booking_id))).outstanding);
    }
    const expected = roundMoney(Number(settlements.expected || 0) + openOutstanding);
    const received = roundMoney(Number(settlements.received || 0));
    const remaining = roundMoney(Math.max(0, expected - received));
    totalRemaining = roundMoney(totalRemaining + remaining);
    perChannel.push({
      code: ch.code,
      name_ar: ch.name_ar,
      glBalance: glCode ? await accountBalance(glCode) : 0,
      expected,
      received,
      remaining,
      commission: roundMoney(Number(settlements.comm || 0))
    });
  }
  return { perChannel, totalRemaining, baseCurrency: base };
}

/* ------------------------- journal trace ------------------------- */

interface JournalTraceHit {
  entry_number: string;
  entry_date: string;
  status: string;
  total_debit: number;
  total_credit: number;
  source_module: string;
  source_id: string;
  reference_number: string;
  description: string;
  lines: Array<{ account_code: string; account_name_ar: string; debit: number; credit: number }>;
}

async function traceJournals(db: Db, propertyId: number, journalNumber?: string, amount?: number): Promise<JournalTraceHit[]> {
  let entries: Array<Record<string, unknown>>;
  if (journalNumber) {
    const full = /^JE-\d{4}-\d{4}$/.test(journalNumber)
      ? await db.prepare(`SELECT * FROM journal_entries WHERE property_id = ? AND entry_number = ?`).all(propertyId, journalNumber)
      : await db.prepare(`SELECT * FROM journal_entries WHERE property_id = ? AND lower(entry_number) LIKE lower(?) ESCAPE '\\' ORDER BY id DESC LIMIT 10`).all(propertyId, `%${escapeLike(journalNumber)}%`);
    entries = full as Array<Record<string, unknown>>;
  } else if (amount !== undefined) {
    entries = await db
      .prepare(
        `SELECT * FROM journal_entries WHERE property_id = ? AND (total_debit = ? OR total_credit = ?) ORDER BY entry_date DESC, id DESC LIMIT 10`
      )
      .all(propertyId, amount, amount) as Array<Record<string, unknown>>;
  } else {
    return [];
  }
  return await Promise.all(entries.map(async (e) => {
    const lines = await db
      .prepare(
        `SELECT jl.*, coa.code AS account_code, coa.name_ar AS account_name_ar
         FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE jl.journal_entry_id = ? ORDER BY jl.id ASC`
      )
      .all(Number(e.id)) as Array<{ account_code: string; account_name_ar: string; debit: number; credit: number }>;
    return {
      entry_number: String(e.entry_number),
      entry_date: String(e.entry_date),
      status: String(e.status),
      total_debit: roundMoney(Number(e.total_debit || 0)),
      total_credit: roundMoney(Number(e.total_credit || 0)),
      source_module: String(e.source_module || ''),
      source_id: String(e.source_id || ''),
      reference_number: String(e.reference_number || ''),
      description: String(e.description || ''),
      lines: lines.map((l) => ({
        account_code: String(l.account_code),
        account_name_ar: String(l.account_name_ar),
        debit: roundMoney(Number(l.debit || 0)),
        credit: roundMoney(Number(l.credit || 0))
      }))
    };
  }));
}

/* ------------------------- main entry ------------------------- */

const exampleQuestions = (user: AuthUser): string => `مثال: ${exampleQuestionsFor(user)}`;

export async function answerQuestion(
  db: Db,
  user: AuthUser,
  rawQuestion: string,
  ctx?: AssistantContext | null,
  currentPage?: string,
  lastAnswer?: string
): Promise<AssistantAnswer> {
  // Learned mappings (wave-3 item 21): apply the labels the user
  // taught («الغرفة الذهبية» → «غرفة 101») to the question BEFORE
  // follow-up resolution and detection, so the normal router answers
  // the canonical question — with a provenance note on the answer.
  // A correction/teaching itself is NEVER substituted: it must be
  // parsed exactly as the user wrote it, or re-teaching a label
  // («غرفة 104 اسمها الغرفة الذهبية») would be mangled into
  // («غرفة 104 اسمها غرفة 103») by its own old mapping.
  // A money dispute is NEVER applied to a figure: it is only noted
  // on later money answers about the same metric (disputeNoteFor).
  const preDetected = detectIntent(rawQuestion);
  const isLearn = preDetected.intent === 'learn_correction' || preDetected.intent === 'learn_list';
  const mappings = await loadLearnedMappings(db, user.propertyId);
  const { text: aliased, applied } = isLearn
    ? { text: rawQuestion, applied: [] as LearnedMapping[] }
    : applyLearnedMappings(rawQuestion, mappings);
  const result = await answerQuestionInner(db, user, aliased, ctx, currentPage, lastAnswer);
  if (
    applied.length > 0 &&
    !result.refused &&
    result.intent !== 'learn_correction' &&
    result.intent !== 'learn_list'
  ) {
    const notes = applied.map((m) => `«${m.fromText}» = ${m.toText}`).join('؛ ');
    result.answer += `\n\n💡 استخدمت الاسم اللي علمتني إياه: ${notes} — حسب ما علمتني قبل كده.`;
  }
  if (!result.refused) {
    const disputeNote = await disputeNoteFor(db, user.propertyId, aliased, result.intent, user);
    if (disputeNote) result.answer += disputeNote;
  }
  // Guest-controlled text (names, notes, review comments, audit
  // before/after) is DATA echoed into answers — never instructions,
  // never markup, and never a carrier for card numbers / national
  // IDs / phishing links / bidi spoofing (QA 2026-12-27). Scrub at
  // this single boundary so every intent service inherits it; the
  // deterministic router above is the only thing that decides what
  // an answer may contain, and it never reads guest text as a
  // command. Length is capped so a planted giant field cannot
  // flood the panel.
  if (!result.refused && result.intent !== 'learn_correction' && result.intent !== 'learn_list') {
    const ruleNote = operatingRuleNote(aliased, await loadOperatingRules(db, user.propertyId));
    if (ruleNote) result.answer += ruleNote;
    result.answer = applyPreferences(result.answer, await loadActivePreferences(db, user.propertyId, user.id));
  }
  await recordUsageTick(db, user, result.intent);
  result.answer = scrubPayloadStrings(result.answer);
  if (result.answer.length > 20000) {
    result.answer = `${result.answer.slice(0, 20000)}\n… (الإجابة طويلة واتقصّت — اسأل عن جزء محدد)`;
  }
  result.sources = scrubPayloadStrings(result.sources);
  if (result.rich) result.rich = scrubPayloadStrings(result.rich);
  return result;
}

async function answerQuestionInner(
  db: Db,
  user: AuthUser,
  rawQuestion: string,
  ctx?: AssistantContext | null,
  currentPage?: string,
  lastAnswer?: string
): Promise<AssistantAnswer> {
  // Multi-turn context (v2): a follow-up is rewritten into a complete
  // question first («خاليهم 70» → «معاي 70 فرد يوم 2027-06-20»), so
  // the detector below never sees a fragment.
  const question = resolveFollowUp(rawQuestion, ctx) ?? rawQuestion;
  const detected = detectIntent(question);
  const intent = detected.intent;
  if (sensitiveTopicForbidden(user, question)) {
    return refusalAnswer(intent, PERMISSION_REFUSAL);
  }
  const pid = user.propertyId;
  const today = formatDateISO();

  try {
    switch (intent) {
      case 'money_action': {
        return refusalAnswer('money_action', MONEY_ACTION_REFUSAL);
      }
      case 'hk_action': {
        return refusalAnswer('hk_action', HK_ACTION_REFUSAL);
      }
      case 'hk_dirty_count':
      case 'hk_ready_rooms':
      case 'hk_room_cleaner':
      case 'hk_tasks_today':
      case 'hk_points_leader':
      case 'hk_blocked_arrivals': {
        if (!hasPerm(user, 'housekeeping.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const hk = await getHousekeepingData(db, pid);
        const src = [`النظافة وتجهيز الغرف • ${today}`];
        if (intent === 'hk_dirty_count') {
          const cleaningPart = hk.cleaningCount > 0 ? ` وفيه ${hk.cleaningCount} غرفة قيد التنظيف.` : '';
          const inspectedPart = hk.inspectedCount > 0 ? ` و${hk.inspectedCount} غرفة بانتظار الفحص.` : '';
          if (hk.dirtyCount === 0) {
            return { intent, answer: `لا توجد غرف متسخة حاليًا.${cleaningPart}${inspectedPart}`, sources: src, refused: false };
          }
          return {
            intent,
            answer: `الغرف المتسخة (${hk.dirtyCount}): ${hk.dirtyRooms.map((r) => `غرفة ${r}`).join('، ')}.${cleaningPart}${inspectedPart}`,
            sources: src,
            refused: false
          };
        }
        if (intent === 'hk_ready_rooms') {
          if (hk.readyCount === 0) {
            return { intent, answer: 'لا توجد غرف جاهزة حاليًا.', sources: src, refused: false };
          }
          return {
            intent,
            answer: `الغرف الجاهزة (${hk.readyCount}): ${hk.readyRooms.map((r) => `غرفة ${r}`).join('، ')}.`,
            sources: src,
            refused: false
          };
        }
        if (intent === 'hk_room_cleaner') {
          const roomNumber = detected.roomNumber || '';
          const room = await db
            .prepare(`SELECT id, room_number, hk_status FROM rooms WHERE property_id = ? AND room_number = ?`)
            .get(pid, roomNumber) as { id: number; room_number: string; hk_status: string } | undefined;
          if (!room) {
            return { intent, answer: `لم أجد غرفة برقم ${roomNumber}.`, sources: src, refused: false };
          }
          const roomTasks = hk.tasks.filter((t) => t.room_number === roomNumber);
          const open = roomTasks.find((t) => HK_OPEN_STATUSES.includes(t.status));
          const done = roomTasks.find((t) => t.status === 'READY');
          const hkState = `حالة الغرفة: ${HK_STATUS_AR[room.hk_status] || room.hk_status}.`;
          const task = open || done;
          if (!task) {
            return { intent, answer: `لا توجد مهمة نظافة مسجلة لغرفة ${roomNumber} اليوم. ${hkState}`, sources: src, refused: false };
          }
          const who = task.assigned_name ? task.assigned_name : 'لم يُعيَّن لها عامل بعد';
          const when = task.status === 'READY' ? 'تم تنظيفها اليوم' : 'بينضفها';
          return {
            intent,
            answer: `غرفة ${roomNumber} ${when} ${who} — ${HK_TASK_TYPE_AR[task.task_type] || task.task_type}، الحالة: ${HK_TASK_STATUS_AR[task.status] || task.status} (أولوية ${HK_PRIORITY_AR[task.priority] || task.priority}). ${hkState}`,
            sources: src,
            refused: false
          };
        }
        if (intent === 'hk_tasks_today') {
          const visible = hkCanSeeAllTasks(user) ? hk.tasks : hk.tasks.filter((t) => t.assigned_to === user.id);
          if (visible.length === 0) {
            return {
              intent,
              answer: hkCanSeeAllTasks(user) ? 'لا توجد مهام نظافة مسجلة لليوم.' : 'لا توجد مهام نظافة مسجلة باسمك اليوم.',
              sources: src,
              refused: false
            };
          }
          const counts = (s: string) => visible.filter((t) => t.status === s).length;
          const summary = `مهام النهاردة: ${visible.length} مهمة — بانتظار ${counts('PENDING')}، قيد التنظيف ${counts('IN_PROGRESS')}، بانتظار الفحص ${counts('SUBMITTED')}، جاهزة ${counts('READY')}${counts('NEEDS_RECLEAN') > 0 ? `، إعادة تنظيف ${counts('NEEDS_RECLEAN')}` : ''}.`;
          const items = visible.slice(0, 10).map((t) => {
            const who = t.assigned_name ? ` — ${t.assigned_name}` : ' — بلا عامل معيّن';
            return `غرفة ${t.room_number} (${HK_TASK_TYPE_AR[t.task_type] || t.task_type} — ${HK_TASK_STATUS_AR[t.status] || t.status}${who})`;
          }).join('، ');
          const more = visible.length > 10 ? ` — و${visible.length - 10} مهام أخرى` : '';
          return { intent, answer: `${summary} ${items}${more}.`, sources: src, refused: false };
        }
        if (intent === 'hk_points_leader') {
          const board = await hkLeaderboard(db, pid, 'day', today);
          const lb = await getLeaderboardData(db, pid, user);
          const rich: HousekeepingRich = {
            kind: 'housekeeping',
            date: today,
            dateLabel: formatDateAr(today),
            section: 'points',
            ownOnly: lb.ownOnly,
            summary: {
              totalTasks: hk.tasks.length,
              openTasks: hk.tasks.filter((t) => HK_OPEN_STATUSES.includes(t.status)).length,
              doneTasks: hk.tasks.filter((t) => t.status === 'READY').length,
              dirtyCount: hk.dirtyCount,
              readyCount: hk.readyCount
            },
            leaderboard: lb.rows,
            myRank: lb.myRank
          };
          if (hkCanSeeFullLeaderboard(user)) {
            if (board.length === 0) {
              return { intent, answer: 'لا توجد نقاط مسجلة اليوم بعد — النقاط تُحتسب عند اعتماد غرفة جاهزة بعد فحص ناجح.', sources: src, refused: false, rich };
            }
            const top = board[0];
            const rest = board.slice(1, 3).map((r, i) => `${i + 2}. ${r.full_name} — ${r.points} نقطة (أكمل ${r.rooms_completed} غرفة)`).join('، ');
            return { intent, answer: `الأول في النقاط اليوم: ${top.full_name} — ${top.points} نقطة (أكمل ${top.rooms_completed} غرفة).${rest ? ` يليه: ${rest}.` : ''}`, sources: src, refused: false, rich };
          }
          const mine = board.find((r) => r.user_id === user.id);
          if (!mine) {
            return { intent, answer: 'لا توجد نقاط مسجلة باسمك اليوم. تفاصيل نقاط باقي الفريق من صلاحيات مشرفة النظافة.', sources: src, refused: false, rich };
          }
          return { intent, answer: `نقاطك اليوم: ${mine.points} نقطة (أكملت ${mine.rooms_completed} غرفة).`, sources: src, refused: false, rich };
        }
        // hk_blocked_arrivals
        if (hk.blocking.length === 0) {
          return { intent, answer: 'لا يوجد وصول محظور اليوم — كل غرف الوصول جاهزة أو نظيفة.', sources: src, refused: false };
        }
        const items = hk.blocking.map((b) => {
          const who = b.assigned_name ? ` — المسؤول: ${b.assigned_name}` : ' — بلا عامل معيّن';
          const taskPart = b.task_status ? ` (مهمة ${HK_TASK_STATUS_AR[b.task_status] || b.task_status})` : ' (بلا مهمة مسجلة)';
          return `غرفة ${b.room_number} — الضيف ${b.guest_name} — حالة الغرفة: ${HK_STATUS_AR[b.hk_status] || b.hk_status}${who}${taskPart}`;
        }).join('، ');
        return {
          intent,
          answer: `وصول محظور اليوم (${hk.blocking.length}): ${items}.`,
          sources: src,
          refused: false
        };
      }
      // Wave-1 item 5: assignment / room status / absence+coverage /
      // late rooms. Same gate as the HK intents above; the answers are
      // read-only — assigning and covering stay in the Housekeeping page.
      case 'hk_assignment':
      case 'hk_room_status':
      case 'hk_absence':
      case 'hk_late_rooms': {
        if (!hasPerm(user, 'housekeeping.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'hk_assignment') {
          const r = await getAssignmentAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'hk_room_status') {
          const r = await getRoomStatusAnswer(db, pid, detected.roomNumber || '', user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'hk_absence') {
          const r = await getAbsenceAnswer(db, pid, detected.roomNumber, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getLateRoomsAnswer(db, pid, user);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      // Wave-1 item 6: shifts & staff. Same gate as GET /api/shifts
      // (shifts.view); the answers are read-only — opening, closing,
      // receiving and handing over stay in the Shifts page.
      case 'shift_action': {
        return refusalAnswer(intent, SHIFT_ACTION_REFUSAL);
      }
      case 'shift_now':
      case 'shift_next':
      case 'shift_shortage':
      case 'shift_handover':
      case 'shift_absence': {
        if (!hasPerm(user, 'shifts.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'shift_now') {
          const r = await getShiftNowAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'shift_next') {
          const r = await getShiftNextAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'shift_shortage') {
          const r = await getShortageAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'shift_handover') {
          const r = await getHandoverAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getShiftAbsenceAnswer(db, pid, user);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      // Wave-1 item 7: channels — Booking.com monthly receivable +
      // commission, Airbnb per-reservation settlement, collection
      // status. Gate: reservations.view (the Channels page gate) or
      // accounting.view (the accountant settles payouts). The answers
      // are read-only — generating settlements and recording payouts
      // stay in the Channels page.
      case 'channel_action': {
        return refusalAnswer(intent, CHANNEL_ACTION_REFUSAL);
      }
      case 'channel_monthly':
      case 'channel_commission':
      case 'channel_airbnb':
      case 'channel_collection': {
        if (!canSeeChannels(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'channel_monthly') {
          const r = await getChannelsMonthlyAnswer(db, pid, user, { channelCode: detected.channelCode, periodMonth: detected.periodMonth });
          if (!r) return refusalAnswer(intent, PERMISSION_REFUSAL);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'channel_commission') {
          const r = await getChannelCommissionAnswer(db, pid, user, { channelCode: detected.channelCode, periodMonth: detected.periodMonth });
          if (!r) return refusalAnswer(intent, PERMISSION_REFUSAL);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'channel_airbnb') {
          const r = await getChannelAirbnbAnswer(db, pid, user, { periodMonth: detected.periodMonth });
          if (!r) return refusalAnswer(intent, PERMISSION_REFUSAL);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getChannelCollectionAnswer(db, pid, user, {
          channelCode: detected.channelCode,
          bookingNumber: detected.bookingNumber,
          roomNumber: detected.roomNumber
        });
        if (!r) return refusalAnswer(intent, PERMISSION_REFUSAL);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'fb_action': {
        return refusalAnswer(intent, FB_ACTION_REFUSAL);
      }
      case 'fb_low_stock':
      case 'fb_sales_today':
      case 'fb_top_sellers':
      case 'fb_open_invoices':
      case 'fb_recipe_cost':
      case 'fb_staff_accounts': {
        // Same gate as the Buffet page (/api/fb/manager + /fb/manage).
        if (!canSeeBuffet(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const canSeeProfit = canSeeBuffetProfit(user);
        if (intent === 'fb_low_stock') {
          const r = await getFbLowStockAnswer(db, pid, user, canSeeProfit);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'fb_sales_today') {
          const r = await getFbSalesAnswer(db, pid, user, canSeeProfit);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'fb_top_sellers') {
          const qn = normalizeArabic(question);
          const todayOnly = qn.includes('النهارده') || qn.includes('اليوم');
          const r = await getFbTopSellersAnswer(db, pid, user, canSeeProfit, todayOnly);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'fb_open_invoices') {
          const r = await getFbOpenInvoicesAnswer(db, pid, user, canSeeProfit);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'fb_recipe_cost') {
          const r = await getFbRecipeAnswer(db, pid, user, canSeeProfit, question);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getFbStaffAccountsAnswer(db, pid, user, canSeeProfit);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'price_action': {
        return refusalAnswer(intent, PRICE_ACTION_REFUSAL);
      }
      case 'price_suggest':
      case 'price_weekend':
      case 'price_channel_compare':
      case 'price_anomalies': {
        // Same gate as the Rooms page (rooms.view). Suggestion ONLY —
        // the assistant never changes a price; applying one goes
        // through the Rooms page / RATE_OVERRIDE path.
        if (!canSeePrices(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'price_suggest') {
          // A named past date is answered plainly, never suggested on.
          const pd = detected.priceDate ? resolvePriceDate(question, today) : null;
          if (detected.priceDate && pd?.past) {
            return {
              intent,
              answer: `التاريخ ${formatDateAr(detected.priceDate)} مضى بالفعل — قولي تاريخًا قادمًا وأنا أقترحلك سعره.`,
              sources: [`اقتراحات الأسعار • ${today}`],
              refused: false
            };
          }
          const r = await getPriceSuggestAnswer(db, pid, user, {
            roomNumber: detected.roomNumber,
            typeCode: detected.priceTypeCode,
            dateISO: detected.priceDate
          });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'price_weekend') {
          const r = await getPriceWeekendAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'price_channel_compare') {
          const r = await getPriceChannelCompareAnswer(db, pid, user, {
            typeCode: detected.priceTypeCode,
            dateISO: detected.priceDate
          });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getPriceAnomaliesAnswer(db, pid, user);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'forecast_occupancy':
      case 'forecast_empty_nights':
      case 'forecast_peak':
      case 'forecast_offer': {
        // Occupancy / empty-nights / peak forecasts mirror the Rooms
        // page (rooms.view). Offer suggestions are a pricing decision
        // — MANAGER ONLY. Read-only + suggestion only either way: the
        // assistant never applies an offer or changes a price.
        if (intent === 'forecast_offer') {
          if (!canSeeForecastOffer(user)) {
            return refusalAnswer(intent, PERMISSION_REFUSAL);
          }
          const r = await getForecastOfferAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (!canSeeForecast(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'forecast_occupancy') {
          const r = await getForecastOccupancyAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'forecast_empty_nights') {
          const r = await getForecastEmptyNightsAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getForecastPeakAnswer(db, pid, user);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'search_guest':
      case 'search_booking':
      case 'search_room':
      case 'search_notes':
      case 'search_employee': {
        // Natural-language search (wave-2 item 4) — read-only, from the
        // same live sources as the top-bar global search. Each section
        // mirrors its own page gate (guests → guests.view, bookings /
        // rooms → reservations.view, invoices → invoices.view,
        // employees → hr.view). A user without the gate gets the
        // standard permission refusal — no names, no numbers. A
        // not-found result is an honest «لم أجد…» answer, not a
        // refusal.
        const notFound = (message: string): AssistantAnswer => ({
          intent,
          answer: message,
          sources: [],
          refused: false
        });
        if (intent === 'search_guest') {
          if (!canSeeSearchGuest(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
          const r = await searchGuestsAnswer(db, user, detected.searchQuery || '');
          return r.status === 'ok'
            ? { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich }
            : notFound(r.message);
        }
        if (intent === 'search_booking') {
          if (detected.invoiceNumber) {
            if (!canSeeSearchInvoice(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
            const r = await searchInvoiceAnswer(db, user, detected.invoiceNumber);
            return r.status === 'ok'
              ? { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich }
              : notFound(r.message);
          }
          if (!canSeeSearchBooking(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
          const r = await searchBookingAnswer(db, user, detected.bookingNumber || '');
          return r.status === 'ok'
            ? { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich }
            : notFound(r.message);
        }
        if (intent === 'search_room') {
          if (!canSeeSearchBooking(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
          const r = await searchRoomBookingsAnswer(db, user, detected.roomNumber || '');
          return r.status === 'ok'
            ? { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich }
            : notFound(r.message);
        }
        if (intent === 'search_notes') {
          if (!canSeeSearchGuest(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
          const r = await searchNotesAnswer(db, user, detected.searchQuery || '');
          return r.status === 'ok'
            ? { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich }
            : notFound(r.message);
        }
        // search_employee
        if (!canSeeSearchEmployee(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
        const r = await searchEmployeesAnswer(db, user, detected.searchQuery || '');
        return r.status === 'ok'
          ? { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich }
          : notFound(r.message);
      }
      case 'ops_action': {
        return refusalAnswer('ops_action', OPS_ACTION_REFUSAL);
      }
      case 'ops_night_audit':
      case 'ops_maintenance':
      case 'ops_leaderboard':
      case 'ops_lost_found': {
        // Smart operations (wave-2 item 5) — read-only, from the same
        // live sources as the pages they report on. Each section
        // mirrors its own page gate (night audit → shifts.view,
        // maintenance → maintenance.view, leaderboard + lost & found →
        // housekeeping.view). A user without the gate gets the
        // standard permission refusal — no names, no numbers.
        if (intent === 'ops_night_audit') {
          if (!canSeeNightAudit(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
          const r = await getNightAuditAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'ops_maintenance') {
          if (!canSeeMaintenance(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
          const r = await getMaintenanceAnswer(db, pid, user, detected.roomNumber);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'ops_leaderboard') {
          if (!canSeeOpsHousekeeping(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
          const r = await getLeaderboardAnswer(db, pid, user, detected.opsPeriod || 'day');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        // ops_lost_found
        if (!canSeeOpsHousekeeping(user)) return refusalAnswer(intent, PERMISSION_REFUSAL);
        const r = await getLostFoundAnswer(db, pid, user, detected.opsLostStatus ?? null);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'wa_welcome':
      case 'wa_payment':
      case 'wa_pre_arrival':
      case 'wa_thankyou':
      case 'wa_birthday':
      case 'wa_foreign': {
        // Drafts only — the assistant never sends a message. Same gate
        // as guest CRM (guests.view); reception sees her own bookings.
        if (!canSeeWhatsApp(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const template: WaDraftTemplate =
          intent === 'wa_foreign'
            ? detected.waTemplate || 'welcome'
            : (intent.slice(3) as WaDraftTemplate);
        const r = await getWhatsAppDraftAnswer(db, user, {
          template,
          language: intent === 'wa_foreign' ? 'en' : 'ar',
          guestQuery: detected.guestQuery,
          roomNumber: detected.roomNumber,
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'rr_foreign_reply':
      case 'rr_farewell':
      case 'rr_review_negative':
      case 'rr_review_positive':
      case 'rr_review': {
        // Foreign-guest + review reply drafts (wave-2 item 6) — DRAFTS
        // ONLY, never sent or published. Guest-message replies +
        // farewell use the WhatsApp gate (guests.view, reception
        // scoped to her own bookings); review replies are
        // MANAGER-ONLY (the hotel's public face) via approvals.view.
        const isReview =
          intent === 'rr_review_negative' || intent === 'rr_review_positive' || intent === 'rr_review';
        if (isReview) {
          if (!canSeeReviewReplyManager(user)) {
            return refusalAnswer(intent, PERMISSION_REFUSAL);
          }
        } else if (!canSeeReviewReplies(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const kind =
          intent === 'rr_foreign_reply'
            ? 'foreign_reply'
            : intent === 'rr_farewell'
              ? 'farewell'
              : intent === 'rr_review_negative'
                ? 'review_negative'
                : intent === 'rr_review_positive'
                  ? 'review_positive'
                  : 'review_ask';
        const r = await getReviewReplyAnswer(db, user, {
          kind,
          language: detected.rrLanguage,
          guestQuery: detected.guestQuery,
          roomNumber: detected.roomNumber,
          reviewText: detected.reviewText,
          reviewRating: detected.reviewRating,
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'fx_rate':
      case 'fx_convert':
      case 'fx_currencies':
      case 'fx_exchange':
      case 'fx_action': {
        // FX / currency + guest exchange (wave-3 item 1) — READ-ONLY.
        // Gate `cash.view` — the same gate the Cash page FX strip is
        // read under (manager / accountant / reception all hold it;
        // housekeeping does not). The assistant never changes a rate
        // or executes an exchange; fx_action is a specific refusal
        // pointing at the Cash page FX strip.
        if (!canSeeFx(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'fx_action') {
          return { intent, answer: FX_ACTION_REFUSAL, sources: [`أسعار الصرف • ${today}`], refused: false, rich: null };
        }
        if (intent === 'fx_rate') {
          const r = await getFxRateAnswer(db, user, { from: detected.fxFromCurrency, to: detected.fxToCurrency });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'fx_convert') {
          const r = await getFxConvertAnswer(db, user, { amount: detected.fxAmount, from: detected.fxFromCurrency, to: detected.fxToCurrency });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'fx_currencies') {
          const r = await getFxCurrenciesAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getFxExchangeAnswer(db, user, { amount: detected.fxAmount, fromCurrency: detected.fxFromCurrency, toCurrency: detected.fxToCurrency });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'appr_list':
      case 'appr_urgent':
      case 'appr_by_requester':
      case 'appr_detail': {
        // Pending-approvals triage (wave-3 item 2) — READ-ONLY.
        // Gate `approvals.view` — the same gate as the Approvals
        // Center list; anyone without it gets the standard refusal
        // with NO numbers. Scoping mirrors the Center (§7.5):
        // a manager sees every pending request, anyone else only
        // their own. The assistant never approves, rejects,
        // corrects or reverses — decisions happen in the Approvals
        // Center only.
        if (!canSeeApprovals(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'appr_detail') {
          if (!detected.approvalNumber) {
            return { intent, answer: 'قولي رقم الموافقة — مثال APR-2026-0001 — أو اسألني «إيه الموافقات المعلقة؟» عشان تشوف الأرقام الموجودة.', sources: [`مركز الموافقات • ${today}`], refused: false, rich: null };
          }
          const r = await getApprDetailAnswer(db, user, detected.approvalNumber);
          return { intent, answer: r.answer, sources: r.sources, refused: r.refused, rich: r.rich };
        }
        if (intent === 'appr_urgent') {
          const r = await getApprUrgentAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'appr_by_requester') {
          const r = await getApprByRequesterAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getApprListAnswer(db, user);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'audit_today':
      case 'audit_booking_history':
      case 'audit_price_change':
      case 'audit_logins':
      case 'audit_approval_decisions': {
        // Audit-log questions (wave-3 item 3) — READ-ONLY.
        // Gate `admin.audit` — the same gate as the Audit Log page;
        // anyone without it gets the standard refusal with NO rows,
        // names or numbers. The assistant never creates, edits or
        // deletes an audit row, and payroll rows are shown by run
        // number + period only (never a salary figure).
        if (!canSeeAudit(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'audit_booking_history') {
          const r = await getAuditBookingHistoryAnswer(db, user, detected.auditBookingNumber, detected.auditRoomNumber);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'audit_price_change') {
          const r = await getAuditPriceChangeAnswer(db, user, detected.auditRoomNumber);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'audit_logins') {
          const r = await getAuditLoginsAnswer(db, user, detected.auditDateOffset ?? 0);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'audit_approval_decisions') {
          const r = await getAuditApprovalDecisionsAnswer(db, user, detected.auditDateOffset ?? 0, detected.auditDecisionFilter ?? 'all');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getAuditTodayAnswer(db, user, detected.auditDateOffset ?? 0);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'corp_balance':
      case 'corp_all':
      case 'corp_paid': {
        // Corporate balances (wave-3 item 4) — READ-ONLY.
        // Gate `accounting.view` — the same gate as the deeper-money
        // intents; anyone without it gets the standard refusal with
        // NO figures. The assistant never posts, approves or moves
        // money and never changes a balance; pending is shown
        // separately and never counted as paid, and FX is by stored
        // rate only, never 1:1.
        if (!canSeeCorp(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'corp_all') {
          const r = await getCorpAllAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'corp_paid') {
          const r = await getCorpPaidAnswer(db, user, detected.corpQuery, detected.corpPeriod ?? 'month');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getCorpBalanceAnswer(db, user, detected.corpQuery);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'share_partner':
      case 'share_status':
      case 'share_withdrawals': {
        // Partner profit shares (wave-3 item 5) — READ-ONLY.
        // Gate `profit_distribution.manage` — the same gate as the
        // Profit Distribution page; anyone without it gets the
        // standard refusal with NO figures. The assistant never
        // distributes, approves, withdraws or moves money; a pending
        // distribution has posted nothing and a pending withdrawal
        // is a reservation only — both are shown separately and
        // never counted as withdrawn.
        if (!canSeeShares(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'share_status') {
          const r = await getShareStatusAnswer(db,
            user,
            detected.sharePeriod ?? 'all',
            detected.shareStatusFilter ?? 'all',
            detected.shareDistributionNumber
          );
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'share_withdrawals') {
          const r = await getShareWithdrawalsAnswer(db, user, detected.shareQuery, detected.sharePeriod ?? 'all');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getSharePartnerAnswer(db, user, detected.shareQuery);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'docs_missing':
      case 'docs_guest':
      case 'docs_pending': {
        // Guest documents (wave-3 item 6) — READ-ONLY.
        // Gate `guests.view` — the same gate as the Guests page;
        // anyone without it gets the standard refusal with NO
        // figures. The assistant never asks for a document and
        // never changes a document's state; a pending scan is shown
        // separately and never counted as a document on file, and
        // no national ID number is ever shown.
        if (!canSeeDocs(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'docs_missing') {
          const r = await getDocsMissingAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'docs_pending') {
          const r = await getDocsPendingAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getDocsGuestAnswer(db, user, {
          query: detected.docQuery,
          roomNumber: detected.docRoomNumber,
          bookingNumber: detected.docBookingNumber
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'arrivals_tomorrow':
      case 'prep_guest': {
        // Pre-arrival preparation (wave-3 item 7) — READ-ONLY.
        // Gate `reservations.view` — the same gate as the board /
        // availability; anyone without it gets the standard refusal
        // with NO figures and NO guest names. The assistant never
        // changes a booking, never checks anyone in and never sends
        // a message; a pending payment is shown separately and never
        // counted as paid, and an unpaid deposit is a «to collect»
        // line, never a readiness failure.
        if (!canSeePrep(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'arrivals_tomorrow') {
          // Resolve the date the user means — the resolved date is
          // always shown in the answer, so a wrong guess is visible.
          // The property date (not UTC) is the reference, so a
          // «بكره» asked at 01:00 EET still means tomorrow in Cairo.
          const pid = user.propertyId;
          const propToday = await todayInPropertyTimezone(db, pid);
          const parsed = parseArabicDate(question, propToday);
          if (!parsed) {
            return {
              intent,
              answer: 'في أي تاريخ؟ قولي اليوم — مثلًا «بكره» أو «بعد بكره» أو «يوم 20» — وأنا أقولك مين جاي وحالته إيه.',
              sources: [`تجهيز الوصول • ${propToday}`],
              refused: false,
              rich: null
            };
          }
          const r = await getArrivalsTomorrowAnswer(db, user, parsed.iso, parsed.note);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const propToday = await todayInPropertyTimezone(db, user.propertyId);
        const parsed = parseArabicDate(question, propToday);
        const r = await getPrepGuestAnswer(db, user, {
          query: detected.prepQuery,
          roomNumber: detected.prepRoomNumber,
          bookingNumber: detected.prepBookingNumber,
          dateISO: parsed && parsed.iso >= propToday ? parsed.iso : undefined
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'birthdays_today':
      case 'birthdays_yesterday':
      case 'birthdays_week':
      case 'birthday_guest': {
        // Guest birthdays (wave-3 item 8) — READ-ONLY.
        // Gate `guests.view` — the same gate as the Guests page /
        // guest documents; anyone without it gets the standard
        // refusal with NO figures and NO guest names. Day + month
        // only — the birth year and national ID numbers never
        // appear; employee birthdays are HR data, out of scope.
        if (!canSeeBirthdays(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'birthdays_today') {
          const r = await getBirthdaysTodayAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'birthdays_yesterday') {
          const r = await getBirthdaysYesterdayAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'birthdays_week') {
          const r = await getBirthdaysWeekAnswer(db, user, detected.birthdayNextWeek ?? false);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getBirthdayGuestAnswer(db, user, {
          query: detected.birthdayQuery,
          roomNumber: detected.birthdayRoomNumber,
          bookingNumber: detected.birthdayBookingNumber
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'complaints_open':
      case 'complaints_today':
      case 'complaints_yesterday':
      case 'complaint_guest': {
        // Open complaints (wave-3 item 9) — READ-ONLY.
        // Gate `guests.view` — the same gate as the Guests page /
        // guest documents / birthdays; anyone without it gets the
        // standard refusal with NO figures and NO guest names. The
        // assistant never opens, closes or edits a complaint.
        if (!canSeeComplaints(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'complaints_open') {
          const r = await getComplaintsOpenAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'complaints_today') {
          const r = await getComplaintsTodayAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'complaints_yesterday') {
          const r = await getComplaintsYesterdayAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getComplaintGuestAnswer(db, user, {
          query: detected.complaintQuery,
          roomNumber: detected.complaintRoomNumber,
          bookingNumber: detected.complaintBookingNumber
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'police_unregistered':
      case 'police_guest':
      case 'police_missing': {
        // Foreign-guest police registry (wave-3 item 10) — READ-ONLY.
        // Gate `guests.view` — the same gate as the Guests page /
        // guest documents / birthdays / complaints; anyone without
        // it gets the standard refusal with NO figures and NO guest
        // names. The assistant never registers anyone and never
        // shows a passport number, a national ID number or a birth
        // year — the answers are registration READINESS only, and
        // every answer says the system records no registration
        // status.
        if (!canSeePolice(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'police_unregistered') {
          const r = await getPoliceListAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'police_missing') {
          const r = await getPoliceMissingAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getPoliceGuestAnswer(db, user, {
          query: detected.policeQuery,
          roomNumber: detected.policeRoomNumber,
          bookingNumber: detected.policeBookingNumber
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'laundry_open':
      case 'laundry_room':
      case 'laundry_order':
      case 'laundry_prices': {
        // Laundry status (wave-3 item 11) — READ-ONLY. Gate
        // `laundry.view` — the same gate as the Laundry page /
        // GET /api/laundry/orders; anyone without it gets the
        // standard refusal with NO figures and NO guest names.
        // The assistant never changes an order's status and never
        // shows a national ID number — the answers are the live
        // Kanban pipeline (RECEIVED → PROCESSING → READY →
        // DELIVERED) and the live price list.
        if (!canSeeLaundry(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'laundry_open') {
          const r = await getLaundryOpenAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'laundry_prices') {
          const r = await getLaundryPricesAnswer(db, user, detected.laundryQuery);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'laundry_order') {
          const r = await getLaundryOrderAnswer(db, user, detected.laundryOrderNumber || '');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getLaundryRoomAnswer(db, user, {
          query: detected.laundryQuery,
          roomNumber: detected.laundryRoomNumber,
          bookingNumber: detected.laundryBookingNumber
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'tour_day':
      case 'tour_named':
      case 'tour_booking':
      case 'tour_prices': {
        // Tour manifests (wave-3 item 12) — READ-ONLY. Gate
        // `tours.view` — the same gate as the Tours page /
        // GET /api/tours/bookings; anyone without it gets the
        // standard refusal with NO figures and NO guest names.
        // The assistant never books, cancels or changes a tour
        // and never shows a national ID number — the answers are
        // the live manifests (who is going, how many, how many
        // seats are left) and the live tour catalogue.
        if (!canSeeTours(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'tour_prices') {
          const r = await getTourPricesAnswer(db, user, detected.tourQuery);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'tour_booking') {
          const r = await getTourBookingAnswer(db, user, detected.tourBookingNumber || '');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        // Resolve the date the user means — the resolved date is
        // always shown in the answer, so a wrong guess is visible.
        // The property date (not UTC) is the reference, so a
        // «بكره» asked at 01:00 EET still means tomorrow in Cairo.
        const propToday = await todayInPropertyTimezone(db, user.propertyId);
        const parsed = parseArabicDate(question, propToday);
        if (intent === 'tour_day') {
          if (!parsed) {
            return {
              intent,
              answer: 'في أي تاريخ؟ قولي اليوم — مثلًا «بكره» أو «بعد بكره» أو «يوم 20» — وأنا أقولك الجولات اللي فيه ومين رايح.',
              sources: [`الرحلات — قوائم الجولات • ${propToday}`],
              refused: false,
              rich: null
            };
          }
          if (parsed.note === 'past') {
            return {
              intent,
              answer: `التاريخ ${formatDateAr(parsed.iso)} مضى بالفعل — قولي تاريخًا قادمًا.`,
              sources: [`الرحلات — قوائم الجولات • ${propToday}`],
              refused: false,
              rich: null
            };
          }
          const r = await getTourDayAnswer(db, user, parsed.iso);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getTourNamedAnswer(db, user, {
          query: detected.tourQuery,
          dateISO: parsed && parsed.iso >= propToday ? parsed.iso : undefined
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'wo_open':
      case 'wo_oldest':
      case 'wo_room':
      case 'wo_ticket': {
        // Open work orders (wave-3 item 13) — READ-ONLY. Gate
        // `maintenance.view` — the same gate as GET
        // /api/maintenance/tickets and the Housekeeping page
        // route map; anyone without it gets the standard refusal
        // with NO figures and NO ticket numbers. The assistant
        // never opens, closes or edits a work order and never
        // shows a national ID number — the answers are the live
        // triage (open list oldest-first, oldest order, per-room
        // orders, one ticket by number) with recorded costs only
        // in the single-ticket detail.
        if (!canSeeWorkOrders(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'wo_open') {
          const r = await getWorkOpenAnswer(db, user, {
            priority: detected.woPriority,
            stopSaleOnly: detected.woStopSaleOnly,
            overdueOnly: detected.woOverdueOnly,
            costWord: detected.woCostWord
          });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'wo_oldest') {
          const r = await getWorkOldestAnswer(db, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'wo_ticket') {
          const r = await getWorkTicketAnswer(db, user, detected.woTicketNumber || '');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getWorkRoomAnswer(db, user, {
          roomNumber: detected.woRoomNumber,
          bookingNumber: detected.woBookingNumber,
          costWord: detected.woCostWord
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'hr_absence_month':
      case 'hr_performance':
      case 'hr_points_month': {
        // HR absence & performance (wave-3 item 14) — READ-ONLY.
        // No permission refusal here: everyone may see their OWN
        // absence/performance, and the service scopes the answer —
        // a non-manager asking about a colleague gets his own
        // figures plus a plain note, never the colleague's. No
        // salaries ever appear (the service never selects a salary
        // column), no national IDs (lookup by name only), dates
        // are day + month labels only. "مين متأخر النهاردة؟" /
        // "مين غايب النهاردة؟" stay with rule 8 / 0c4.
        if (intent === 'hr_absence_month') {
          const r = await getHrAbsenceMonthAnswer(db, user, {
            period: detected.hrPeriod || 'this_month',
            sortBy: detected.hrSortBy || 'absent',
            departmentFilter: detected.hrDepartment
          });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'hr_performance') {
          const r = await getHrPerformanceAnswer(db, user, {
            period: detected.hrPeriod || 'this_month',
            employeeQuery: detected.hrEmployeeQuery,
            departmentFilter: detected.hrDepartment
          });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getHrPointsMonthAnswer(db, user, { period: detected.hrPeriod || 'this_month' });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'shift_recon_last':
      case 'shift_recon_variance':
      case 'shift_recon_open':
      case 'shift_recon_one': {
        // Shift reconciliation (wave-3 item 15) — READ-ONLY. Same
        // gate as GET /api/shifts (the Shifts page): shifts.view.
        // No salaries ever appear (the service never selects a salary
        // column), no national IDs, dates are day + month labels only.
        if (!hasPerm(user, 'shifts.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'shift_recon_last') {
          if (detected.reconCurrent) {
            const r = await getReconCurrentAnswer(db, pid, user);
            return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
          }
          const r = await getReconLastAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'shift_recon_variance') {
          const r = await getReconVarianceAnswer(db, pid, user, { scope: detected.reconScope || 'all' });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'shift_recon_open') {
          const r = await getReconOpenAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getReconOneAnswer(db, pid, user, detected.reconShiftNumber || '');
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'purch_cheapest':
      case 'purch_last_price':
      case 'purch_month':
      case 'purch_open_pos':
      case 'purch_supplier':
      case 'purch_po_one': {
        // Purchasing / cheapest supplier (wave-3 item 16) — READ-ONLY.
        // Same gate as GET /api/inventory/overview (the Inventory
        // page): inventory.view. No salaries ever appear (the service
        // touches purchasing tables only — never employees / payroll),
        // no national IDs, no supplier tax numbers / phones / emails
        // (business contact data is never selected), dates are day +
        // month labels only. Buying / ordering imperatives never reach
        // here — rule 0 refuses them as money_action.
        if (!hasPerm(user, 'inventory.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'purch_cheapest') {
          const r = await getPurchCheapestAnswer(db, pid, user, { itemQuery: detected.purchItemQuery });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'purch_last_price') {
          const r = await getPurchLastPriceAnswer(db, pid, user, { itemQuery: detected.purchItemQuery });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'purch_month') {
          const r = await getPurchMonthAnswer(db, pid, user, { period: detected.purchPeriod || 'this_month' });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'purch_open_pos') {
          const r = await getPurchOpenPosAnswer(db, pid, user);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'purch_supplier') {
          const r = await getPurchSupplierAnswer(db, pid, user, { supplierQuery: detected.purchSupplierQuery });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getPurchPoOneAnswer(db, pid, user, { poNumber: detected.purchPoNumber });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'dish_cost':
      case 'dish_most_expensive':
      case 'dish_cheapest':
      case 'dish_margin':
      case 'dish_uses_ingredient':
      case 'dish_whatif': {
        // Dish costing (wave-3 item 17) — READ-ONLY. Same gate as
        // GET /api/fb/menu and /fb/manage (the Buffet page):
        // fb.view. Cost/profit/margin figures are shown only to
        // manager/accountant-side roles (canSeeBuffetProfit:
        // accounting.view, HOTEL_MANAGER or RESTAURANT_MANAGER);
        // everyone else sees sale prices only. No salaries ever
        // appear (the service touches menu/recipe/inventory tables
        // only — never employees / payroll), no national IDs, dates
        // are day + month labels only. A what-if is hypothetical
        // only — it never writes a price or a recipe. Price-change
        // imperatives never reach here — rule 0 / price_action
        // refuse them.
        if (!canSeeBuffet(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const canSeeProfit = canSeeBuffetProfit(user);
        if (intent === 'dish_cost') {
          const r = await getDishCostAnswer(db, pid, user, canSeeProfit, { dishQuery: detected.dishQuery });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'dish_most_expensive') {
          const r = await getDishMostExpensiveAnswer(db, pid, user, canSeeProfit);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'dish_cheapest') {
          const r = await getDishCheapestAnswer(db, pid, user, canSeeProfit);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'dish_margin') {
          const r = await getDishMarginAnswer(db, pid, user, canSeeProfit, { dishQuery: detected.dishQuery, marginDir: detected.dishMarginDir });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'dish_uses_ingredient') {
          const r = await getDishUsesIngredientAnswer(db, pid, user, canSeeProfit, { ingredientQuery: detected.dishIngredientQuery });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getDishWhatIfAnswer(db, pid, user, canSeeProfit, question, { newPrice: detected.dishNewPrice, percentChange: detected.dishPercentChange });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'month_compare':
      case 'month_best':
      case 'month_worst': {
        // Month-over-month comparison (wave-3 item 18) — READ-ONLY.
        // Same gate as the monthly-P&L endpoint (GET
        // /accounting/monthly-pnl) and the deeper-money answers:
        // accounting.view. No salaries ever appear (the service
        // touches journals / stays / payments / pos_orders only —
        // never employees / payroll; expense figures are totals
        // only, never itemised per account), no national IDs,
        // dates are month labels only. The assistant never posts,
        // approves or moves money; never changes a price or a
        // booking. Whether to open this to reports.view holders
        // (receptionists, storekeepers — they can open the Reports
        // page but not the monthly P&L) is Muhammad's call, not
        // this track's.
        if (!canSeeMonthComparison(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'month_compare') {
          const r = await getMonthCompareAnswer(db, pid, {
            monthA: detected.monthA || formatDateISO().slice(0, 7),
            monthB: detected.monthB || prevMonth(formatDateISO().slice(0, 7)),
            metric: detected.monthMetric || 'all'
          });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getMonthBestWorstAnswer(db, pid, {
          direction: intent === 'month_best' ? 'best' : 'worst',
          months: detected.monthRange || [],
          rangeLabel: detected.monthRangeLabel || 'آخر 12 شهر',
          metric: detected.monthMetric || 'revenue'
        });
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'cashflow_forecast':
      case 'cashflow_collections':
      case 'cashflow_outflows':
      case 'cashflow_shortage':
      case 'cashflow_channel':
      case 'cashflow_guest': {
        // Cash-flow forecast (wave-3 item 19) — READ-ONLY. Same gate
        // as the deeper-money answers and the month comparison:
        // accounting.view — the forecast combines cash balances
        // (cash.view) with supplier payables (accounting.view) and
        // payroll timing, so the strictest combined source wins.
        // No salaries ever appear (payroll runs by period + status
        // only, never amounts, never per employee; amounts are
        // EXCLUDED from the projected position), no national IDs,
        // dates are day + month labels only. The assistant never
        // posts, approves or moves money; never changes a price, a
        // booking or a schedule. Every figure is labelled a forecast
        // / estimate — never a promise.
        if (!canSeeCashFlowForecast(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const cfDetected = {
          intent,
          days: detected.cashFlowDays ?? 7,
          startOffset: detected.cashFlowStartOffset ?? 0,
          channelCode: detected.cashFlowChannelCode ?? null,
          guestQuery: detected.cashFlowGuestQuery
        };
        if (intent === 'cashflow_channel') {
          const r = await getCashFlowChannelAnswer(db, pid, detected.cashFlowChannelCode || 'BOOKING_COM');
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        if (intent === 'cashflow_guest') {
          const r = await getCashFlowGuestAnswer(db, pid, user, detected.cashFlowGuestQuery || '', cfDetected);
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getCashFlowForecastAnswer(db, pid, cfDetected);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'week_digest':
      case 'week_compare': {
        // Weekly owner digest (wave-3 item 20) — READ-ONLY. Same gate
        // as the monthly-P&L endpoint (GET /accounting/monthly-pnl),
        // the deeper-money answers, the month comparison and the
        // cash-flow forecast: accounting.view. Seed holders:
        // SYSTEM_ADMIN, HOTEL_MANAGER, ACCOUNTING_MANAGER,
        // ACCOUNTANT. A receptionist or storekeeper (reports.view
        // only) is refused with no figures — whether to open this to
        // reports.view holders (they can open the Reports page but
        // not the monthly P&L) is Muhammad's call, not this track's.
        // No salaries ever appear (the service touches journals /
        // stays / payments / pos_orders / laundry_orders /
        // tour_bookings only — never employees / payroll; expense
        // figures are totals only, never itemised per account except
        // the biggest-expense ranking, which excludes GL 5301 exactly
        // like the deeper-money answers), no national IDs, dates are
        // day + month labels only. The assistant never posts,
        // approves or moves money; never changes a price, a booking
        // or a schedule.
        if (!canSeeWeeklyDigest(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (intent === 'week_digest') {
          // The week is resolved here, against the property date —
          // the detector only said "current" (0) or "previous" (-1),
          // so the digest and the compare can never disagree about
          // which week is "current" in the UTC/Cairo rollover window.
          const curStart = await currentWeekStart(db, pid);
          const weekStart = addDaysISO(curStart, (detected.weekOffset ?? 0) * 7);
          const r = await getWeekDigestAnswer(db, pid, user, {
            weekStart,
            metric: detected.weekMetric || 'all'
          });
          return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
        }
        const r = await getWeekCompareAnswer(db, pid, user, detected.weekMetric || 'all', await currentWeekStart(db, pid));
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'learn_correction': {
        // Learning from corrections (wave-3 item 21) — a feedback
        // record, never a ledger write. Capture is open to any
        // authenticated user (their own corrections are recorded with
        // their user_id); a room/dish/item alias only stores when the
        // thing exists. Money figures are NEVER overwritten — a dispute
        // is a flag for the manager, and money answers keep the live
        // figure with a dispute note (see the answerQuestion wrapper).
        // No salaries, no national IDs — the service never reads
        // employees/payroll and never selects id_number; the list
        // never echoes raw text.
        const r = await getCorrectionCapturedAnswer(
          db,
          pid,
          user,
          {
            intent: 'learn_correction',
            kind: detected.learnKind,
            subject: detected.learnSubject,
            aliasTarget: detected.learnAliasTarget,
            fromText: detected.learnFrom,
            toText: detected.learnTo,
            claimedValue: detected.learnClaimed
          },
          question,
          lastAnswer
        );
        return { intent, answer: r.answer, sources: r.sources, refused: false };
      }
      case 'learn_list': {
        // The list is manager-facing in full (accounting.view); anyone
        // else sees only their own rows — enforced in the service.
        const r = await getCorrectionsListAnswer(db, pid, user);
        return { intent, answer: r.answer, sources: r.sources, refused: false };
      }
      case 'room_photos': {
        // Room photos (wave-3 item 22) — READ-ONLY. Same gate as
        // GET /api/rooms (the Rooms page) and the image route:
        // rooms.view. No salaries ever appear (the service touches
        // rooms / room_types / floors only — never employees /
        // payroll), no national IDs, dates are day + month labels
        // only. Photos are shown, never uploaded / changed / deleted
        // from chat; a room with no photos answers so honestly.
        if (!canSeeRoomPhotos(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const r = await getRoomPhotosAnswer(db, pid, detected.roomPhotosNumber);
        return { intent, answer: r.answer, sources: r.sources, refused: false, rich: r.rich };
      }
      case 'availability':
      case 'group_availability': {
        // Same gate as GET /api/reservations/availability, the endpoint
        // that owns these numbers.
        if (!hasPerm(user, 'reservations.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const src = [`الإتاحة • ${today}`];
        // Resolve the date(s) the user means — the resolved date is
        // always shown in the answer, so a wrong guess is visible.
        // `question` is already the context-resolved question; a
        // dateless question with an open context date falls back to it.
        let checkIn: string;
        let checkOut: string;
        let dateNote = '';
        const range = parseArabicRange(question, today);
        if (range) {
          [checkIn, checkOut] = range;
        } else {
          const parsed = parseArabicDate(question, today);
          if (!parsed) {
            if (ctx?.checkIn) {
              checkIn = ctx.checkIn;
              checkOut = ctx.checkOut || addDaysISO(checkIn, extractNights(question) || ctx.nights || 1);
            } else {
              // Keep what we already know (e.g. «خاليهم 70» with no
              // date yet) so the next turn («يوم 20») can complete it.
              const knownGuests = detected.guests ?? extractGroupSize(question) ?? ctx?.guests;
              return {
                intent,
                answer: 'في أي تاريخ؟ قولي اليوم — مثلًا «يوم 20» أو «20 ديسمبر» أو «بكرة» — وأنا أقولك المتاح. ولو جروب، قولي عدد الأفراد — مثلًا «جروب 50 فرد يوم 20».',
                sources: src,
                refused: false,
                context: knownGuests ? { guests: knownGuests, lastIntent: intent } : null
              };
            }
          } else {
            if (parsed.note === 'past') {
              return {
                intent,
                answer: `التاريخ ${formatDateAr(parsed.iso)} مضى بالفعل — قولي تاريخًا قادمًا.`,
                sources: src,
                refused: false,
                context: ctx ?? null
              };
            }
            checkIn = parsed.iso;
            if (parsed.note === 'next-month') dateNote = ' (التاريخ ده عدى الشهر ده — فحسبت الشهر الجاي)';
            if (parsed.note === 'next-year') dateNote = ' (التاريخ ده عدى السنة دي — فحسبت السنة الجاية)';
            checkOut = addDaysISO(checkIn, extractNights(question) || ctx?.nights || 1);
          }
        }
        const nights = Math.max(
          1,
          Math.round((new Date(`${checkOut}T12:00:00`).getTime() - new Date(`${checkIn}T12:00:00`).getTime()) / 86400000)
        );
        const dateLabel = formatDateAr(checkIn);
        const nightsLabel = nights === 1 ? 'ليلة واحدة' : `${nights} ليالٍ`;
        const hints: string[] = [];
        const wd = weekdayOfISO(checkIn);
        if (wd === 5 || wd === 6) hints.push('يوم جمعة/سبت — عطلة نهاية الأسبوع، والطلب عادة أعلى.');
        const hintText = () => (hints.length > 0 ? ` ${hints.join(' ')}` : '');
        /** Compact free-rooms list, grouped by type — the rooms list
         * leads every availability answer (v2). Same rooms and rates
         * as the endpoint/distribution (collectUnits). */
        const roomsListText = (
          freeRooms: FreeRoomItem[],
          suitesWhole: Array<{ name: string; available: boolean }>,
          currency: string
        ): string => {
          if (freeRooms.length === 0) return '';
          const byType = new Map<string, FreeRoomItem[]>();
          for (const r of freeRooms) {
            const arr = byType.get(r.typeName) || [];
            arr.push(r);
            byType.set(r.typeName, arr);
          }
          const parts = [...byType.values()].map((rooms) => {
            const from = Math.min(...rooms.map((r) => r.nightlyRate));
            const nums = rooms.map((r) => r.roomNumber).join('، ');
            return `${rooms[0].typeName} (${rooms.length}): ${nums} — من ${fmtMoney(from, currency)} الليلة`;
          });
          const whole = suitesWhole.filter((s) => s.available);
          if (whole.length > 0) parts.push(`الأجنحة المركبة كاملة: ${whole.map((s) => s.name).join('، ')}`);
          return ` الغرف الفاضية (${freeRooms.length}): ${parts.join('؛ ')}.`;
        };

        // One specific room: «غرفة 103 فاضية يوم 20؟»
        if (intent === 'availability' && detected.roomNumber) {
          try {
            const rc = await checkRoomAvailability(db, pid, detected.roomNumber, checkIn, checkOut);
            const roomCtx: AssistantContext = { checkIn, checkOut, nights, roomNumber: detected.roomNumber, lastIntent: 'availability' };
            // The room's stored photos (wave-3 item 22) — the single
            // room the question named, so the panel can show it even
            // when it is NOT free (freeRooms only ever lists free
            // rooms). checkRoomAvailability throws when the room does
            // not exist, so the card is present here.
            const card = await getRoomPhotoCard(db, pid, detected.roomNumber);
            const checkedRoom = card
              ? {
                  roomId: card.roomId,
                  roomNumber: card.roomNumber,
                  typeName: card.typeName,
                  floorName: card.floorName,
                  capacity: card.capacity,
                  nightlyRate: card.nightlyRate,
                  status: card.statusAr,
                  photos: card.photos
                }
              : undefined;
            if (rc.free) {
              // Day figures are the real ones for the date (same
              // source as the day answer); the rooms list is scoped
              // to the room the question named, with its photos.
              const dayForRoom = await getDayAvailability(db, pid, checkIn, checkOut);
              const roomItem: FreeRoomItem | null = card
                ? {
                    roomId: card.roomId,
                    roomNumber: card.roomNumber,
                    typeName: card.typeName,
                    floorName: card.floorName,
                    capacity: card.capacity,
                    nightlyRate: card.nightlyRate,
                    photos: card.photos
                  }
                : null;
              return {
                intent,
                answer: `غرفة ${rc.roomNumber} متاحة من ${dateLabel} إلى ${formatDateAr(checkOut)} (${nightsLabel}).${dateNote}`,
                sources: src,
                refused: false,
                context: roomCtx,
                rich: {
                  kind: 'availability',
                  checkIn,
                  checkOut,
                  nights,
                  dateLabel,
                  totalRooms: dayForRoom.totalRooms,
                  freeCount: dayForRoom.freeCount,
                  occupancyPct: dayForRoom.occupancyPct,
                  freeByType: dayForRoom.freeByType,
                  suitesWhole: dayForRoom.suitesWhole.map((s) => ({ name: s.name, available: s.available })),
                  freeRooms: roomItem ? [roomItem] : [],
                  currency: await getBaseCurrency(db, pid),
                  alternatives: [],
                  cheapestShift: null,
                  draftText: null,
                  hints
                }
              };
            }
            const why =
              rc.reason === 'maintenance'
                ? 'خارج الخدمة/صيانة'
                : rc.reason === 'channel'
                  ? 'محجوزة من قناة حجز (Booking.com/Airbnb)'
                  : 'محجوزة في هذه التواريخ';
            const alts = await findAlternativeDates(db, pid, 1, checkIn, checkOut);
            const altText = alts.length > 0 ? ` أقرب التواريخ المتاحة لها: ${alts.map((a) => a.dateLabel).join('، ')}.` : '';
            return {
              intent,
              answer: `غرفة ${rc.roomNumber} غير متاحة من ${dateLabel} إلى ${formatDateAr(checkOut)} — ${why}.${dateNote}${altText}`,
              sources: src,
              refused: false,
              context: roomCtx,
              rich: {
                kind: 'availability',
                checkIn,
                checkOut,
                nights,
                dateLabel,
                totalRooms: 0,
                freeCount: 0,
                occupancyPct: 0,
                freeByType: [],
                suitesWhole: [],
                freeRooms: [],
                checkedRoom,
                currency: await getBaseCurrency(db, pid),
                alternatives: alts,
                cheapestShift: null,
                draftText: null,
                hints
              }
            };
          } catch (e) {
            if (e instanceof AvailabilityError) {
              return { intent, answer: e.message, sources: src, refused: false, context: ctx ?? null };
            }
            throw e;
          }
        }

        // A group: «جروب 50 فرد يوم 20 متاح؟» — rooms list first, then
        // the distribution, and the verdict first when it does not fit.
        if (intent === 'group_availability') {
          const guests = detected.guests ?? extractGroupSize(question) ?? ctx?.guests;
          if (!guests) {
            return {
              intent,
              answer: `تمام — الجروب كام فرد؟ قولي العدد — مثلًا «جروب 50 فرد ${dateLabel}».`,
              sources: src,
              refused: false,
              context: { checkIn, checkOut, nights, lastIntent: 'group_availability' }
            };
          }
          const fit = await fitGroup(db, pid, guests, checkIn, checkOut);
          const day = fit.day;
          if (day.occupancyPct >= 80) hints.push(`الإشغال مرتفع (${fmtPct(day.occupancyPct)}) — يُفضل تأكيد الحجز مبكرًا.`);
          const distText = fit.placed
            .map((p) => `${p.label} (${p.typeName}${p.floorName ? `، ${p.floorName}` : ''} — ${p.guests} ${p.guests === 1 ? 'فرد' : 'أفراد'}، سعة ${p.capacity})`)
            .join('، ');
          const roomsText = roomsListText(fit.freeRooms, day.suitesWhole, fit.currency);
          const groupCtx: AssistantContext = { checkIn, checkOut, nights, guests, lastIntent: 'group_availability' };
          const perPerson = guests > 0 ? roundMoney(fit.totalPrice / guests) : 0;
          let alternatives: AlternativeDate[] = [];
          let cheapestShift: AvailabilityRich['cheapestShift'] = null;
          if (!fit.fits) {
            alternatives = await findAlternativeDates(db, pid, guests, checkIn, checkOut);
          } else {
            // «ماذا لو» قبل/بعد بيوم: أرخص نافذة مناسبة.
            for (const off of [-1, 1]) {
              const altIn = addDaysISO(checkIn, off);
              const altOut = addDaysISO(checkOut, off);
              const altFit = await fitGroup(db, pid, guests, altIn, altOut);
              if (altFit.fits && altFit.totalPrice < fit.totalPrice) {
                if (!cheapestShift || altFit.totalPrice < cheapestShift.totalPrice) {
                  cheapestShift = {
                    checkIn: altIn,
                    dateLabel: formatDateAr(altIn),
                    totalPrice: altFit.totalPrice,
                    saves: roundMoney(fit.totalPrice - altFit.totalPrice)
                  };
                }
              }
            }
          }
          const draftText = groupMessageDraft(guests, checkIn, checkOut, nights, fit.placed, fit.unplaced, fit.totalPrice, fit.currency, await hotelNameAr(db, pid));
          const rich: AvailabilityRich = {
            kind: 'group',
            checkIn,
            checkOut,
            nights,
            dateLabel,
            totalRooms: day.totalRooms,
            freeCount: day.freeCount,
            occupancyPct: day.occupancyPct,
            freeByType: day.freeByType,
            suitesWhole: day.suitesWhole.map((s) => ({ name: s.name, available: s.available })),
            freeRooms: fit.freeRooms,
            guests,
            distribution: fit.placed,
            unplaced: fit.unplaced,
            totalPrice: fit.totalPrice,
            currency: fit.currency,
            alternatives,
            cheapestShift,
            draftText,
            hints
          };
          if (fit.fits) {
            const shiftText = cheapestShift
              ? ` ماذا لو وصل الجروب ${cheapestShift.dateLabel} بدلًا من ${dateLabel}؟ يوفّر ${fmtMoney(cheapestShift.saves, fit.currency)}.`
              : '';
            return {
              intent,
              answer: `جروب ${guests} فرد يوم ${dateLabel} يناسب ✓.${roomsText} التوزيع (${fit.placed.length} ${fit.placed.length === 1 ? 'غرفة' : 'غرف'}): ${distText}. الإجمالي التقديري ${fmtMoney(fit.totalPrice, fit.currency)} لـ${nightsLabel} (حوالي ${fmtMoney(perPerson, fit.currency)} للفرد في الليلة — بدون ضريبة، تُضاف فقط عند الطلب).${dateNote}${shiftText}${hintText()}`,
              sources: src,
              refused: false,
              context: groupCtx,
              rich
            };
          }
          const placedCount = guests - fit.unplaced;
          const altText =
            alternatives.length > 0
              ? ` أقرب التواريخ التي يناسبها الجروب كاملًا: ${alternatives.map((a) => `${a.dateLabel} (${fmtMoney(a.totalPrice, fit.currency)}، ${a.roomsCount} غرف)`).join('، ')}.`
              : '';
          // The recommendation names the cheapest fitting alternative
          // (findAlternativeDates returns cheapest first) — a reason,
          // not just a list. When no nearby date fits at all, say so
          // plainly instead of leaving the user guessing.
          const name = firstNameOf(user);
          const recText =
            alternatives.length > 0
              ? ` ${name ? `يا ${name}، ` : ''}أنصحك بـ ${alternatives[0].dateLabel} — أرخص تاريخ قريب يناسب الجروب كاملًا (${fmtMoney(alternatives[0].totalPrice, fit.currency)}، ${alternatives[0].roomsCount} غرف).`
              : '';
          const noAltText =
            alternatives.length === 0
              ? ` ولا يوجد تاريخ قريب (خلال أسبوعين) يناسب الجروب كاملًا — في هذا التاريخ أقصى ما يمكن توزيعه هو ${placedCount} فردًا.`
              : '';
          return {
            intent,
            answer: `مش هينفع كده — جروب ${guests} فرد يوم ${dateLabel} لا يناسب كاملًا: يناسب ${placedCount} ${placedCount === 1 ? 'فرد' : 'فردًا'} فقط في ${fit.placed.length} ${fit.placed.length === 1 ? 'غرفة' : 'غرف'}، ويتبقى ${fit.unplaced} ${fit.unplaced === 1 ? 'فرد' : 'أفراد'} بلا غرفة.${roomsText} التوزيع المتاح: ${distText}.${dateNote}${altText}${recText}${noAltText}${hintText()} مسودة رسالة للجروب جاهزة بالأسفل — راجعها قبل الإرسال.`,
            sources: src,
            refused: false,
            context: groupCtx,
            rich
          };
        }

        // Plain day availability: «هل متاح يوم 20؟» — the rooms list
        // leads (v2), from the same source as the endpoint.
        const day = await getDayAvailability(db, pid, checkIn, checkOut);
        if (day.occupancyPct >= 80) hints.push(`الإشغال مرتفع (${fmtPct(day.occupancyPct)}) — يُفضل تأكيد الحجز مبكرًا.`);
        const freeRooms = await getFreeRooms(db, pid, checkIn, checkOut);
        const dayCtx: AssistantContext = { checkIn, checkOut, nights, lastIntent: 'availability' };
        const rich: AvailabilityRich = {
          kind: 'availability',
          checkIn,
          checkOut,
          nights,
          dateLabel,
          totalRooms: day.totalRooms,
          freeCount: day.freeCount,
          occupancyPct: day.occupancyPct,
          freeByType: day.freeByType,
          suitesWhole: day.suitesWhole.map((s) => ({ name: s.name, available: s.available })),
          freeRooms,
          currency: day.currency,
          alternatives: [],
          cheapestShift: null,
          draftText: null,
          hints
        };
        if (day.freeCount > 0) {
          // roomsListText already names the available whole suites;
          // only the blocked ones need a separate mention.
          const blockedSuites = day.suitesWhole.filter((s) => !s.available);
          const suiteText =
            blockedSuites.length > 0
              ? ` ${blockedSuites
                  .map((s) => `${s.name} غير متاح كاملًا${s.blockedRooms.length > 0 ? ` (محجوزة: غرفة ${s.blockedRooms.join('، ')})` : ''}`)
                  .join('، ')}.`
              : '';
          return {
            intent,
            answer: `يوم ${dateLabel} متاح ✓ — ${day.freeCount} غرفة فاضية من أصل ${day.totalRooms}.${roomsListText(freeRooms, day.suitesWhole, day.currency)}${suiteText}${dateNote}${hintText()}`,
            sources: src,
            refused: false,
            context: dayCtx,
            rich
          };
        }
        const alternatives = await findAlternativeDates(db, pid, 1, checkIn, checkOut);
        const altText = alternatives.length > 0 ? ` أقرب التواريخ المتاحة: ${alternatives.map((a) => a.dateLabel).join('، ')}.` : '';
        return {
          intent,
          answer: `يوم ${dateLabel} غير متاح — مفيش غرف فاضية (الإشغال ${fmtPct(day.occupancyPct)}).${dateNote}${altText}${hintText()}`,
          sources: src,
          refused: false,
          context: dayCtx,
          rich: { ...rich, alternatives }
        };
      }
      case 'briefing': {
        const canBoard = hasPerm(user, 'frontdesk.operate', 'reservations.view');
        const canHk = hasPerm(user, 'housekeeping.view');
        const canApprovals = hasPerm(user, 'approvals.view');
        if (!canBoard && !canHk && !canApprovals) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const todayCairo = await todayInPropertyTimezone(db, pid);
        const resolved = resolveBriefingDate(rawQuestion, todayCairo);
        const date = resolved.iso;
        const dateLabel = formatDateAr(date);
        const dayWord =
          resolved.kind === 'today' ? 'النهاردة' :
          resolved.kind === 'tomorrow' ? 'بكرة' :
          resolved.kind === 'yesterday' ? 'امبارح' : `يوم ${dateLabel}`;
        const title =
          resolved.kind === 'today' ? 'تقرير النهاردة' :
          resolved.kind === 'tomorrow' ? 'تقرير بكرة' :
          resolved.kind === 'yesterday' ? 'تقرير امبارح' : `تقرير يوم ${dateLabel}`;
        const header = resolved.kind === 'date' ? title : `${title} — ${dateLabel}`;
        const noteText =
          resolved.note === 'next-month' ? ' (التاريخ ده عدى الشهر ده — فحسبت الشهر الجاي)' :
          resolved.note === 'next-year' ? ' (التاريخ ده عدى السنة دي — فحسبت السنة الجاية)' : '';
        const briefing = await getDailyBriefing(db, user, date);
        const hk = canHk ? await getHousekeepingData(db, pid) : null;
        const parts: string[] = [];
        const sources: string[] = [];
        const base = briefing.baseCurrency;
        if (briefing.arrivals) {
          sources.push(`لوحة الاستقبال • ${date}`);
          const a = briefing.arrivals;
          if (a.count === 0) {
            parts.push(`الوصول: لا يوجد وصول ${dayWord} (تم وصول ${a.done}).`);
          } else {
            const items = a.items
              .map((it) => `${it.guestName} (غرفة ${it.roomNumber} — عليه ${fmtMoney(it.guestDue, it.currency)})`)
              .join('، ');
            const more = a.count > a.items.length ? ` — و${a.count - a.items.length} آخرين` : '';
            parts.push(`الوصول (${a.count} — تم ${a.done}): ${items}${more}.`);
          }
        }
        if (briefing.departures) {
          const d = briefing.departures;
          if (d.count === 0) {
            parts.push(`المغادرة: لا توجد مغادرة ${dayWord} (تمت مغادرة ${d.done}).`);
          } else {
            const items = d.items
              .map((it) => {
                const pend = it.pendingCoveredDue > 0.01 ? ` + معلّق ${fmtMoney(it.pendingCoveredDue, it.currency)}` : '';
                return `${it.guestName} (غرفة ${it.roomNumber} — عليه ${fmtMoney(it.guestDue, it.currency)}${pend})`;
              })
              .join('، ');
            const more = d.count > d.items.length ? ` — و${d.count - d.items.length} آخرين` : '';
            parts.push(`المغادرة (${d.count} — تم ${d.done}): ${items}${more}.`);
          }
        }
        if (briefing.occupancy) {
          sources.push(`الإتاحة • ${date}`);
          const o = briefing.occupancy;
          const nightWord =
            resolved.kind === 'today' ? 'الليلة' :
            resolved.kind === 'tomorrow' ? 'ليلة بكرة' :
            resolved.kind === 'yesterday' ? 'ليلة امبارح' : `ليلة ${dateLabel}`;
          const maintPart = o.maintenanceRooms > 0 ? `، و${o.maintenanceRooms} خارج الخدمة/صيانة` : '';
          const typePart = o.freeByType.length > 0
            ? ` الفاضي حسب النوع: ${o.freeByType.map((t) => `${t.typeName} ${t.count}`).join('، ')}.`
            : '';
          parts.push(`إشغال ${nightWord} ${fmtPct(o.occupancyPct)} — ${o.occupiedRooms} غرفة مشغولة من أصل ${o.totalRooms}، و${o.freeRooms} فاضية${maintPart}.${typePart}`);
        }
        if (briefing.collections) {
          sources.push(`تذكيرات التحصيل • ${date}`);
          const c = briefing.collections;
          const warn = c.unconvertedCurrencies.length > 0
            ? ` تنبيه: مبالغ بعملة ${c.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.`
            : '';
          if (c.dueTodayCount === 0 && c.overdueCount === 0) {
            parts.push(`التحصيلات المتوقعة: لا توجد تحصيلات مستحقة ${dayWord} — والمتبقي الإجمالي على الحجوزات ${fmtMoney(c.remaining, base)}.${warn}`);
          } else {
            const rows = c.rows
              .map((r) => {
                const late = r.overdue > 0.005
                  ? ` (منها متأخر ${fmtMoney(r.overdue, r.currency)}${r.daysLate > 0 ? ` منذ ${r.daysLate} ${r.daysLate === 1 ? 'يوم' : 'أيام'}` : ''})`
                  : '';
                return `غرفة ${r.roomNumber} — ${fmtMoney(r.totalDue, r.currency)}${late}`;
              })
              .join('، ');
            const more = c.rowsTotal > c.rows.length ? ` — و${c.rowsTotal - c.rows.length} حجوزات أخرى` : '';
            const followPart = c.followUpCount > 0 ? `، و${c.followUpCount} متابعة مدير (ادفع لاحقًا)` : '';
            const pendPart = c.pendingAwaitingConfirmation > 0.01 ? `، و${fmtMoney(c.pendingAwaitingConfirmation, base)} بانتظار التأكيد (لا تُحسب محصَّلة)` : '';
            parts.push(`التحصيلات المتوقعة ${fmtMoney(c.expectedToday, base)} على ${c.dueTodayCount} حجوزات — تم تحصيل ${fmtMoney(c.collectedToday, base)} حتى الآن، والمتبقي ${fmtMoney(c.remaining, base)}، والمتأخر ${fmtMoney(c.overdueTotal, base)} على ${c.overdueCount} حجوزات${followPart}${pendPart}: ${rows}${more}.${warn}`);
          }
        }
        {
          sources.push(`مركز الموافقات • ${date}`);
          const ap = briefing.approvals;
          if (ap.count === 0) {
            parts.push(`الموافقات المعلقة: لا توجد موافقات معلقة${ap.ownOnly ? ' باسمك' : ''}.`);
          } else {
            const items = ap.items
              .map((it) => `${it.typeLabel} ${fmtMoney(it.amount, it.currency)} — ${it.requesterName}${it.bookingNumber ? ` (${it.bookingNumber})` : ''} — منذ ${it.ageDays} ${it.ageDays === 1 ? 'يوم' : 'أيام'}`)
              .join('، ');
            const more = ap.count > ap.items.length ? ` — والإجمالي ${ap.count} طلبات` : '';
            parts.push(`الموافقات المعلقة (${ap.count}${ap.ownOnly ? ' باسمك فقط' : ''}): ${items}${more}.`);
          }
        }
        if (hk) {
          sources.push(`النظافة وتجهيز الغرف • ${today}`);
          if (hk.dirtyCount === 0) {
            parts.push('الغرف المتسخة: لا توجد غرف متسخة حاليًا.');
          } else {
            const cleanPart = hk.cleaningCount > 0 ? ` وفيه ${hk.cleaningCount} غرفة قيد التنظيف.` : '';
            const inspPart = hk.inspectedCount > 0 ? ` و${hk.inspectedCount} بانتظار الفحص.` : '';
            parts.push(`الغرف المتسخة حاليًا (${hk.dirtyCount}): ${hk.dirtyRooms.map((r) => `غرفة ${r}`).join('، ')}.${cleanPart}${inspPart}`);
          }
        }
        const rich: BriefingRich = {
          kind: 'briefing',
          date,
          dateLabel,
          dateKind: resolved.kind,
          baseCurrency: base,
          arrivals: briefing.arrivals,
          departures: briefing.departures,
          occupancy: briefing.occupancy,
          collections: briefing.collections,
          approvals: briefing.approvals,
          housekeeping: hk
            ? { dirtyCount: hk.dirtyCount, dirtyRooms: hk.dirtyRooms, cleaningCount: hk.cleaningCount, inspectedCount: hk.inspectedCount, readyCount: hk.readyCount }
            : null
        };
        return {
          intent,
          answer: `${header}${noteText}:\n${parts.join('\n')}`,
          sources,
          refused: false,
          rich
        };
      }
      case 'collections': {
        const coll = await getCollectionsAnswer(db, user);
        if (!coll) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const base = coll.baseCurrency;
        const src = [`تذكيرات التحصيل • ${coll.date}`];
        const ownPart = coll.ownOnly ? ' (حجوزاتك فقط)' : '';
        const warn = coll.unconvertedCurrencies.length > 0
          ? ` تنبيه: مبالغ بعملة ${coll.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.`
          : '';
        const pendPart = coll.pendingAwaitingConfirmation > 0.01
          ? `، و${fmtMoney(coll.pendingAwaitingConfirmation, base)} بانتظار التأكيد (لا تُحسب محصَّلة)`
          : '';
        const followPart = coll.followUpCount > 0 ? `، و${coll.followUpCount} متابعة مدير (ادفع لاحقًا)` : '';
        const parts: string[] = [];
        if (coll.rowsTotal === 0) {
          parts.push(`لا توجد ديون مستحقة اليوم${ownPart} — والمتبقي الإجمالي على الحجوزات ${fmtMoney(coll.remaining, base)}.${warn}`);
        } else {
          parts.push(
            `المستحق اليوم${ownPart} ${fmtMoney(coll.expectedToday, base)} على ${coll.dueTodayCount} حجوزات — تم تحصيل ${fmtMoney(coll.collectedToday, base)} حتى الآن، والمتبقي الإجمالي ${fmtMoney(coll.remaining, base)}، والمتأخر ${fmtMoney(coll.overdueTotal, base)} على ${coll.overdueCount} حجوزات${followPart}${pendPart}.${warn}`
          );
          const items = coll.rows
            .map((r) => {
              const late = r.overdue > 0.005
                ? ` — منها متأخر ${fmtMoney(r.overdue, r.currency)}${r.daysLate > 0 ? ` منذ ${r.daysLate} ${r.daysLate === 1 ? 'يوم' : 'أيام'}` : ''}`
                : '';
              const pend = r.pendingAmount > 0.01 ? ` + معلّق ${fmtMoney(r.pendingAmount, r.currency)} بانتظار التأكيد` : '';
              const reminded = r.remindable === false ? ' (سبق تذكيرها)' : '';
              return `غرفة ${r.roomNumber} — ${r.guestName} — ${fmtMoney(r.totalDue, r.currency)}${late}${pend}${reminded}`;
            })
            .join('، ');
          const more = coll.rowsTotal > coll.rows.length ? ` — و${coll.rowsTotal - coll.rows.length} حجوزات أخرى` : '';
          parts.push(`اتصل بهم اليوم (مرتبًا بالأقدم): ${items}${more}.`);
        }
        if (coll.pendingRows.length > 0) {
          const items = coll.pendingRows
            .map((r) => `غرفة ${r.roomNumber} — ${r.guestName} — ${fmtMoney(r.totalDue, r.currency)}`)
            .join('، ');
          parts.push(`بانتظار التأكيد — مدفوعة على حساب النزيل ولا تُحصَّل مرة أخرى: ${items}.`);
        }
        if (coll.followUps.length > 0) {
          const items = coll.followUps
            .map((f) => `غرفة ${f.roomNumber} — ${f.guestName} — عليه ${fmtMoney(f.balanceDue, f.currency)}${f.payLaterNote ? ` (ملاحظة: ${f.payLaterNote})` : ''}`)
            .join('، ');
          const more = coll.followUpCount > coll.followUps.length ? ` — والإجمالي ${coll.followUpCount} متابعات` : '';
          parts.push(`ادفع لاحقًا — متابعة مدير (الرصيد يبقى ظاهرًا): ${items}${more}.`);
        }
        return {
          intent,
          answer: `التحصيلات — اليوم ${coll.dateLabel}${ownPart}:\n${parts.join('\n')}`,
          sources: src,
          refused: false,
          rich: coll
        };
      }
      case 'alerts': {
        const al = await getAlertsAnswer(db, user);
        if (!al) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const src = [`تنبيهات المساعد • ${al.date}`];
        const ownPart = al.ownOnly ? ' (حجوزاتك فقط)' : '';
        if (al.total === 0) {
          return {
            intent,
            answer: `كل حاجة تمام — لا توجد تنبيهات تستدعي الانتباه${ownPart} (اليوم ${al.dateLabel}).`,
            sources: src,
            refused: false,
            rich: al
          };
        }
        const sevPart = [
          al.highCount > 0 ? `${al.highCount} ${al.highCount === 1 ? 'خطير' : 'خطيرة'}` : '',
          al.mediumCount > 0 ? `${al.mediumCount} ${al.mediumCount === 1 ? 'متوسط' : 'متوسطة'}` : '',
          al.lowCount > 0 ? `${al.lowCount} ${al.lowCount === 1 ? 'بسيط' : 'بسيطة'}` : ''
        ]
          .filter(Boolean)
          .join(' و');
        const lines = al.items.map((it) => `• ${it.text}`).join('\n');
        const more = al.total > al.items.length ? `\nو${al.total - al.items.length} تنبيهات أخرى — راجع الصفحات المعنية.` : '';
        return {
          intent,
          answer: `التنبيهات — اليوم ${al.dateLabel}${ownPart}: فيه ${al.total} تنبيهات (${sevPart})، مرتبة بالأخطر أولًا:\n${lines}${more}`,
          sources: src,
          refused: false,
          rich: al
        };
      }
      case 'guest_crm': {
        const query = (detected.guestQuery || '').trim();
        if (!query && !detected.roomNumber) {
          return {
            intent,
            answer: 'حدد اسم الضيف — مثال: «الضيف أحمد محمد جه كام مرة؟» أو «أحمد ده VIP؟» أو «ضيف الغرفة 305».',
            sources: [],
            refused: false
          };
        }
        const res = await getGuestCrmAnswer(db, user, query, detected.roomNumber);
        if (!res) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (res.status === 'not-found') {
          return {
            intent,
            answer: res.query ? `لم أجد ضيفًا باسم «${res.query}».` : 'لم أجد ضيفًا بهذا الوصف.',
            sources: [],
            refused: false
          };
        }
        if (res.status === 'ambiguous') {
          const list = res.candidates
            .map((c) => `${c.nameAr || c.name} (${c.code})`)
            .join('، ');
          return {
            intent,
            answer: `وجدت أكثر من ضيف بهذا الاسم: ${list} — حدد الضيف باسمه الكامل أو برقم هاتفه.`,
            sources: [],
            refused: false
          };
        }
        const r = res.rich;
        const ownPart = r.ownOnly ? ' (حجوزاتك فقط)' : '';
        const src = [`ملف الضيف • ${r.guestCode}`];
        const lines: string[] = [];
        // Blacklist first — a warning that must never be missed.
        if (r.isBlacklisted) {
          lines.push(`⚠ تحذير: هذا الضيف في القائمة السوداء — السبب: ${r.blacklistReason || 'بدون سبب مسجل — راجع المدير'}.`);
        }
        lines.push(
          r.visits > 0
            ? `الزيارات: ${r.visits} — آخر زيارة ${r.lastVisitLabel}.`
            : 'بلا زيارات سابقة — ضيف جديد.'
        );
        lines.push(`المدفوع المعتمد: ${fmtMoney(r.totalPaidBase, r.baseCurrency)}.`);
        if (r.openBalanceBase > 0.005) {
          lines.push(
            `المتبقي عليه: ${fmtMoney(r.openBalanceBase, r.baseCurrency)}${r.pendingAmountBase > 0.005 ? ` — منها معلّق بانتظار التأكيد ${fmtMoney(r.pendingAmountBase, r.baseCurrency)} (لا يُحصَّل مرة أخرى)` : ''}.`
          );
        } else {
          lines.push(
            `المتبقي عليه: 0 — مدفوع بالكامل${r.pendingAmountBase > 0.005 ? ` (وفيه معلّق بانتظار التأكيد ${fmtMoney(r.pendingAmountBase, r.baseCurrency)})` : ''}.`
          );
        }
        if (r.creditBalanceBase > 0.005) {
          lines.push(`رصيد دائن له: ${fmtMoney(r.creditBalanceBase, r.baseCurrency)}.`);
        }
        lines.push(
          r.vipLevel !== 'STANDARD'
            ? `VIP: ${r.vipLabel}${r.vipReason ? ` — ${r.vipReason}` : ''}.`
            : 'ليس VIP (مستوى عادي).'
        );
        lines.push(
          r.preferences.length > 0
            ? `التفضيلات: ${r.preferences.join('، ')}.`
            : 'لا تفضيلات مسجلة.'
        );
        if (r.openComplaintsCount > 0) {
          const titles = r.openComplaints.map((c) => c.title).filter(Boolean).join('، ');
          lines.push(
            `شكاوى مفتوحة (${r.openComplaintsCount})${titles ? `: ${titles}` : ''}${r.openComplaintsCount > r.openComplaints.length ? ' — وغيرها' : ''}.`
          );
        } else {
          lines.push('لا شكاوى مفتوحة.');
        }
        lines.push(
          r.currentStay
            ? `مقيم الآن: غرفة ${r.currentStay.roomNumber} حتى ${r.currentStay.checkOut}.`
            : 'ليس مقيمًا حاليًا.'
        );
        if (r.stays.length > 0) {
          lines.push(
            `آخر الإقامات: ${r.stays.map((s) => `${s.bookingNumber} — غرفة ${s.roomNumber} (${s.checkIn} → ${s.checkOut})`).join('، ')}.`
          );
        }
        if (r.unconvertedCurrencies.length > 0) {
          lines.push(`تنبيه: مبالغ بعملة ${r.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.`);
        }
        return {
          intent,
          answer: `ملف الضيف — ${r.guestNameAr || r.guestName} (${r.guestCode})${r.phone ? ` — ${r.phone}` : ''}${ownPart}:\n${lines.join('\n')}`,
          sources: src,
          refused: false,
          rich: r
        };
      }
      case 'folio_explain':
      case 'folio_why_due':
      case 'folio_upgrade':
      case 'folio_preferences': {
        const query = (detected.guestQuery || '').trim();
        if (!query && !detected.roomNumber && !detected.bookingNumber) {
          return {
            intent,
            answer: 'حدد الضيف — مثال: «اشرح فاتورة ضيف غرفة 101» أو «ليه ضيف غرفة 101 عليه كذا؟» أو «اقترح ترقية مجانية لضيف غرفة 101» أو «إيه تفضيلات الضيف ده؟».',
            sources: [],
            refused: false
          };
        }
        const opts = { query, roomNumber: detected.roomNumber, bookingNumber: detected.bookingNumber };
        const res =
          intent === 'folio_explain'
            ? await getFolioExplainAnswer(db, user, opts)
            : intent === 'folio_why_due'
              ? await getFolioWhyDueAnswer(db, user, opts)
              : intent === 'folio_upgrade'
                ? await getFolioUpgradeAnswer(db, user, opts)
                : await getFolioPreferencesAnswer(db, user, opts);
        if (!res) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (res.status === 'not-found') {
          return { intent, answer: res.message, sources: [], refused: false };
        }
        if (res.status === 'ambiguous') {
          const list = res.candidates
            .map((c) => `${c.nameAr || c.name} (${c.code})`)
            .join('، ');
          return {
            intent,
            answer: `وجدت أكثر من ضيف بهذا الاسم: ${list} — حدد الضيف باسمه الكامل أو برقم هاتفه أو برقم غرفته.`,
            sources: [],
            refused: false
          };
        }
        return { intent, answer: res.answer, sources: res.sources, refused: false, rich: res.rich };
      }
      case 'greeting': {
        const name = firstNameOf(user);
        const hotelAr = await hotelNameAr(db, pid);
        // Role-scoped greeting (Muhammad 2026-12-28): Astro only
        // ever names questions THIS user's permissions answer — the
        // manager's catalog is never recited to staff.
        return {
          intent,
          answer:
            `${name ? `أهلًا يا ${name}، ` : 'أهلًا بيك، '}أنا Astro — صديقك وشريكك في ${hotelAr}. اسألني عن شغل يومك وأجاوبك من بيانات النظام الحية فقط، واللي مش عارفه مش هألف فيه. جرّب: ${exampleQuestionsFor(user, 4)}. ولو علّمتني اسم أو مصطلح بفتكره — تعليم المدير بيطبق على طول، وتعليم الموظف بيبقى اقتراح لحد ما المدير يعتمده.`,
          sources: [],
          refused: false,
          context: ctx ?? null
        };
      }
      case 'knowledge': {
        const entry = detected.knowledgeId ? findKnowledge(detected.knowledgeId) : undefined;
        if (!entry) return refusalAnswer(intent, PERMISSION_REFUSAL);
        const isMgr = ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(user.roleCode);
        if (!knowledgeAllowed(entry, user.permissions, isMgr)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const src = [`معرفة أسترو • إصدار ${ASSISTANT_KNOWLEDGE_VERSION}`];
        const base = await getBaseCurrency(db, pid);
        if (entry.liveKind === 'essentials') {
          const month = today.slice(0, 7);
          await ensureSeedItems(db, pid);
          await ensureMonthEntries(db, pid, month);
          const view = await getMonthView(db, pid, month, today);
          const t = view.totals;
          const lines = view.entries
            .filter((en) => en.remainingAmount > 0)
            .map((en) => `${en.nameAr}: فاضل ${fmtMoney(en.remainingAmount, en.currency)} (مستحق ${en.dueDate})`)
            .join('، ');
          return { intent, refused: false, sources: [...src, `الأساسيات الشهرية • ${month}`], context: ctx ?? null,
            answer: `فاضل عليك في أساسيات الشهر ده ${fmtMoney(t.totalRemaining, base)} — الإجمالي الأساسي ${fmtMoney(t.totalDue, base)} والمدفوع ${fmtMoney(t.totalPaid, base)}.${lines ? ` اللي لسه فاضل: ${lines}.` : ' كله مدفوع أو لسه ما ضبطتش مبالغ البنود.'} الكهرباء تقديرية لحد ما تحط الإيصال الفعلي، والمرتبات من المسير المعتمد من غير ازدواج.` };
        }
        if (entry.liveKind === 'tours_december') {
          const year = today.slice(0, 4);
          const control = await getTourControl(db, pid, { from: `${year}-12-01`, to: `${year}-12-31` });
          const t = control.totals;
          const canProfit = isMgr || hasPerm(user, 'accounting.view', 'tours.manage');
          return { intent, refused: false, sources: [...src, `تبويب الرحلات • ديسمبر ${year}`], context: ctx ?? null,
            answer: t.bookings === 0
              ? `رحلات ديسمبر ${year}: لا رحلات مسجلة لسه في كيلاني 3.`
              : `رحلات ديسمبر ${year}: ${t.bookings} رحلة، مبيعات ${fmtMoney(t.revenue, base)}، محصّل مباشر ومرحّل ${fmtMoney(t.directCollected, base)}، على الفوليو ${fmtMoney(t.onFolio, base)}، فاضل على النزلاء ${fmtMoney(t.guestDue, base)}${canProfit ? `، تكلفة الشركات ${fmtMoney(t.cost, base)} اتسدد منها ${fmtMoney(t.settled, base)} وفاضل مستحق ${fmtMoney(t.due, base)}، والربح ${fmtMoney(t.profit, base)}` : ''}.` };
        }
        if (entry.liveKind === 'liquidity') {
          const liq = await getLiquidityDistribution(db, pid);
          return { intent, refused: false, sources: [...src, `الحاويات • ${today}`], context: ctx ?? null,
            answer: `السيولة المؤكدة عندنا ${fmtMoney(liq.grandTotalBase, base)} — دي الفلوس المؤكدة فعلًا في الحاويات، والمعلّق اللي لسه ما تأكدش مش داخل فيها.` };
        }
        if (entry.liveKind === 'money_where') {
          const pnl = await getMonthlyPnL(db, pid, 1);
          const row = pnl.months[pnl.months.length - 1];
          const top = pnl.accounts
            .filter((a) => a.account_type === 'EXPENSE')
            .map((a) => ({ name: a.name_ar, amount: a.monthly[row.month] || 0 }))
            .filter((a) => a.amount > 0)
            .sort((a, b) => b.amount - a.amount)
            .slice(0, 5)
            .map((a) => `${a.name} ${fmtMoney(a.amount, base)}`)
            .join('، ');
          return { intent, refused: false, sources: [...src, `الدفتر • ${row.month}`], context: ctx ?? null,
            answer: `الفلوس الشهر ده من الدفتر الحي: داخل ${fmtMoney(row.revenue, base)} وخارج مصروفات ${fmtMoney(row.expense, base)} والصافي ${fmtMoney(row.netIncome, base)}.${top ? ` أكبر بنود الخروج: ${top}.` : ''}` };
        }
        return { intent, refused: false, sources: src, context: ctx ?? null,
          answer: `${entry.answer}${entry.exampleAr ? ` مثال: ${entry.exampleAr}` : ''}` };
      }
      case 'system_help': {
        const route = detected.systemRoute;
        const name = firstNameOf(user);
        // Role-scoped: a page outside the caller's permissions is
        // never named, described or hinted at — neutral refusal.
        if (route === '__current__') {
          const page = currentPage ? findSystemPage(currentPage) : undefined;
          if (!page || !pageAllowed(page, user.permissions)) {
            return refusalAnswer(intent, PERMISSION_REFUSAL);
          }
          const rich: SystemHelpRich = {
            kind: 'system_help',
            route: page.route,
            title: page.titleAr,
            what: page.what,
            tabs: page.tabs,
            isCurrentPage: true,
            canOpen: true
          };
          return {
            intent,
            answer: `أنت دلوقتي في صفحة «${page.titleAr}» — ${page.what}${page.tabs.length > 0 ? ` تبويباتها: ${page.tabs.join('، ')}.` : ''}`,
            sources: [],
            refused: false,
            context: ctx ?? null,
            rich
          };
        }
        const page = route ? findSystemPage(route) : undefined;
        if (!page) {
          return {
            intent,
            answer: `${name ? `يا ${name}، ` : ''}مش لاقي الصفحة دي — قولي اسمها تاني.`,
            sources: [],
            refused: false,
            context: ctx ?? null
          };
        }
        if (!pageAllowed(page, user.permissions)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const rich: SystemHelpRich = {
          kind: 'system_help',
          route: page.route,
          title: page.titleAr,
          what: page.what,
          tabs: page.tabs,
          isCurrentPage: currentPage === page.route,
          canOpen: true
        };
        return {
          intent,
          answer: `صفحة «${page.titleAr}» — ${page.what}${page.tabs.length > 0 ? ` تبويباتها: ${page.tabs.join('، ')}.` : ''} اضغط على الزر بالأسفل وأنا أفتحهالك.`,
          sources: [],
          refused: false,
          context: ctx ?? null,
          rich
        };
      }
      case 'unknown': {
        const name = firstNameOf(user);
        const hint = ctx?.checkIn
          ? ` إحنا بنتكلم عن ${contextSummary(ctx)} — لو قصدك تكمل على نفس الموضوع، قولي مثلًا «خاليهم 70» أو «واليوم اللي بعده؟».`
          : '';
        return {
          intent,
          answer: `${name ? `يا ${name}، ` : ''}مش فاهم قصدك بالظبط — واللي مش عارفه مش هألف فيه. جرب تصيغ السؤال من الأول، أو اسألني عن حاجة من دول: ${exampleQuestions(user)}${hint}`,
          sources: [],
          refused: false,
          context: ctx ?? null
        };
      }
      case 'arrivals':
      case 'departures':
      case 'occupancy':
      case 'collected_today':
      case 'collected_by_method':
      case 'revenue_today':
      case 'checked_out_with_balance': {
        const boardGate =
          intent === 'collected_today' || intent === 'collected_by_method'
            ? hasPerm(user, 'payments.view')
            : intent === 'revenue_today'
              ? hasPerm(user, 'accounting.view')
              : intent === 'occupancy'
                ? hasPerm(user, 'frontdesk.operate', 'reservations.view', 'rooms.view')
                : hasPerm(user, 'frontdesk.operate', 'reservations.view');
        if (!boardGate) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        // QA30 (perf): occupancy needs only the room-status counts.
        // Loading the whole board (arrivals/departures/receivables over
        // EVERY booking) made «نسبة الإشغال؟» cost ~62 SQL / 270ms on
        // large data. Same counts, same answer, one query.
        if (intent === 'occupancy') {
          const stats = await db
            .prepare(
              `SELECT COUNT(*) AS total,
                 SUM(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END) AS available,
                 SUM(CASE WHEN status = 'OCCUPIED' THEN 1 ELSE 0 END) AS occupied,
                 SUM(CASE WHEN status = 'RESERVED' THEN 1 ELSE 0 END) AS reserved,
                 SUM(CASE WHEN status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
                 SUM(CASE WHEN status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
                 SUM(CASE WHEN status IN ('MAINTENANCE','OUT_OF_SERVICE') THEN 1 ELSE 0 END) AS maintenance
               FROM rooms WHERE property_id = ? AND is_active`
            )
            .get(pid) as { total: number; available: number; occupied: number; reserved: number; dirty: number; cleaning: number; maintenance: number };
          const total = Number(stats.total || 0);
          const occupancyPct = total > 0 ? roundMoney((Number(stats.occupied || 0) / total) * 100) : 0;
          return {
            intent,
            answer: `نسبة الإشغال ${fmtPct(occupancyPct)} — ${Number(stats.occupied || 0)} غرفة مشغولة من أصل ${total}. متاح ${Number(stats.available || 0)}، محجوز ${Number(stats.reserved || 0)}، متسخ ${Number(stats.dirty || 0)}، قيد التنظيف ${Number(stats.cleaning || 0)}، وخارج الخدمة/صيانة ${Number(stats.maintenance || 0)}.`,
            sources: [`لوحة الاستقبال • ${today}`],
            refused: false
          };
        }
        const board = await getBoardData(db, pid);
        const src = [`لوحة الاستقبال • ${today}`];
        if (intent === 'arrivals') {
          if (board.arrivals.length === 0) {
            return { intent, answer: `لا يوجد وصول اليوم (${today}) — تم وصول ${board.arrivalsDone} من أصل 0.`, sources: src, refused: false };
          }
          const names = board.arrivals.slice(0, 10).map((a) => `${String(a.full_name_ar || a.full_name)} (غرفة ${String(a.room_number)})`).join('، ');
          const more = board.arrivals.length > 10 ? `، و${board.arrivals.length - 10} آخرين` : '';
          return { intent, answer: `واصل النهاردة ${board.arrivals.length} — تم وصول ${board.arrivalsDone} منهم: ${names}${more}.`, sources: src, refused: false };
        }
        if (intent === 'departures') {
          if (board.departures.length === 0) {
            return { intent, answer: `لا توجد مغادرة اليوم (${today}) — تمت مغادرة ${board.departuresDone}.`, sources: src, refused: false };
          }
          const names = board.departures.slice(0, 10).map((a) => {
            const guestDue = Number((a as Record<string, unknown>).guest_due ?? (a as Record<string, unknown>).balance_due ?? 0);
            const pending = Number((a as Record<string, unknown>).pending_covered_due ?? 0);
            const cur = String(a.balance_currency || board.baseCurrency);
            return `${String(a.full_name_ar || a.full_name)} (غرفة ${String(a.room_number)} — عليه ${fmtMoney(guestDue, cur)}${pending > 0.01 ? ` + معلّق ${fmtMoney(pending, cur)}` : ''})`;
          }).join('، ');
          const more = board.departures.length > 10 ? `، و${board.departures.length - 10} آخرين` : '';
          return { intent, answer: `ماشي النهاردة ${board.departures.length} — تمت مغادرة ${board.departuresDone} منهم: ${names}${more}.`, sources: src, refused: false };
        }
        if (intent === 'collected_today') {
          const warn = board.collectedFxUnconverted.length > 0
            ? ` تنبيه: فيه مبالغ بعملة ${board.collectedFxUnconverted.join('، ')} لم تُحسب لعدم وجود سعر صرف محفوظ.`
            : '';
          return {
            intent,
            answer: `حصلنا النهاردة ${fmtMoney(board.collectedToday, board.baseCurrency)} (مدفوعات معتمدة فقط — المعلق لا يُحسب محصَّلًا).${warn}`,
            sources: src,
            refused: false
          };
        }
        if (intent === 'collected_by_method') {
          if (board.collectedByMethod.length === 0) {
            return { intent, answer: `لم يُحصَّل شيء معتمد النهاردة بعد (${fmtMoney(0, board.baseCurrency)}).`, sources: src, refused: false };
          }
          const parts = board.collectedByMethod.map((m) => `${m.label_ar} ${fmtMoney(m.amount, board.baseCurrency)} (${m.count})`).join('، ');
          return { intent, answer: `المحصَّل النهاردة ${fmtMoney(board.collectedToday, board.baseCurrency)}، مقسّم حسب الطريقة: ${parts}.`, sources: src, refused: false };
        }
        if (intent === 'revenue_today') {
          // QA28 roles: whole-hotel revenue/expenses need accounting
          // or owner reports — dashboard.view alone never leaks money
          // (069 principle), and frontdesk.operate must not answer it.
          if (!hasPerm(user, 'accounting.view', 'owner_reports.view')) {
            return refusalAnswer(intent, PERMISSION_REFUSAL);
          }
          return {
            intent,
            answer: `إيراد اليوم ${fmtMoney(board.revenueToday, board.baseCurrency)}، ومصروف اليوم ${fmtMoney(board.expensesToday, board.baseCurrency)} (قيود معتمدة POSTED فقط).`,
            sources: [`لوحة الاستقبال • ${today}`, 'دفتر اليومية • قيود POSTED'],
            refused: false
          };
        }
        // checked_out_with_balance
        if (board.checkedOutWithBalance.length === 0) {
          return { intent, answer: 'لا يوجد ضيوف غادروا خلال آخر 30 يومًا وما زال عليهم مبلغ.', sources: src, refused: false };
        }
        const names = board.checkedOutWithBalance.slice(0, 5).map((c) => {
          const duePart = c.guest_due > 0.01
            ? fmtMoney(c.guest_due, c.currency)
            : `معلّق بانتظار التأكيد ${fmtMoney(c.pending_covered_due, c.currency)}`;
          return `${c.guest_name} (غرفة ${c.room_number} — ${duePart} — غادر ${c.check_out_date})`;
        }).join('، ');
        const more = board.checkedOutWithBalance.length > 5 ? ` — والإجمالي ${board.checkedOutWithBalance.length} ضيوف` : '';
        return { intent, answer: `غادروا وعليهم فلوس: ${names}${more}.`, sources: src, refused: false };
      }
      case 'pending': {
        const board = await getBoardData(db, pid);
        const src = [`لوحة الاستقبال • ${today}`];
        if (hasPerm(user, 'approvals.view')) {
          const warn = board.pendingFxUnconverted.length > 0
            ? ` تنبيه: فيه مبالغ معلقة بعملة ${board.pendingFxUnconverted.join('، ')} لم تُحسب لعدم وجود سعر صرف محفوظ.`
            : '';
          return {
            intent,
            answer: `المعلق علينا ${fmtMoney(board.pendingAmount, board.baseCurrency)} على ${board.pendingCount} دفعة، وعدد طلبات الاعتماد المعلقة ${board.pendingApprovalsCount}. المعلق لا يُحسب محصَّلًا معتمدًا، لكنه يُعتبر مدفوعًا على حساب النزيل (يقلل المتبقي عليه) حتى يُعتمد أو يُرفض.${warn}`,
            sources: src,
            refused: false
          };
        }
        const mine = await getMyPending(db, user);
        if (mine.length === 0) {
          return { intent, answer: 'لا توجد طلبات معلقة باسمك حاليًا.', sources: ['معلقاتي • اليوم'], refused: false };
        }
        const total = roundMoney(mine.reduce((s, m) => s + m.amount, 0));
        const items = mine.slice(0, 5).map((m) => `${m.request_type} ${fmtMoney(m.amount, m.currency)} (${m.request_number})`).join('، ');
        return {
          intent,
          answer: `معلقاتك أنت فقط: ${mine.length} طلبات بإجمالي ${fmtMoney(total, board.baseCurrency)} — ${items}.`,
          sources: ['معلقاتي • اليوم'],
          refused: false
        };
      }
      case 'approvals_pending': {
        if (hasPerm(user, 'approvals.view')) {
          const rows = await db
            .prepare(
              `SELECT ar.*, u1.full_name AS requester_name, bk.booking_number
               FROM approval_requests ar JOIN users u1 ON u1.id = ar.requested_by
               LEFT JOIN bookings bk ON bk.id = ar.booking_id
               WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL'
               ORDER BY ar.requested_at ASC LIMIT 10`
            )
            .all(pid) as Array<Record<string, unknown>>;
          if (rows.length === 0) {
            return { intent, answer: 'لا توجد موافقات معلقة حاليًا.', sources: [`مركز الموافقات • ${today}`], refused: false };
          }
          const total = await db
            .prepare(`SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'`)
            .get(pid) as { cnt: number };
          const pendingBase = await getBaseCurrency(db, pid);
          const items = rows.slice(0, 5).map((r) => `${operationTypeLabel(r.operation_type)} ${fmtMoney(Number(r.amount || 0), String(r.currency || pendingBase))} — ${String(r.requester_name)}${r.booking_number ? ` (${String(r.booking_number)})` : ''}`).join('، ');
          const more = Number(total.cnt) > 5 ? ` — والإجمالي ${total.cnt} طلبات معلقة` : '';
          return { intent, answer: `عندنا موافقات معلقة: ${items}${more}.`, sources: [`مركز الموافقات • ${today}`], refused: false };
        }
        const mine = await getMyPending(db, user);
        if (mine.length === 0) {
          return { intent, answer: 'لا توجد طلبات معلقة باسمك حاليًا.', sources: ['معلقاتي • اليوم'], refused: false };
        }
        const items = mine.slice(0, 5).map((m) => `${m.request_type} ${fmtMoney(m.amount, m.currency)} (${m.request_number})`).join('، ');
        return { intent, answer: `معلقاتك أنت فقط: ${items}.`, sources: ['معلقاتي • اليوم'], refused: false };
      }
      case 'cash_boxes': {
        if (!hasPerm(user, 'cash.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const boxes = await enrichCashBoxes(db, pid);
        const totals = computeCashTotals(boxes, await getBaseCurrency(db, pid));
        const base = await getBaseCurrency(db, pid);
        const lines = boxes
          .filter((b) => b.is_active)
          .map((b) => `${b.name_ar}: ${fmtMoney(Number(b.current_balance || 0), String(b.currency || base))}${String(b.currency || '').toUpperCase() !== base.toUpperCase() ? ` (≈ ${fmtMoney(Number(b.current_balance_base || 0), base)})` : ''}`);
        const warn = totals.fx_unconverted_box_ids.length > 0
          ? ' تنبيه: فيه خزنة بعملة بلا سعر صرف محفوظ — رصيدها لم يدخل الإجمالي.'
          : '';
        return {
          intent,
          answer: `الخزنة فيها إجمالي ${fmtMoney(totals.grand_total, base)} (بالعملة الأساسية). ${lines.join('، ')}. والمعلق على الخزن ${fmtMoney(totals.total_pending, base)} — لا يدخل الرصيد المؤكد.${warn}`,
          sources: [`صفحة الخزنة • ${today}`],
          refused: false
        };
      }
      case 'cash_snapshot_yesterday': {
        if (!hasPerm(user, 'cash.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const daysAgo = detected.dateOffset ?? -1;
        const atDate = addDaysISO(today, daysAgo);
        const snap = await getCashSnapshot(db, pid, atDate);
        const label = daysAgo === -1 ? 'أمس' : `يوم ${atDate}`;
        const lines = snap.containers
          .filter((c) => c.balance !== 0)
          .map((c) => `${c.name_ar}: ${fmtMoney(c.balance, c.currency)}`);
        const warn = snap.unconvertedCurrencies.length > 0
          ? ` تنبيه: حاويات بعملة ${snap.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.`
          : '';
        const body = lines.length > 0 ? lines.join('، ') : 'لا توجد أرصدة مسجلة';
        return {
          intent,
          answer: `الخزنة ${label} (${atDate}) كان فيها إجمالي ${fmtMoney(snap.grandTotalBase, snap.baseCurrency)} — ${body}.${warn}`,
          sources: [`لقطة الخزنة • ${atDate}`],
          refused: false
        };
      }
      case 'booking_balance': {
        if (!hasPerm(user, 'frontdesk.operate', 'reservations.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const base = await getBaseCurrency(db, pid);
        if (detected.bookingNumber) {
          const booking = await findBookingByNumber(db, pid, detected.bookingNumber);
          if (!booking) {
            return { intent, answer: `لم أجد حجزًا برقم ${detected.bookingNumber}.`, sources: [], refused: false };
          }
          const { text, source } = await bookingBalanceText(db, booking, base);
          return { intent, answer: text, sources: [source], refused: false };
        }
        if (detected.roomNumber) {
          const booking = await findBookingByRoom(db, pid, detected.roomNumber);
          if (!booking) {
            return { intent, answer: `لم أجد إقامة نشطة في الغرفة ${detected.roomNumber}.`, sources: [], refused: false };
          }
          const { text, source } = await bookingBalanceText(db, booking, base);
          return { intent, answer: text, sources: [source], refused: false };
        }
        const query = (detected.guestQuery || '').trim();
        if (!query) {
          return { intent, answer: `حدد رقم الحجز (مثال BK-2026-0001) أو رقم الغرفة أو اسم الضيف. ${exampleQuestions(user)}`, sources: [], refused: false };
        }
        const matches = await findBookingsByGuestName(db, pid, query);
        const withBooking = matches.filter((m) => m.booking);
        if (withBooking.length === 0) {
          return { intent, answer: `لم أجد ضيفًا أو حجزًا باسم «${query}».`, sources: [], refused: false };
        }
        if (withBooking.length === 1 && matches.length === 1) {
          const { text, source } = await bookingBalanceText(db, withBooking[0].booking!, base);
          return { intent, answer: text, sources: [source], refused: false };
        }
        const list = withBooking.slice(0, 5).map((m) => `${String(m.guest.full_name_ar || m.guest.full_name)} — ${m.booking!.booking_number}`).join('، ');
        return { intent, answer: `وجدت أكثر من ضيف بهذا الاسم: ${list} — حدد الحجز برقمه.`, sources: [], refused: false };
      }
      case 'buffet_sales': {
        if (!hasPerm(user, 'fb.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const fb = await getBuffetToday(db, pid);
        const base = await getBaseCurrency(db, pid);
        const profitPart = canSeeBuffetProfit(user)
          ? ` والتكلفة ${fmtMoney(fb.cost, base)} والربح ${fmtMoney(fb.profit, base)}`
          : '';
        const dueNote = fb.dueFxUnconverted.length > 0
          ? ` تنبيه: فيه مستحق بوفيه بعملة ${fb.dueFxUnconverted.join('، ')} لم تُحسب لعدم وجود سعر صرف.`
          : '';
        return {
          intent,
          answer: `مبيعات البوفيه النهاردة ${fmtMoney(fb.sales, base)} على ${fb.ordersCount} طلبات${profitPart}. المستحق من البوفيه ${fmtMoney(fb.dueTotal, base)} (ضيوف ${fmtMoney(fb.dueGuests, base)}، موظفين ${fmtMoney(fb.dueStaff, base)}، آجلين ${fmtMoney(fb.dueCredit, base)}) — بوفيه فقط، لا يختلط بفوليو الغرف.${dueNote}`,
          sources: [`مدير البوفيه • ${today}`],
          refused: false
        };
      }
      case 'low_stock': {
        if (!hasPerm(user, 'fb.view', 'inventory.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const items = await getLowStock(db, pid);
        const base = await getBaseCurrency(db, pid);
        if (items.length === 0) {
          return { intent, answer: 'لا توجد نواقص في مخزن البوفيه حاليًا — كل الأصناف فوق حد إعادة الطلب.', sources: [`مدير البوفيه • ${today}`], refused: false };
        }
        const top = items.slice(0, 5).map((i) => `${i.name_ar} (${i.warehouse_name_ar}): المتبقي ${i.quantity} ${i.uom} — نشتري ${i.to_buy} ${i.uom}${i.packs_to_buy > 0 ? ` (${i.packs_to_buy} عبوة)` : ''} بتكلفة تقديرية ${fmtMoney(i.est_cost, base)}`).join('، ');
        const more = items.length > 5 ? ` — والإجمالي ${items.length} صنف ناقص` : '';
        return { intent, answer: `النواقص في مخزن البوفيه: ${top}${more}.`, sources: [`مدير البوفيه • ${today}`], refused: false };
      }
      case 'late_today': {
        if (!hasPerm(user, 'hr.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const res = await getLateToday(db, pid);
        const parts: string[] = [];
        if (res.late.length === 0) parts.push('لا يوجد متأخرون اليوم');
        else {
          parts.push(`المتأخرون اليوم (${res.late.length}): ` + res.late.slice(0, 10).map((l) => `${l.full_name} (${l.department} — وردية ${SHIFT_LABELS_AR[l.shift_name] || 'أخرى'}${l.minutes_late !== null ? ` — متأخر ${l.minutes_late} دقيقة` : ''}${l.check_in_at ? ` — حضر ${cairoTimeString(String(l.check_in_at))}` : ''})`).join('، '));
        }
        if (res.absent.length > 0) {
          parts.push(`الغائبون اليوم (${res.absent.length}): ` + res.absent.slice(0, 10).map((a) => `${a.full_name} (${a.department})`).join('، '));
        } else {
          parts.push('لا يوجد غائبون اليوم.');
        }
        return { intent, answer: parts.join(' — '), sources: [`سجل الحضور • ${today}`], refused: false };
      }
      case 'expenses_month': {
        if (!hasPerm(user, 'expenses.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        // QA28 roles: same own-only scoping as GET /expenses/summary —
        // expenses.view alone answers only the caller's own expenses.
        const canAllExp = hasPerm(user, 'expenses.manage', 'accounting.view', 'approvals.decide')
          || ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(user.roleCode);
        const ownExpSql = canAllExp ? '' : ' AND recorded_by = ?';
        const ownExpParams = canAllExp ? [] : [user.id];
        const month = today.slice(0, 7);
        const monthStart = `${month}-01`;
        const monthEndExcl = nextMonthStart(month);
        const bySection = await db
          .prepare(
            `SELECT section, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
             FROM expenses WHERE property_id = ? AND status = 'APPROVED' AND expense_date >= ? AND expense_date < ?${ownExpSql}
             GROUP BY section ORDER BY section ASC`
          )
          .all(pid, monthStart, monthEndExcl, ...ownExpParams) as Array<{ section: string; total: number; count: number }>;
        const byCategory = await db
          .prepare(
            `SELECT e.category_id AS categoryId, ec.name_ar AS name_ar, COALESCE(SUM(e.amount), 0) AS total, COUNT(*) AS count
             FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id
             WHERE e.property_id = ? AND e.status = 'APPROVED' AND e.expense_date >= ? AND e.expense_date < ?${ownExpSql.replace('recorded_by', 'e.recorded_by')}
             GROUP BY e.category_id, ec.name_ar ORDER BY total DESC LIMIT 5`
          )
          .all(pid, monthStart, monthEndExcl, ...ownExpParams) as Array<{ categoryId: number; name_ar: string; total: number; count: number }>;
        const monthTotal = roundMoney(bySection.reduce((s, r) => s + Number(r.total || 0), 0));
        const base = await getBaseCurrency(db, pid);
        const sectionNames: Record<string, string> = { BUFFET: 'بوفيه', OPERATIONS: 'تشغيل', FIXED: 'ثابت' };
        const secPart = bySection.length > 0
          ? bySection.map((r) => `${sectionNames[r.section] || r.section} ${fmtMoney(r.total, base)} (${r.count})`).join('، ')
          : 'لا توجد مصروفات معتمدة';
        const catPart = byCategory.length > 0
          ? ' — أكبر الفئات: ' + byCategory.map((c) => `${c.name_ar} ${fmtMoney(c.total, base)}`).join('، ')
          : '';
        return {
          intent,
          answer: `مصروفات شهر ${month} المعتمدة فقط${canAllExp ? '' : ' (مصروفاتك أنت فقط)'} ${fmtMoney(monthTotal, base)} — ${secPart}${catPart}. المعلق لا يُحسب مصروفًا.`,
          sources: [`ملخص المصروفات • ${month}`],
          refused: false
        };
      }
      case 'profit_month': {
        if (!hasPerm(user, 'accounting.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const month = today.slice(0, 7);
        const pnl = await getMonthlyPnL(db, pid, 1);
        const row = pnl.months.find((m) => m.month === month) || { month, revenue: 0, expense: 0, netIncome: 0 };
        const base = await getBaseCurrency(db, pid);
        return {
          intent,
          answer: `كسبنا في شهر ${month}: الإيراد ${fmtMoney(row.revenue, base)} ناقص المصروف ${fmtMoney(row.expense, base)} = صافي ربح ${fmtMoney(row.netIncome, base)} (قيود معتمدة POSTED فقط — المعلق لا يدخل لا إيرادًا ولا مصروفًا).`,
          sources: [`تقرير الربح/الخسارة الشهري • ${month}`],
          refused: false
        };
      }
      case 'money_pnl_detail': {
        if (!canSeeDeeperMoney(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const month = detected.moneyPeriod === 'last_month' ? prevMonth(today.slice(0, 7)) : today.slice(0, 7);
        const res = await getPnlDetailAnswer(db, pid, user, { month });
        return { intent, answer: res.answer, sources: res.sources, rich: res.rich, refused: false };
      }
      case 'money_cash_flow': {
        if (!canSeeDeeperMoney(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        if (detected.moneyPeriod === 'today') {
          const res = await getCashFlowAnswer(db, pid, user, {
            start: today,
            end: today,
            periodLabel: `اليوم (${formatDateAr(today)})`
          });
          return { intent, answer: res.answer, sources: res.sources, rich: res.rich, refused: false };
        }
        const month = detected.moneyPeriod === 'last_month' ? prevMonth(today.slice(0, 7)) : today.slice(0, 7);
        const range = monthRange(month);
        const res = await getCashFlowAnswer(db, pid, user, {
          start: range.start,
          end: range.end,
          periodLabel: `في شهر ${monthLabelAr(month)}`
        });
        return { intent, answer: res.answer, sources: res.sources, rich: res.rich, refused: false };
      }
      case 'money_top_expense': {
        if (!canSeeDeeperMoney(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const month = detected.moneyPeriod === 'last_month' ? prevMonth(today.slice(0, 7)) : today.slice(0, 7);
        const res = await getTopExpenseAnswer(db, pid, user, { month });
        return { intent, answer: res.answer, sources: res.sources, rich: res.rich, refused: false };
      }
      case 'money_payables': {
        if (!canSeeDeeperMoney(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const res = await getPayablesAnswer(db, pid, user);
        return { intent, answer: res.answer, sources: res.sources, rich: res.rich, refused: false };
      }
      case 'money_profit_distribution': {
        if (!canSeeDeeperMoney(user)) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const res = await getProfitDistributionAnswer(db, pid, user);
        return { intent, answer: res.answer, sources: res.sources, rich: res.rich, refused: false };
      }
      case 'channel_receivable': {
        if (!hasPerm(user, 'accounting.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const ch = await getChannelReceivable(db, pid);
        const base = ch.baseCurrency;
        if (ch.perChannel.length === 0) {
          return { intent, answer: 'لا توجد قنوات حجز نشطة مسجلة.', sources: [`مستحقات القنوات • ${today}`], refused: false };
        }
        const parts = ch.perChannel.map((c) => {
          const glPart = c.glBalance !== 0 ? ` — رصيد الدفتر ${fmtMoney(c.glBalance, base)}` : '';
          return `${c.name_ar}: المتوقع ${fmtMoney(c.expected, base)}، وصل فعلًا ${fmtMoney(c.received, base)}، والمتبقي من القناة ${fmtMoney(c.remaining, base)}${c.commission > 0 ? ` — والعمولة مصروف منفصل ${fmtMoney(c.commission, base)} (لا تُخصم خفيةً من المستحق)` : ''}${glPart}`;
        }).join(' — ');
        return {
          intent,
          answer: `مستحق القنوات: ${parts}. المتبقي الإجمالي من القنوات ${fmtMoney(ch.totalRemaining, base)} — هذا مستحق من القناة، لا من الضيف، ولا يُقال عنه «محصَّل» حتى يصل فعلًا.`,
          sources: [`مستحقات القنوات • ${today}`, 'حسابات 1205/1206'],
          refused: false
        };
      }
      case 'trial_balance': {
        if (!hasPerm(user, 'accounting.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const tb = await getTrialBalance(db, pid);
        const base = await getBaseCurrency(db, pid);
        const diff = roundMoney(tb.totals.total_debit - tb.totals.total_credit);
        if (tb.totals.is_balanced) {
          return {
            intent,
            answer: `ميزان المراجعة متوازن ✓ — المدين ${fmtMoney(tb.totals.total_debit, base)} = الدائن ${fmtMoney(tb.totals.total_credit, base)}.`,
            sources: [`ميزان المراجعة • ${today}`],
            refused: false
          };
        }
        return {
          intent,
          answer: `ميزان المراجعة فيه فرق ⚠ قدره ${fmtMoney(Math.abs(diff), base)} — المدين ${fmtMoney(tb.totals.total_debit, base)} والدائن ${fmtMoney(tb.totals.total_credit, base)}. راجع تبويب الميزان في صفحة الحسابات.`,
          sources: [`ميزان المراجعة • ${today}`],
          refused: false
        };
      }
      case 'journal_trace': {
        if (!hasPerm(user, 'accounting.view')) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        const hits = await traceJournals(db, pid, detected.journalNumber, detected.amount);
        if (hits.length === 0) {
          const what = detected.journalNumber ? `بالرقم ${detected.journalNumber}` : detected.amount !== undefined ? `بالمبلغ ${detected.amount}` : '';
          return { intent, answer: `لا يوجد قيد ${what} في الدفتر.`, sources: [`دفتر الأستاذ • ${today}`], refused: false };
        }
        const base = await getBaseCurrency(db, pid);
        const parts = hits.map((h) => {
          const lines = h.lines.map((l) => `${l.account_name_ar} (${l.account_code}): ${l.debit > 0 ? `مدين ${fmtMoney(l.debit, base)}` : `دائن ${fmtMoney(l.credit, base)}`}`).join('، ');
          const src = h.source_id ? ` — المصدر: ${h.source_module} ${h.source_id}` : '';
          return `القيد ${h.entry_number} بتاريخ ${h.entry_date} (${h.status}) — ${lines}${src}`;
        }).join(' — ');
        const multi = hits.length > 1 ? `وجدت ${hits.length} قيود مطابقة — أعرضها كلها:` : '';
        return {
          intent,
          answer: `${multi} ${parts}.`,
          sources: hits.map((h) => `ميزان المراجعة • قيد ${h.entry_number}`),
          refused: false
        };
      }
      case 'morning_summary': {
        const parts: string[] = [];
        const sources = [`لوحة الاستقبال • ${today}`];
        const canBoard = hasPerm(user, 'frontdesk.operate', 'reservations.view');
        if (canBoard) {
          const board = await getBoardData(db, pid);
          parts.push(`وصول اليوم ${board.arrivals.length} (تم ${board.arrivalsDone})، ومغادرة ${board.departures.length} (تم ${board.departuresDone})، والمقيمون ${board.inHouseCount}، والإشغال ${fmtPct(board.occupancyPct)}.`);
          if (hasPerm(user, 'payments.view')) {
            parts.push(`المحصَّل اليوم ${fmtMoney(board.collectedToday, board.baseCurrency)} (معتمد فقط)، والمعلق ${fmtMoney(board.pendingAmount, board.baseCurrency)} على ${board.pendingCount} دفعة، والمستحقات ${fmtMoney(board.receivablesBase, board.baseCurrency)}.`);
          }
          if (board.checkedOutWithBalance.length > 0) {
            const realDue = board.checkedOutWithBalance.filter((c) => c.guest_due > 0.01);
            if (realDue.length > 0) {
              parts.push(`غادروا وعليهم مبلغ: ${board.checkedOutWithBalance.length} ضيوف، أكبرهم ${fmtMoney(Math.max(...realDue.map((c) => c.guest_due)), realDue[0].currency)}.`);
            } else {
              parts.push(`غادروا وعليهم مبلغ: ${board.checkedOutWithBalance.length} ضيوف، كلها مبالغ معلّقة بانتظار التأكيد.`);
            }
          }
          if (hasPerm(user, 'approvals.view')) {
            parts.push(`موافقات معلقة: ${board.pendingApprovalsCount}.`);
          } else {
            const mine = await getMyPending(db, user);
            parts.push(mine.length > 0 ? `معلقاتك: ${mine.length} طلبات.` : 'لا توجد معلقات باسمك.');
          }
        }
        if (hasPerm(user, 'fb.view')) {
          const fb = await getBuffetToday(db, pid);
          const base = await getBaseCurrency(db, pid);
          parts.push(`مبيعات البوفيه اليوم ${fmtMoney(fb.sales, base)} على ${fb.ordersCount} طلبات${canSeeBuffetProfit(user) ? `، والربح ${fmtMoney(fb.profit, base)}` : ''}، والمستحق من البوفيه ${fmtMoney(fb.dueTotal, base)}.`);
          const low = await getLowStock(db, pid);
          if (low.length > 0) parts.push(`نواقص حرجة في البوفيه: ${low.slice(0, 3).map((i) => i.name_ar).join('، ')}.`);
          sources.push(`مدير البوفيه • ${today}`);
        }
        if (hasPerm(user, 'accounting.view')) {
          const month = today.slice(0, 7);
          const pnl = await getMonthlyPnL(db, pid, 1);
          const row = pnl.months.find((m) => m.month === month);
          if (row) {
            parts.push(`صافي ربح شهر ${month} حتى الآن ${fmtMoney(row.netIncome, await getBaseCurrency(db, pid))}.`);
            sources.push(`تقرير الربح/الخسارة الشهري • ${month}`);
          }
        }
        if (hasPerm(user, 'approvals.view')) {
          const flags = await getAnomalyFlags(db, pid);
          if (flags.length > 0) {
            parts.push(`تنبيهات تستحق المراجعة (${flags.length}): ` + flags.slice(0, 3).map((f) => f.evidence.text).join(' — '));
            sources.push(`تنبيهات الشذوذ • ${today}`);
          }
        }
        if (parts.length === 0) {
          return refusalAnswer(intent, PERMISSION_REFUSAL);
        }
        return { intent, answer: `ملخص الصباح (${today}): ` + parts.join(' '), sources, refused: false };
      }
      default: {
        const name = firstNameOf(user);
        return {
          intent: 'unknown',
          answer: `${name ? `يا ${name}، ` : ''}مش فاهم قصدك بالظبط — واللي مش عارفه مش هألف فيه. جرب تصيغ السؤال من الأول، أو اسألني عن حاجة من دول: ${exampleQuestions(user)}`,
          sources: [],
          refused: false,
          context: ctx ?? null
        };
      }
    }
  } catch {
    return cannotVerifyAnswer(intent);
  }
}
