import { apiFetch } from './api';

export interface SystemHelpRich {
  kind: 'system_help';
  route: string;
  title: string;
  what: string;
  tabs: string[];
  isCurrentPage: boolean;
  canOpen: boolean;
}

/** Open-chat context (v2) — the client keeps it and sends it back each turn. */
export interface AssistantContext {
  checkIn?: string;
  checkOut?: string;
  nights?: number;
  guests?: number;
  roomNumber?: string;
  lastIntent?: string;
}

/** Frozen contract — see ~/workspace/ai-assistant/plan.md. Read-only, Phase 1. */
export interface AskAssistantResponse {
  ok: boolean;
  intent: string;
  answer: string;
  sources: string[];
  refused: boolean;
  at: string;
  /** Structured availability payload (distribution, alternatives, draft). */
  rich?: AvailabilityRich | BriefingRich | CollectionsRich | AlertsRich | GuestCrmRich | HousekeepingRich | SystemHelpRich | ShiftsRich | ChannelsRich | BuffetRich | WhatsAppRich | PriceRich | MoneyRich | FolioRich | ForecastRich | SearchRich | OpsRich | ReviewReplyRich | FxRich | ApprRich | AuditRich | CorpRich | ShareRich | DocRich | PrepRich | BirthdayRich | ComplaintRich | PoliceRich | LaundryRich | TourRich | WorkOrderRich | HrRich | ShiftReconRich | PurchasingRich | DishCostingRich | MonthComparisonRich | CashFlowForecastRich | WeeklyDigestRich | RoomPhotosRich | null;
  /** Open-chat context the server returned (send it back next turn). */
  context?: AssistantContext | null;
}

export interface BriefingStayItem {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  roomTypeNameAr: string;
  balanceDue: number;
  guestDue: number;
  pendingCoveredDue: number;
  currency: string;
  vipLevel: string;
}

export interface BriefingCollectionRow {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  currency: string;
  schedule: string;
  dueToday: number;
  overdue: number;
  totalDue: number;
  pendingAmount: number;
  daysLate: number;
}

export interface BriefingApprovalItem {
  requestNumber: string;
  typeLabel: string;
  amount: number;
  currency: string;
  requesterName: string;
  bookingNumber: string | null;
  requestedAt: string;
  ageDays: number;
}

/** One cohesive morning report (sections, counts, detail lists). */
export interface BriefingRich {
  kind: 'briefing';
  date: string;
  dateLabel: string;
  dateKind: 'today' | 'tomorrow' | 'yesterday' | 'date';
  baseCurrency: string;
  arrivals: { count: number; done: number; items: BriefingStayItem[] } | null;
  departures: { count: number; done: number; items: BriefingStayItem[] } | null;
  occupancy: {
    totalRooms: number;
    occupiedRooms: number;
    freeRooms: number;
    maintenanceRooms: number;
    occupancyPct: number;
    freeByType: Array<{ typeName: string; count: number; nightlyFrom: number }>;
  } | null;
  collections: {
    expectedToday: number;
    collectedToday: number;
    remaining: number;
    overdueTotal: number;
    overdueCount: number;
    dueTodayCount: number;
    followUpCount: number;
    pendingAwaitingConfirmation: number;
    unconvertedCurrencies: string[];
    rows: BriefingCollectionRow[];
    rowsTotal: number;
  } | null;
  approvals: { count: number; ownOnly: boolean; items: BriefingApprovalItem[] };
  housekeeping: {
    dirtyCount: number;
    dirtyRooms: string[];
    cleaningCount: number;
    inspectedCount: number;
    readyCount: number;
  } | null;
}

/** One collections / debts answer: call-today list, pending, pay-later follow-ups. */
export interface CollectionsRowItem {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  currency: string;
  schedule: string;
  dueToday: number;
  overdue: number;
  totalDue: number;
  pendingAmount: number;
  daysLate: number;
  balanceDue: number;
  earliestUnpaidDate: string;
  /** False when already reminded within the booking's rhythm (shown with a «سبق تذكيرها» marker, not hidden). */
  remindable: boolean;
}

export interface CollectionsFollowUpItem {
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  currency: string;
  schedule: string;
  balanceDue: number;
  pendingAmount: number;
  payLaterNote: string;
  checkInDate: string;
  checkOutDate: string;
}

export interface CollectionsRich {
  kind: 'collections';
  date: string;
  dateLabel: string;
  baseCurrency: string;
  ownOnly: boolean;
  expectedToday: number;
  collectedToday: number;
  remaining: number;
  overdueTotal: number;
  overdueCount: number;
  dueTodayCount: number;
  followUpCount: number;
  pendingAwaitingConfirmation: number;
  pendingCount: number;
  unconvertedCurrencies: string[];
  rows: CollectionsRowItem[];
  rowsTotal: number;
  pendingRows: CollectionsRowItem[];
  followUps: CollectionsFollowUpItem[];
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
  /** Individual free rooms (number, type, floor, capacity, nightly rate) — the rooms list, first in every answer. */
  freeRooms: Array<{ roomId: number; roomNumber: string; typeName: string; floorName: string; capacity: number; nightlyRate: number; photos: string[] }>;
  /** The single room a one-room check named — with its stored photos — so the panel can show it even when it is NOT free. */
  checkedRoom?: {
    roomId: number;
    roomNumber: string;
    typeName: string;
    floorName: string;
    capacity: number;
    nightlyRate: number;
    status: string;
    photos: string[];
  };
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

/** One room's photos (wave-3 item 22): the gallery + the room facts. */
export interface RoomPhotosRich {
  kind: 'room_photos';
  roomId: number;
  roomNumber: string;
  typeName: string;
  floorName: string;
  capacity: number;
  nightlyRate: number;
  /** Arabic status label (متاحة / مشغولة / …). */
  status: string;
  currency: string;
  /** /api/rooms/{roomId}/image/{index} URLs — the panel fetches each with the Bearer token. */
  photos: Array<{ url: string }>;
  hasPhotos: boolean;
}

export interface AnomalyFlag {
  rule: string;
  severity: string;
  evidence: { text: string; ref: string };
}

/** One anomaly / attention alert: severity, reason, record, page link. */
export type AlertSeverity = 'high' | 'medium' | 'low';

export type AlertRule =
  | 'odd_price'
  | 'duplicate_payment'
  | 'dirty_room'
  | 'pending_aging'
  | 'no_payment_arrival'
  | 'unusual_expense';

export interface AlertItem {
  rule: AlertRule;
  severity: AlertSeverity;
  title: string;
  text: string;
  amount?: number;
  currency?: string;
  ref: string;
  /** Page to open for this alert (a RouteKey). */
  linkRoute: string;
  linkLabel: string;
  ageDays?: number;
  deviationPct?: number;
  roomNumber?: string;
  bookingNumber?: string;
}

/** One alerts answer: most severe first, calm when empty. */
export interface AlertsRich {
  kind: 'alerts';
  date: string;
  dateLabel: string;
  baseCurrency: string;
  ownOnly: boolean;
  total: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  items: AlertItem[];
  sections: string[];
}

/** One guest-CRM answer: visits, money, VIP/blacklist, preferences, complaints. */
export interface GuestCrmStayItem {
  bookingNumber: string;
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  status: string;
}

export interface GuestCrmRich {
  kind: 'guest_crm';
  guestId: number;
  guestCode: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  vipLevel: string;
  vipLabel: string;
  vipReason: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  visits: number;
  lastVisit: string | null;
  lastVisitLabel: string;
  totalPaidBase: number;
  baseCurrency: string;
  openBalanceBase: number;
  pendingAmountBase: number;
  creditBalanceBase: number;
  unconvertedCurrencies: string[];
  preferences: string[];
  openComplaints: Array<{ title: string }>;
  openComplaintsCount: number;
  currentStay: { roomNumber: string; checkOut: string } | null;
  stays: GuestCrmStayItem[];
  ownOnly: boolean;
}

export interface AnomalyFlagsResponse {
  flags: AnomalyFlag[];
}

/** One housekeeping answer: per-worker distribution, room status, absence + coverage, late rooms, points ranking. */
export interface HousekeepingTaskItem {
  taskId: number;
  roomNumber: string;
  taskType: string;
  taskTypeAr: string;
  status: string;
  statusAr: string;
  priority: string;
  priorityAr: string;
  assignedTo: number | null;
  assignedName: string | null;
  dueAt: string | null;
}

export interface HousekeepingWorkerGroup {
  userId: number | null;
  name: string;
  tasks: HousekeepingTaskItem[];
  openCount: number;
  doneCount: number;
}

export interface HousekeepingCoveredRoom {
  roomNumber: string;
  coveredBy: string;
}

export interface HousekeepingSuggestedRoom {
  roomNumber: string;
  suggestedBy: string;
  reason: string;
}

export interface HousekeepingAbsentRow {
  employeeId: number;
  userId: number | null;
  name: string;
  state: 'ABSENT';
  openTaskRooms: string[];
  covered: HousekeepingCoveredRoom[];
  suggested: HousekeepingSuggestedRoom[];
  uncovered: string[];
}

export interface HousekeepingLateRoom {
  roomNumber: string;
  ageDays: number;
  assignedName: string | null;
  taskStatus: string | null;
  taskStatusAr: string | null;
}

export interface HousekeepingLeaderRow {
  rank: number;
  userId: number | null;
  name: string;
  points: number;
  roomsCompleted: number;
}

export interface HousekeepingRich {
  kind: 'housekeeping';
  date: string;
  dateLabel: string;
  section: 'assignment' | 'room_status' | 'absence' | 'late_rooms' | 'points';
  ownOnly: boolean;
  summary: { totalTasks: number; openTasks: number; doneTasks: number; dirtyCount: number; readyCount: number };
  workers?: HousekeepingWorkerGroup[];
  unassigned?: HousekeepingTaskItem[];
  roomStatus?: { roomNumber: string; hkStatus: string; hkStatusAr: string; task: HousekeepingTaskItem | null };
  absent?: HousekeepingAbsentRow[];
  onLeaveNames?: string[];
  presentCount?: number;
  lateRooms?: HousekeepingLateRoom[];
  leaderboard?: HousekeepingLeaderRow[];
  myRank?: number | null;
}

/** One shifts & staff answer: current/next shift, shortage, handover, absence + cover. */
export interface ShiftStaffItem {
  employeeId: number;
  name: string;
  department: string;
  jobTitle: string;
  shiftKey: string;
  shiftAr: string;
  state: 'PRESENT' | 'LATE' | 'ABSENT' | 'LEAVE';
  stateAr: string;
  checkInAt: string | null;
  minutesLate: number | null;
}

export interface ShiftGroupItem {
  key: string;
  labelAr: string;
  expected: number;
  present: number;
  late: number;
  absent: number;
  onLeave: number;
  missing: number;
  staff: ShiftStaffItem[];
}

export interface ShiftChainItem {
  shiftNumber: string;
  shiftKey: string;
  shiftAr: string;
  status: string;
  statusAr: string;
  openedBy: string;
  openedAt: string;
  closedBy: string | null;
  closedAt: string | null;
  receivedBy: string | null;
  receivedAt: string | null;
  variance: number | null;
}

export interface CustodyHandoverItem {
  fromName: string;
  toName: string;
  containerName: string;
  amount: number;
  currency: string;
  status: string;
  statusAr: string;
  acceptedBy: string | null;
  createdAt: string;
}

export interface ShiftAbsentItem {
  employeeId: number;
  name: string;
  department: string;
  jobTitle: string;
  shiftAr: string;
  suggestedCover: string[];
}

export interface ShiftsRich {
  kind: 'shifts';
  date: string;
  dateLabel: string;
  section: 'now' | 'next' | 'shortage' | 'handover' | 'absence';
  ownOnly: boolean;
  scopeShiftAr: string | null;
  summary: {
    currentShiftAr: string | null;
    currentOpen: boolean;
    expected: number;
    present: number;
    late: number;
    absent: number;
    onLeave: number;
    missing: number;
    nextShiftAr: string;
    nextComing: number;
    nextExpected: number;
    hasShortage: boolean;
  };
  currentShift?: ShiftChainItem | null;
  staff?: ShiftStaffItem[];
  groups?: ShiftGroupItem[];
  handovers?: CustodyHandoverItem[];
  lastShift?: ShiftChainItem | null;
  absent?: ShiftAbsentItem[];
  onLeaveNames?: string[];
  presentCount?: number;
  totalStaff?: number;
}

export interface ChannelStayItem {
  stayId: number;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  checkIn: string;
  checkOut: string;
  gross: number;
  commissionRate: number;
  commission: number;
  net: number;
  received: number;
  remaining: number;
  status: 'EXPECTED' | 'PARTIAL' | 'RECEIVED' | 'VARIANCE';
  statusAr: string;
  currency: string;
  hasSettlement: boolean;
}

export interface ChannelCommissionRow {
  code: string;
  nameAr: string;
  rate: number;
  settlementMode: string;
  monthGross: number;
  monthCommission: number;
  monthNet: number;
  monthReceived: number;
  monthRemaining: number;
  allTimeCommission: number;
}

export interface StoredSettlementInfo {
  id: number;
  status: string;
  statusAr: string;
  netExpected: number;
  receivedTotal: number;
  variance: number;
  storedStale: boolean;
}

export interface BookingChannelInfo {
  bookingNumber: string;
  channelNameAr: string;
  currency: string;
  collected: boolean;
  outstanding: number;
  gross: number;
  commission: number;
  net: number;
  received: number;
  payouts: Array<{ reference: string; receivedDate: string; amount: number; currency: string }>;
}

export interface ChannelsRich {
  kind: 'channels';
  section: 'monthly' | 'commission' | 'airbnb' | 'collection';
  periodMonth: string;
  periodLabel: string;
  channelCode: string | null;
  channelNameAr: string | null;
  baseCurrency: string;
  ownOnly: boolean;
  summary: {
    gross: number;
    commission: number;
    net: number;
    received: number;
    remaining: number;
    staysCount: number;
    settledCount: number;
    openCount: number;
    commissionRate: number | null;
  };
  stays: ChannelStayItem[];
  staysTotal: number;
  settlement: StoredSettlementInfo | null;
  channels: ChannelCommissionRow[];
  booking: BookingChannelInfo | null;
  unconvertedCurrencies: string[];
}

export interface BuffetRich {
  kind: 'buffet';
  section: 'low_stock' | 'sales' | 'top_sellers' | 'open_invoices' | 'recipe' | 'staff_accounts';
  date: string;
  baseCurrency: string;
  canSeeProfit: boolean;
  todayOnly: boolean;
  summary: {
    sales: number;
    cost: number;
    profit: number;
    discounts: number;
    ordersCount: number;
    dueGuests: number;
    dueStaff: number;
    dueCredit: number;
    dueTotal: number;
    lowCount: number;
    openInvoicesCount: number;
    openInvoicesTotal: number;
  };
  lowStock: Array<{
    itemId: number;
    nameAr: string;
    warehouseNameAr: string;
    quantity: number;
    totalQty: number;
    uom: string;
    reorderLevel: number;
    toBuy: number;
    packsToBuy: number;
    packUnit: string;
    estCost: number;
    forecastQty: number;
  }>;
  zeroServing: Array<{ id: number; code: string; nameAr: string; itemType: string; salePrice: number }>;
  forecast: { date: string; covers: number; rooms: number; boxName: string } | null;
  topSellers: Array<{
    id: number;
    code: string;
    nameAr: string;
    salePrice: number;
    qtySold: number;
    revenue: number;
    cost: number;
    profit: number;
    margin: number;
  }>;
  invoices: Array<{
    orderId: number;
    orderNumber: string;
    bookingNumber: string;
    roomNumber: string;
    guestName: string;
    total: number;
    paid: number;
    remaining: number;
    createdAt: string;
  }>;
  recipe: {
    id: number;
    code: string;
    nameAr: string;
    categoryNameAr: string;
    itemType: string;
    salePrice: number;
    cost: number;
    profit: number;
    margin: number;
    recipeCost: number | null;
    stockAvailable: number | null;
    ingredients: Array<{ nameAr: string; quantity: number; uom: string; avgCost: number }>;
  } | null;
  recipeTop: Array<{
    id: number;
    code: string;
    nameAr: string;
    categoryNameAr: string;
    itemType: string;
    salePrice: number;
    cost: number;
    profit: number;
    margin: number;
    recipeCost: number | null;
    stockAvailable: number | null;
    ingredients: Array<{ nameAr: string; quantity: number; uom: string; avgCost: number }>;
  }>;
  staffAccounts: Array<{
    employeeId: number;
    employeeName: string;
    total: number;
    paid: number;
    remaining: number;
    ordersCount: number;
  }>;
  creditAccounts: Array<{ customerId: number; customerName: string; total: number; paid: number; remaining: number }>;
  unconvertedCurrencies: string[];
}

/** WhatsApp draft (wave-1 item 9) — a ready-to-copy draft, never a sent message. */
export interface WhatsAppRich {
  kind: 'whatsapp';
  template: 'welcome' | 'payment' | 'pre_arrival' | 'thankyou' | 'birthday';
  language: 'ar' | 'en';
  guestId: number;
  guestCode: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  waLink: string | null;
  roomNumber: string;
  bookingNumber: string;
  checkIn: string;
  checkOut: string;
  checkInLabel: string;
  checkOutLabel: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  vipLabel: string;
  isForeign: boolean;
  draft: string;
  amountDue: number;
  pendingAmount: number;
  currency: string;
  baseCurrency: string;
  hasDue: boolean;
  missingDocs: boolean;
  docsPendingReview: boolean;
  birthdayToday: boolean;
  birthdayDate: string;
  ownOnly: boolean;
}

/** One forecasting answer (wave-2 item 3): occupancy forecast, empty nights, peak demand, offer suggestion — estimate + suggestion only, never applied. */
export interface ForecastRich {
  kind: 'forecast';
  section: 'occupancy' | 'empty_nights' | 'peak' | 'offer';
  startDate: string;
  endDate: string;
  baseCurrency: string;
  totalRooms: number;
  nights: Array<{
    date: string;
    dateLabel: string;
    weekdayAr: string;
    totalRooms: number;
    bookedRooms: number;
    bookedPct: number;
    histAvgPct: number | null;
    histSamples: number;
    forecastPct: number;
    freeRooms: number;
    level: 'empty' | 'normal' | 'peak';
  }>;
  avgForecastPct: number | null;
  histAvailable: boolean;
  offer: {
    date: string;
    dateLabel: string;
    weekdayAr: string;
    typeCode: string;
    typeNameAr: string;
    baseRate: number;
    discountPct: number;
    offerRate: number;
    freeRooms: number;
    forecastPct: number;
    extraRoomRevenue: number;
  } | null;
  notes: string[];
}

/** One natural-language search answer (wave-2 item 4): guests, bookings,
 * a room's bookings, guest notes, or employees — read-only, with
 * navigation to the record. No salary figure is ever carried here. */
export interface SearchRich {
  kind: 'search';
  section: 'guest' | 'booking' | 'room' | 'notes' | 'employee';
  query: string;
  ownOnly: boolean;
  items: Array<{
    kind: 'guest' | 'booking' | 'note' | 'employee';
    title: string;
    subtitle: string;
    badge?: string;
    route: 'guests' | 'reservations' | 'rooms' | 'hr_employees' | 'accounting';
    blacklisted?: boolean;
  }>;
  total: number;
  truncated: number;
}

/** One smart-operations answer (wave-2 item 5): night-audit readiness,
 * repeated maintenance, housekeeping leaderboard, lost & found —
 * read-only, from the same live sources as the pages they report on.
 * This mirrors the server-side OpsRich in
 * nightAuditOpsAssistantService.ts exactly (same field names).
 * No salary figure is ever carried here. */
export interface OpsRich {
  kind: 'ops';
  section: 'night_audit' | 'maintenance' | 'leaderboard' | 'lost_found';
  date: string;
  dateLabel: string;
  /** Night-audit verdict — true when every blocker is clear. */
  ready?: boolean;
  /** Night-audit checklist rows: label + the live detail behind it. */
  checks?: Array<{ label: string; ok: boolean; detail: string; blocker: boolean }>;
  /** Maintenance tickets (ticket number / room / priority / schedule). */
  tickets?: Array<{
    ticketNumber: string;
    roomNumber: string | null;
    category: string;
    priority: string;
    priorityLabel: string;
    title: string;
    status: string;
    statusLabel: string;
    scheduledDate: string | null;
    overdue: boolean;
    isPreventive: boolean;
    stopSale: boolean;
    assignedName: string | null;
  }>;
  /** Maintenance counts: preventive due / overdue / upcoming / open. */
  preventiveDue?: number;
  preventiveOverdue?: number;
  preventiveUpcoming?: number;
  openTickets?: number;
  /** Leaderboard period («day» / «week» / «month») and its label. */
  period?: 'day' | 'week' | 'month';
  periodLabel?: string;
  /** Leaderboard rows (rank / name / points / rooms completed). */
  rows?: Array<{ rank: number; name: string; points: number; roomsCompleted: number }>;
  /** Caller’s own rank when the board is scoped to self. */
  myRank?: number | null;
  /** True when the board shows the caller's own row only. */
  ownOnly?: boolean;
  /** Lost-found items (name / room / status / finder / claimant). */
  items?: Array<{
    itemName: string;
    roomNumber: string | null;
    status: string;
    statusLabel: string;
    foundAt: string;
    foundByName: string | null;
    claimedByName: string;
  }>;
  /** Lost-found counts: held / total (returned = total − held). */
  heldCount?: number;
  totalCount?: number;
}

/** One guest-folio answer (wave-2 item 2): folio explanation, why-due, free-upgrade suggestion, preferences — read-only. */
export interface FolioRich {
  kind: 'folio';
  section: 'explain' | 'why_due' | 'upgrade' | 'preferences';
  guestId: number;
  guestCode: string;
  guestName: string;
  guestNameAr: string;
  phone: string;
  vipLevel: string;
  vipLabel: string;
  vipReason: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  roomNumber: string | null;
  bookingNumber: string;
  bookingStatus: string;
  currency: string;
  baseCurrency: string;
  checkIn: string | null;
  checkOut: string | null;
  checkInLabel: string;
  checkOutLabel: string;
  ownOnly: boolean;
  chargeRows: Array<{ label: string; type: string; amount: number }>;
  chargesTruncated: number;
  roomTotal: number;
  halfDayTotal: number;
  servicesTotal: number;
  taxTotal: number;
  serviceTotal: number;
  cityTaxTotal: number;
  grossTotal: number;
  discountAmount: number;
  totalAmount: number;
  payments: Array<{ methodLabel: string; statusLabel: string; status: string; direction: string; amount: number; createdAt: string }>;
  approvedPaid: number;
  pendingAmount: number;
  creditSpendApproved: number;
  creditSpendPending: number;
  creditBalance: number;
  creditAvailable: number;
  pendingTopUp: number;
  officialDue: number;
  guestDue: number;
  pendingCoveredDue: number;
  overpayment: number;
  isChannelCollected: boolean;
  channelNameAr: string | null;
  legacyFxUnknown: boolean;
  legacyFxCurrencies: string[];
  currentRoom: { roomNumber: string; typeNameAr: string; nightlyRate: number } | null;
  nights: number;
  candidates: Array<{ roomNumber: string; typeNameAr: string; nightlyRate: number; capacity: number; diffPerNight: number; diffTotal: number }>;
  noUpgradeReason: string | null;
  preferences: Array<{ label: string; value: string; source: 'field' | 'note' | 'request' }>;
  visits: number;
  lastVisitLabel: string;
  openComplaintsCount: number;
  notes: string[];
}

/** One foreign-guest / review reply draft (wave-2 item 6): a reply to a
 * foreign guest's message, a farewell, or a reply to a post-stay
 * review — DRAFT ONLY, never sent or published. This mirrors the
 * server-side ReviewReplyRich in reviewRepliesAssistantService.ts
 * exactly (same field names). No money figure is ever carried here. */
export interface ReviewReplyRich {
  kind: 'review_reply';
  section: 'foreign_reply' | 'farewell' | 'review_negative' | 'review_positive' | 'review_ask';
  language: 'ar' | 'en' | 'fr';
  guestId: number;
  guestCode: string;
  guestName: string;
  guestNameAr: string;
  roomNumber: string;
  bookingNumber: string;
  checkIn: string;
  checkOut: string;
  checkInLabel: string;
  checkOutLabel: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  vipLabel: string;
  isForeign: boolean;
  draft: string;
  /** The quoted review / guest message the draft replies to (from the question). */
  reviewText: string;
  /** Rating 1–5 parsed from the question, or null. */
  reviewRating: number | null;
  sentiment: 'positive' | 'negative' | null;
  ownOnly: boolean;
}

/** One currency row of the hotel's configured currencies (wave-3
 * item 1): its stored rate vs the base currency, or «unknown» when
 * nothing stored is known. Mirrors the server-side FxRateRow in
 * fxCurrencyAssistantService.ts exactly (same field names). */
export interface FxRateRow {
  code: string;
  nameAr: string;
  /** Rate vs the base currency (1 <code> = rate <base>), or null when unknown. */
  rate: number | null;
  source: string;
  fetchedAt: string;
  /** Pre-formatted age label («منذ 3 ساعات» / «منذ يومين»). */
  ageLabel: string;
  stale: boolean;
  staleHours: number | null;
  isManual: boolean;
  known: boolean;
  isBase: boolean;
}

/** FX / currency + guest exchange (wave-3 item 1) — READ-ONLY: a rate,
 * a conversion, the currencies list, or a guest-exchange quote at
 * the stored rate. The assistant never changes a rate or executes an
 * exchange. Mirrors the server-side FxRich in
 * fxCurrencyAssistantService.ts exactly (same field names). */
export interface FxRich {
  kind: 'fx';
  section: 'rate' | 'convert' | 'currencies' | 'exchange';
  baseCurrency: string;
  fromCurrency: string | null;
  toCurrency: string | null;
  /** Resolved stored rate (1 from = rate to), or null when unknown. */
  rate: number | null;
  rateSource: string;
  rateFetchedAt: string;
  /** Pre-formatted age label for the rate. */
  rateAgeLabel: string;
  stale: boolean;
  staleHours: number | null;
  isManual: boolean;
  /** True when the rate was built cross-currency through the base (from → base → to). */
  cross: boolean;
  /** Amount the question named (convert / exchange), or null. */
  amount: number | null;
  /** Converted amount (convert: in `to`; exchange FOREIGN_TO_BASE: in base). */
  convertedAmount: number | null;
  /** Currencies list (currencies section only). */
  rows: FxRateRow[];
  direction: 'FOREIGN_TO_BASE' | 'BASE_TO_FOREIGN' | null;
  /** Front-desk drawer note for an exchange quote (sufficiency / missing container). */
  drawerNote: string;
  unknown: boolean;
}

/** Pending-approvals triage (wave-3 item 2) — read-only. Mirrors the
 * server-side ApprRich in approvalsTriageAssistantService.ts exactly
 * (same field names). */
export interface ApprRow {
  requestNumber: string;
  operationType: string;
  typeLabel: string;
  amount: number;
  currency: string;
  /** Amount converted to the base currency at the stored rate, or null when the currency has no stored rate. */
  amountBase: number | null;
  requesterName: string;
  requestedAt: string;
  ageDays: number;
  /** Pre-formatted age label («منذ يوم واحد» / «منذ 7 أيام»). */
  ageLabel: string;
  bookingNumber: string | null;
  guestName: string | null;
  paymentMethod: string | null;
  /** Display method key (CASH / INSTAPAY / …) or null. */
  methodDisplay: string | null;
  flags: Array<'old' | 'blocks_checkout' | 'largest'>;
  blocksCheckout: boolean;
  checkoutDate: string | null;
  tier2Days: number;
}

export interface ApprRequesterGroup {
  requesterName: string;
  count: number;
  /** Per-currency subtotals (exact, no conversion). */
  totalsByCurrency: Array<{ currency: string; amount: number }>;
  /** Total converted to base, or null when any row lacks a stored rate. */
  totalBase: number | null;
  oldestAgeDays: number;
  oldestRequestNumber: string;
}

export interface ApprBuffetOrder {
  orderNumber: string;
  guestName: string;
  roomNumber?: string;
  items: Array<{ name: string; qty: number; unitPrice: number; total: number }>;
  orderTotal: number;
}

/** Salary-safe detail: a PAYROLL_RUN shows run number, period,
 * employee COUNT and run total only — never per-employee salary lines. */
export interface ApprDetail {
  requestNumber: string;
  operationType: string;
  typeLabel: string;
  kind: string;
  amount: number;
  currency: string;
  paymentMethod: string | null;
  methodDisplay: string | null;
  cashBoxName: string | null;
  status: string;
  statusAr: string;
  reason: string;
  requesterName: string;
  requestedAt: string;
  ageDays: number;
  ageLabel: string;
  booking?: {
    number: string;
    guestName: string;
    roomNumber?: string;
    checkIn?: string;
    checkOut?: string;
    total: number;
    approvedPaid: number;
    pending: number;
    due: number;
  };
  payment?: {
    number: string;
    method: string;
    methodDisplay: string;
    containerName?: string;
    currency: string;
    amount: number;
    fxRate?: number;
    fxSource?: string;
    fxAt?: string;
    reference?: string;
    direction: string;
  };
  buffet?: {
    collectionNumber: string;
    orders: ApprBuffetOrder[];
    ordersTotal: number;
    ordersCount: number;
  };
  expense?: { category: string; payee: string; recordedBy: string };
  exchange?: {
    direction: string;
    fromAmount: number;
    fromCurrency: string;
    toAmount: number;
    toCurrency: string;
    rate: number;
    rateSource?: string;
    rateAt?: string;
    voucherNumber: string;
  };
  advance?: {
    employeeName: string;
    amount: number;
    installments: number;
    remaining: number;
    voucherNumber: string;
  };
  payroll?: { runNumber: string; period: string; employeeCount: number; totalNet: number };
  profitDistribution?: {
    distributionNumber: string;
    periodName: string;
    totalProfit: number;
    totalDistributed: number;
    lines: Array<{ partnerName: string; sharePercent: number; amount: number; withdrawn: number; remaining: number }>;
  };
  partnerWithdrawal?: {
    withdrawalNumber: string;
    partnerName: string;
    amount: number;
    currency: string;
    containerName?: string;
    status: string;
    notes?: string;
  };
  shift?: {
    shiftName: string;
    lines: Array<{ method: string; expected: number; counted: number; difference: number }>;
    totalExpected: number;
    totalCounted: number;
    totalDifference: number;
  };
  discount?: {
    bookingNumber?: string;
    guestName?: string;
    original?: number;
    discount: number;
    final?: number;
  };
  rateChange?: {
    bookingNumber?: string;
    guestName?: string;
    roomNumber: string;
    baseNightlyRate: number;
    oldNightlyRate: number;
    requestedNightlyRate: number;
    nightlyDifference: number;
    nights: number;
    halfDayOld: number;
    halfDayNew: number;
    halfDayImpact: number;
    totalImpact: number;
    currency: string;
    reason: string;
  };
  cancelFee?: { bookingNumber?: string; guestName?: string; fee: number };
  journal?: {
    lines: Array<{ accountCode: string; accountName: string; debit: number; credit: number }>;
  };
  decisions: Array<{ level: number; decision: string; reason: string; deciderName: string; decidedAt: string }>;
  lastCorrection?: {
    fromMethod: string;
    toMethod: string;
    correctedByName: string;
    correctedAt: string;
    reason?: string;
  };
  unresolvedNote?: string;
}

export interface ApprRich {
  kind: 'appr';
  section: 'list' | 'urgent' | 'by_requester' | 'detail';
  baseCurrency: string;
  /** 'all' = manager sees every pending request; 'own' = employee sees only their own. */
  scope: 'all' | 'own';
  tier1Days: number;
  tier2Days: number;
  rows: ApprRow[];
  totalCount: number;
  /** Sum of amounts converted to base at stored rates, or null when any row lacks a stored rate. */
  totalBase: number | null;
  totalsByCurrency: Array<{ currency: string; amount: number }>;
  groups: ApprRequesterGroup[];
  urgent: ApprRow | null;
  urgentReason: string;
  detail: ApprDetail | null;
  notFoundNumber: string | null;
}

/** Audit-log questions (wave-3 item 3) — read-only. Mirrors the
 * server-side AuditRich in auditQuestionsAssistantService.ts exactly
 * (same field names). Payroll rows carry message null and are shown
 * by run number + period only — never a salary figure. */
export interface AuditRow {
  id: number;
  username: string;
  action: string;
  actionLabel: string;
  entityType: string;
  entityId: number;
  entityLabel: string | null;
  message: string | null;
  reason: string | null;
  date: string;
  time: string;
  isPayroll: boolean;
  payrollPeriod: string | null;
}

export interface AuditPriceRow {
  id: number;
  username: string;
  action: string;
  actionLabel: string;
  bookingNumber: string | null;
  roomNumber: string;
  oldRate: number | null;
  newRate: number | null;
  currency: string | null;
  oldHalfDay: number | null;
  newHalfDay: number | null;
  approvalNumber: string | null;
  reason: string | null;
  date: string;
  time: string;
}

export interface AuditLoginGroup {
  username: string;
  count: number;
  firstAt: string;
  lastAt: string;
}

export interface AuditDecisionRow {
  id: number;
  username: string;
  decision: 'approved' | 'rejected';
  requestNumber: string | null;
  operationType: string | null;
  typeLabel: string;
  reason: string | null;
  date: string;
  time: string;
  selfDecision: boolean;
}

export interface AuditRich {
  kind: 'audit';
  section: 'today' | 'booking_history' | 'price_change' | 'logins' | 'approval_decisions';
  dateLabel: string;
  date: string;
  rows: AuditRow[];
  totalCount: number;
  bookingNumber: string | null;
  roomNumber: string | null;
  bookingHeader: string | null;
  priceRows: AuditPriceRow[];
  loginGroups: AuditLoginGroup[];
  totalLogins: number;
  decisions: AuditDecisionRow[];
  decisionFilter: 'approved' | 'rejected' | 'all';
  notFound: string | null;
}

/** Corporate balances (wave-3 item 4) — read-only. Mirrors the
 * server-side CorpRich in corporateBalancesAssistantService.ts
 * exactly (same field names). All money figures are in the hotel
 * base currency; a booking in a currency with no stored rate keeps
 * its folioTotal in its own currency with folioTotalBase null and
 * is excluded from the base totals (never converted 1:1). */
export interface CorpBookingRow {
  bookingNumber: string;
  guestName: string | null;
  rooms: string[];
  checkIn: string | null;
  checkOut: string | null;
  status: string;
  currency: string;
  folioTotal: number;
  folioTotalBase: number | null;
  chargedBase: number;
  paidBase: number;
  pendingBase: number;
  creditSpendBase: number;
  balanceDueBase: number | null;
  guestDueBase: number | null;
  awaitingGatewayBase: number;
  fxUnknown: boolean;
}

export interface CorpCompanyRow {
  id: number;
  code: string;
  name: string;
  contactPerson: string | null;
  creditLimit: number | null;
  discountPercent: number | null;
  bookingCount: number;
  guestLinkedCount: number;
  folioTotalBase: number;
  chargedBase: number;
  paidBase: number;
  pendingBase: number;
  balanceDueBase: number;
  guestDueBase: number;
  creditUsagePct: number | null;
  overLimit: boolean;
  fxUnknownCurrencies: string[];
  bookings: CorpBookingRow[];
}

export interface CorpPaidRow {
  paymentNumber: string;
  bookingNumber: string;
  method: string;
  methodLabel: string;
  amountBase: number;
  currency: string;
  originalAmount: number;
  date: string;
  kind: 'paid' | 'charged' | 'refund' | 'pending';
}

export interface CorpRich {
  kind: 'corp';
  section: 'balance' | 'all' | 'paid';
  baseCurrency: string;
  company: CorpCompanyRow | null;
  companies: CorpCompanyRow[];
  totalFolioBase: number | null;
  totalBalanceDueBase: number | null;
  totalPaidBase: number | null;
  totalPendingBase: number | null;
  paidTotalBase: number | null;
  chargedTotalBase: number | null;
  refundTotalBase: number | null;
  pendingTotalBase: number | null;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  paidRows: CorpPaidRow[];
  notFound: string | null;
  candidates: Array<{ id: number; code: string; name: string }>;
  knownCompanies: Array<{ id: number; code: string; name: string }>;
  fxUnknownCurrencies: string[];
  notes: string[];
}

/** Partner profit shares (wave-3 item 5) — read-only. Mirrors the
 * server-side ShareRich in partnerSharesAssistantService.ts exactly
 * (same field names). All money figures are in the hotel base
 * currency (distributions and withdrawals are base-only by design);
 * a pending distribution has posted nothing and a pending withdrawal
 * is a reservation only — both are shown separately, never inside
 * the withdrawn total. */
export interface SharePartnerRow {
  id: number;
  nameAr: string;
  nameEn: string;
  sharePercent: number;
  isActive: boolean;
  distributed: number;
  withdrawn: number;
  pendingWithdrawal: number;
  available: number;
  remaining: number;
}

export interface ShareDistributionLineRow {
  partnerId: number;
  partnerNameAr: string;
  sharePercent: number;
  amount: number;
  withdrawn: number;
  remaining: number;
}

export interface ShareDistributionRow {
  id: number;
  distributionNumber: string;
  periodName: string;
  periodStart: string;
  periodEnd: string;
  totalProfit: number;
  totalDistributed: number;
  status: string;
  statusAr: string;
  journalEntryNumber: string | null;
  createdByName: string | null;
  approvedByName: string | null;
  createdAt: string;
  approvedAt: string | null;
  rejectionReason: string;
  lines: ShareDistributionLineRow[];
}

export interface ShareWithdrawalRow {
  id: number;
  withdrawalNumber: string;
  partnerId: number;
  partnerNameAr: string;
  amount: number;
  currency: string;
  containerNameAr: string;
  status: string;
  statusAr: string;
  journalEntryNumber: string | null;
  rejectionReason: string;
  date: string;
}

export interface ShareRich {
  kind: 'share';
  section: 'partner' | 'status' | 'withdrawals';
  baseCurrency: string;
  partner: SharePartnerRow | null;
  partners: SharePartnerRow[];
  distributions: ShareDistributionRow[];
  withdrawals: ShareWithdrawalRow[];
  payable2305: number;
  retained3102Credit: number;
  sharesSum: number;
  sharesOk: boolean;
  remainingSum: number;
  checksOk: boolean;
  withdrawnApprovedTotal: number;
  withdrawnPendingTotal: number;
  withdrawnRejectedTotal: number;
  withdrawnReversedTotal: number;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  statusFilter: 'pending' | 'approved' | 'rejected' | 'reversed' | 'all';
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownPartners: Array<{ id: number; name: string }>;
  notes: string[];
}

/**
 * Guest documents (wave-3 item 6) — read-only. Mirrors the
 * server-side DocRich in guestDocumentsAssistantService.ts exactly
 * (same field names). A slot is «on file» only with an APPROVED
 * scan; a PENDING_REVIEW scan is shown separately and never counted
 * as on file; a REJECTED scan is still missing. No national ID
 * number is ever carried here — only the guest names already
 * visible in the directory, the document types, and counts.
 */
export type DocSlot = 'front' | 'back' | 'passport' | 'marriage';

export interface DocGuestRow {
  id: number;
  nameAr: string;
  nameEn: string;
  guestCode: string;
  documentType: string;
  /** Same rule as src/lib/guestDocStatus.ts. */
  docStatus: 'HAS_DOC' | 'NO_DOC' | 'NEEDS_REVIEW';
  roomNumbers: string[];
  bookingNumbers: string[];
  /** 'مقيم' / 'وصول اليوم' / 'وصول قادم' / '' (no active stay). */
  stayStatus: string;
  /** Required slots with no APPROVED scan on file. */
  missing: DocSlot[];
  /** Slots with a PENDING_REVIEW scan. */
  pending: DocSlot[];
  hasFront: boolean;
  hasBack: boolean;
  hasPassport: boolean;
  hasMarriage: boolean;
  /** A spouse name is on file, so a marriage certificate is required. */
  spouseOnFile: boolean;
}

export interface DocPendingRow {
  id: number;
  docTypeLabel: string;
  guestId: number | null;
  guestName: string | null;
  scannedByName: string;
  createdAt: string;
  confidence: number;
}

export interface DocRich {
  kind: 'doc';
  section: 'missing' | 'guest' | 'pending';
  guest: DocGuestRow | null;
  /** Missing list (section 'missing'), or the other guests of the
   * same stay (section 'guest'), or [] otherwise. */
  guests: DocGuestRow[];
  pending: DocPendingRow[];
  pendingTotal: number;
  pendingLinked: number;
  pendingUnlinked: number;
  totalActiveGuests: number;
  totalMissing: number;
  totalComplete: number;
  totalNeedsReview: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

/**
 * Pre-arrival preparation (wave-3 item 7) — read-only. Mirrors the
 * server-side PrepRich in preArrivalAssistantService.ts exactly
 * (same field names). One row per arriving stay: room readiness
 * (housekeeping status + open task), document slots, deposit,
 * special requests, phone, VIP / blacklist, and the money the guest
 * still owes (pending-as-paid). Ready = room ready AND documents
 * complete — an unpaid deposit is a «to collect» line, never a
 * readiness failure. No national ID number is ever carried here.
 */
export interface PrepHkTask {
  type: string;
  typeAr: string;
  status: string;
  statusAr: string;
  assignee: string;
}

export interface PrepCheck {
  key: 'room' | 'docs' | 'deposit' | 'requests' | 'phone' | 'vip' | 'blacklist';
  ok: boolean;
  label: string;
  detail: string;
}

export interface PrepArrivalRow {
  bookingId: number;
  bookingNumber: string;
  guestId: number;
  guestName: string;
  guestNameEn: string;
  guestCode: string;
  phone: string;
  hasPhone: boolean;
  vipLevel: string;
  vipReason: string;
  isBlacklisted: boolean;
  blacklistReason: string;
  roomNumber: string;
  roomTypeNameAr: string;
  roomStatus: string;
  hkStatus: string;
  hkStatusAr: string;
  openHkTask: PrepHkTask | null;
  roomReady: boolean;
  checkIn: string;
  checkOut: string;
  nights: number;
  adults: number;
  children: number;
  mealPlan: string;
  stayStatus: string;
  /** Required slots with no APPROVED scan on file. */
  missingDocs: DocSlot[];
  /** Slots with a PENDING_REVIEW scan. */
  pendingDocs: DocSlot[];
  specialRequests: string;
  depositExpected: number;
  depositPaid: number;
  depositRemaining: number;
  depositStatus: string;
  guestDue: number;
  pendingCoveredDue: number;
  totalAmount: number;
  currency: string;
  ready: boolean;
  needsAttention: boolean;
  checks: PrepCheck[];
}

export interface PrepRich {
  kind: 'prep';
  section: 'arrivals' | 'guest';
  date: string;
  dateLabel: string;
  dateNote: string | null;
  guest: PrepArrivalRow | null;
  arrivals: PrepArrivalRow[];
  totalArrivals: number;
  readyCount: number;
  needsAttentionCount: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

/** Guest birthdays (wave-3 item 8) — READ-ONLY. Privacy is
 * structural: the payload carries day + month ONLY
 * (`birthdayLabel` like '14 مايو', `monthDay` 'MM-DD') — the
 * birth year is never sent to the client, so no UI code can
 * display it. No national ID number anywhere in this payload. */
export interface BirthdayRow {
  guestId: number;
  guestName: string;
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  /** Day + month only, e.g. '14 مايو'. */
  birthdayLabel: string;
  /** 'MM-DD' — ordering only, never rendered. */
  monthDay: string;
  /** Days from today to this occurrence (0 = today, -1 = yesterday). */
  daysUntil: number;
  whenLabel: string;
}

export interface BirthdayGuestDetail {
  guestId: number;
  guestName: string;
  /** '' when the guest has no current/upcoming stay. */
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  stayStatus: string;
  hasDob: boolean;
  /** Day + month only, e.g. '14 مايو' — '' when no DOB on file. */
  birthdayLabel: string;
  /** 'MM-DD' or ''. */
  monthDay: string;
  /** Days to the NEXT occurrence (0 = today); null when no DOB. */
  daysUntil: number | null;
  whenLabel: string;
}

export interface BirthdayRich {
  kind: 'birthday';
  section: 'today' | 'yesterday' | 'week' | 'guest';
  /** Today (property date, ISO) — the reference date, not a birth date. */
  date: string;
  dateLabel: string;
  /** Week window labels, day + month only (e.g. '9 ديسمبر'). */
  weekStartLabel: string;
  weekEndLabel: string;
  guest: BirthdayGuestDetail | null;
  birthdays: BirthdayRow[];
  total: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

/** Open complaints (wave-3 item 9) — READ-ONLY. A complaint is a
 * guest note (`guest_notes` note_type='COMPLAINT') — there is no
 * standalone complaints system. No national ID number anywhere
 * in this payload: the service never selects `id_number`, and any
 * 14-digit run inside a note's free text is scrubbed before it is
 * shown. Dates are day + month only in labels. */
export interface ComplaintRow {
  noteId: number;
  guestId: number;
  guestName: string;
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  stayStatus: string;
  title: string;
  details: string;
  status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  statusAr: string;
  /** Property (Cairo) date the complaint was filed, ISO. */
  createdDate: string;
  /** '7 ديسمبر' — day + month only, never the year. */
  createdLabel: string;
  ageDays: number;
  ageLabel: string;
}

export interface ComplaintGuestDetail {
  guestId: number;
  guestName: string;
  /** '' when the guest has no current / next stay. */
  roomNumber: string;
  roomTypeNameAr: string;
  checkIn: string;
  checkOut: string;
  stayStatus: string;
  openCount: number;
  resolvedCount: number;
}

export interface ComplaintRich {
  kind: 'complaint';
  section: 'open' | 'today' | 'yesterday' | 'guest';
  /** Today (property date, ISO). */
  date: string;
  dateLabel: string;
  guest: ComplaintGuestDetail | null;
  complaints: ComplaintRow[];
  total: number;
  /** Open complaints hotel-wide (context for the guest view). */
  openTotal: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

/** Foreign-guest police registry (wave-3 item 10) — READ-ONLY.
 * There is NO police registry in the system: no registration
 * status exists anywhere, so the answers are REGISTRATION
 * READINESS (approved passport scan on file + nationality +
 * date of birth recorded). No passport number and no national
 * ID number anywhere in this payload: the service never selects
 * `id_number`, and no birth year is ever sent (the date of
 * birth VALUE is never included — only «تاريخ الميلاد» as a
 * missing label). */
export type PoliceMissingItem = 'passport' | 'nationality' | 'dob';

export interface PoliceGuestRow {
  id: number;
  nameAr: string;
  nameEn: string;
  guestCode: string;
  /** Nationality as recorded in the guest file ('' when missing). */
  nationality: string;
  documentType: string;
  isForeign: boolean;
  roomNumbers: string[];
  bookingNumbers: string[];
  /** 'مقيم' / 'وصول اليوم' / 'وصول قادم' / '' (no active stay). */
  stayStatus: string;
  hasPassport: boolean;
  /** A passport scan is waiting for review (not on file yet). */
  pendingPassport: boolean;
  /** Registration items still missing (empty = ready). */
  missing: PoliceMissingItem[];
  /** All three readiness items hold. */
  ready: boolean;
}

export interface PoliceRich {
  kind: 'police';
  section: 'list' | 'guest' | 'missing';
  /** Today (property date, ISO). */
  date: string;
  /** '9 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  guest: PoliceGuestRow | null;
  guests: PoliceGuestRow[];
  totalForeign: number;
  totalReady: number;
  totalNotReady: number;
  missingPassport: number;
  missingNationality: number;
  missingDob: number;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

/** Laundry status (wave-3 item 11) — READ-ONLY. The assistant
 * never changes an order's status: it reads the live Kanban
 * pipeline (RECEIVED → PROCESSING → READY → DELIVERED) and the
 * live price list. Amounts are the order totals the Laundry
 * page itself shows to the same roles; no national ID number
 * and no salary ever appears in this payload. */
export type LaundryStatus = 'RECEIVED' | 'PROCESSING' | 'READY' | 'DELIVERED' | 'CANCELLED';

export interface LaundryOrderRow {
  id: number;
  orderNumber: string;
  status: LaundryStatus;
  guestId: number | null;
  guestNameAr: string;
  guestNameEn: string;
  roomNumber: string;
  bookingNumber: string;
  receivedDate: string;
  receivedLabel: string;
  expectedDeliveryDate: string;
  expectedLabel: string;
  deliveredAt: string | null;
  deliveredLabel: string;
  itemsSummary: string;
  itemCount: number;
  totalAmount: number;
  billingMode: string;
  billingLabel: string;
  hasIncident: boolean;
  overdue: boolean;
  ageDays: number;
}

export interface LaundryServiceRow {
  code: string;
  nameAr: string;
  nameEn: string;
  price: number;
}

export interface LaundryRich {
  kind: 'laundry';
  section: 'open' | 'room' | 'order' | 'prices';
  /** Today (property date, ISO). */
  date: string;
  /** '9 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  baseCurrency: string;
  order: LaundryOrderRow | null;
  orders: LaundryOrderRow[];
  totalOpen: number;
  byStatus: { RECEIVED: number; PROCESSING: number; READY: number };
  totalOpenAmount: number;
  totalOverdue: number;
  /** GUEST_CREDIT open orders — pending manager approval, never counted as paid/collected. */
  totalPendingCredit: number;
  services: LaundryServiceRow[];
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownGuests: Array<{ id: number; name: string }>;
  notes: string[];
}

/** Tour manifests (wave-3 item 12) — read-only: who is going on a tour, how many, how many seats are left. */
export interface TourBookingRow {
  id: number;
  bookingNumber: string;
  tourId: number;
  tourNameAr: string;
  tourNameEn: string;
  tourDate: string;
  dateLabel: string;
  customerName: string;
  guestNameAr: string;
  guestNameEn: string;
  roomNumber: string;
  hotelBookingNumber: string;
  adults: number;
  children: number;
  pax: number;
  participants: string[];
  totalAmount: number;
  billingMode: string;
  billingLabel: string;
  /** GUEST_CREDIT spend still PENDING_APPROVAL — never counted as paid. */
  creditPending: number;
  status: 'CONFIRMED' | 'COMPLETED' | 'CANCELLED';
  statusLabel: string;
}

export interface TourManifestRow {
  tourId: number;
  code: string;
  nameAr: string;
  nameEn: string;
  guideName: string;
  transportInfo: string;
  capacity: number;
  adultPrice: number;
  childPrice: number;
  isActive: boolean;
  date: string;
  dateLabel: string;
  bookings: TourBookingRow[];
  totalBookings: number;
  pax: number;
  remainingSeats: number;
  overbooked: boolean;
}

export interface TourUpcomingDate {
  date: string;
  dateLabel: string;
  bookings: number;
  pax: number;
}

export interface TourRich {
  kind: 'tour';
  section: 'day' | 'named' | 'booking' | 'prices';
  /** The date the answer is about (property date, ISO). */
  date: string;
  /** '10 ديسمبر' — day + month only, never the year. */
  dateLabel: string;
  baseCurrency: string;
  tour: TourManifestRow | null;
  tours: TourManifestRow[];
  booking: TourBookingRow | null;
  totalPax: number;
  totalBookings: number;
  totalTours: number;
  upcomingDates: TourUpcomingDate[];
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  notes: string[];
}

/** Open work orders (wave-3 item 13) — read-only triage: the open list oldest-first, the oldest order, per-room orders, one ticket by number. */
export interface WorkOrderRow {
  id: number;
  ticketNumber: string;
  roomNumber: string;
  locationText: string;
  category: string;
  categoryLabel: string;
  priority: string;
  priorityLabel: string;
  title: string;
  description: string;
  assignedName: string;
  reportedByName: string;
  stopSale: boolean;
  isPreventive: boolean;
  scheduledDate: string;
  scheduledLabel: string;
  partsCost: number;
  laborCost: number;
  totalCost: number;
  status: 'OPEN' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
  statusLabel: string;
  createdDate: string;
  createdLabel: string;
  ageDays: number;
  ageLabel: string;
  overdue: boolean;
  completedDate: string;
  completedLabel: string;
}

export interface WorkOrderRich {
  kind: 'workorder';
  section: 'open' | 'oldest' | 'room' | 'ticket';
  date: string;
  dateLabel: string;
  baseCurrency: string;
  ticket: WorkOrderRow | null;
  tickets: WorkOrderRow[];
  roomNumber: string;
  bookingNumber: string;
  openCount: number;
  inProgressCount: number;
  urgentCount: number;
  stopSaleCount: number;
  overdueCount: number;
  totalOpen: number;
  totalCost: number;
  filterLabel: string | null;
  notFound: string | null;
  notes: string[];
}

/** HR absence & performance (wave-3 item 14) — read-only: one employee's month (attendance + HK points). No salary, no national ID, dates day + month only. */
export interface HrDayPoint {
  date: string;
  label: string;
  minutes?: number;
}

export interface HrEmployeeRow {
  employeeId: number;
  fullName: string;
  department: string;
  jobTitle: string;
  presentDays: number;
  lateDays: number;
  lateMinutesTotal: number;
  absentDays: number;
  leaveDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  points: number;
  roomsCompleted: number;
  avgScore: number | null;
  lateDates: HrDayPoint[];
  absentDates: HrDayPoint[];
}

export interface HrRich {
  kind: 'hr';
  section: 'absence_month' | 'performance' | 'points_month';
  periodMonth: string;
  periodLabel: string;
  daysSoFar: number;
  ownOnly: boolean;
  sortBy: 'absent' | 'late';
  departmentFilter: string | null;
  rows: HrEmployeeRow[];
  employee: HrEmployeeRow | null;
  notFound: string | null;
  candidates: Array<{ id: number; name: string; department: string }>;
  noRecords: boolean;
  notes: string[];
}

/** Shift reconciliation (wave-3 item 15) — read-only envelope figures. */
export interface ReconMethodRow {
  key: string;
  labelAr: string;
  currency: string;
  in: number;
  out: number;
  net: number;
  count: number;
  pending: number;
  approved: number;
}

export interface ReconShiftRow {
  shiftNumber: string;
  shiftAr: string;
  shiftDate: string;
  dateLabel: string;
  status: string;
  statusAr: string;
  openedBy: string;
  openedAt: string | null;
  closedBy: string | null;
  closedAt: string | null;
  receivedBy: string | null;
  receivedAt: string | null;
  /** Stored close-time expected CASH (null = open shift). */
  expected: number | null;
  /** Stored close-time counted CASH (null = open shift). */
  counted: number | null;
  /** Stored close-time variance (null = open shift). */
  variance: number | null;
  varianceReason: string;
  methodRows: ReconMethodRow[];
  opsTotal: number;
  opsPending: number;
  opsApproved: number;
  opsRejected: number;
  ledgerUnmatched: number;
  liveBreakdown: boolean;
}

export interface ShiftReconRich {
  kind: 'shift_recon';
  section: 'last' | 'variance' | 'open' | 'one';
  rows: ReconShiftRow[];
  totalShortage: number;
  totalOverage: number;
  checkedCount: number;
  baseCurrency: string;
  periodLabel: string | null;
  notFound: string | null;
  notes: string[];
}

/** Purchasing / cheapest supplier (wave-3 item 16) — read-only live purchasing data. */
export interface PurchPriceRow {
  supplierName: string;
  supplierCode: string;
  price: number;
  priceDate: string;
  dateLabel: string;
  poNumber: string;
}

export interface PurchPoRow {
  poNumber: string;
  supplierName: string;
  orderDate: string;
  dateLabel: string;
  status: string;
  statusAr: string;
  total: number;
  itemsCount: number;
  orderedQty: number;
  receivedQty: number;
}

export interface PurchInvoiceRow {
  invoiceNumber: string;
  supplierName: string;
  invoiceDate: string;
  dateLabel: string;
  total: number;
  paid: number;
  status: string;
  statusAr: string;
}

export interface PurchLineRow {
  itemName: string;
  sku: string;
  uom: string;
  quantity: number;
  receivedQty: number;
  unitCost: number;
  lineTotal: number;
}

export interface PurchLastPrice {
  price: number;
  priceDate: string;
  dateLabel: string;
  supplierName: string | null;
  poNumber: string | null;
  source: 'PO' | 'RECEIPT';
}

export interface PurchSupplierTotals {
  poCount: number;
  poTotal: number;
  invoiceCount: number;
  invoiceTotal: number;
  paidTotal: number;
  openPoCount: number;
  cancelledPoCount: number;
  returnedInvoiceCount: number;
}

/** Month-over-month comparison (wave-3 item 18) — read-only: two months' figures + deltas, or a best/worst ranking. */
export type MonthComparisonMetric =
  | 'revenue'
  | 'expenses'
  | 'profit'
  | 'occupancy'
  | 'collections'
  | 'buffet'
  | 'all';

/** Cash-flow forecast (wave-3 item 19) — read-only: expected collections / outflows and the projected cash position per day. */
export interface CashFlowForecastItem {
  kind: 'collection' | 'expense_template' | 'payable' | 'commission';
  label: string;
  amount: number;
  currency: string;
  overdue?: boolean;
  bookingNumber?: string;
  roomNumber?: string;
}

export interface CashFlowForecastDay {
  date: string;
  label: string;
  expectedIn: number;
  expectedOut: number;
  projected: number;
  shortage: number;
  overdueIn: number;
  items: CashFlowForecastItem[];
}

export interface CashFlowForecastRich {
  kind: 'cashflow_forecast';
  section: 'forecast' | 'collections' | 'outflows' | 'shortage' | 'channel' | 'guest';
  baseCurrency: string;
  rangeLabel: string;
  openingBalance: number;
  days: CashFlowForecastDay[];
  totalIn: number;
  totalOut: number;
  shortageDays: Array<{ date: string; label: string; gap: number }>;
  payrollNote: string | null;
  payrollRuns: Array<{ periodMonth: string; status: string }>;
  pendingExpensesTotal: number;
  payLaterTotal: number;
  beyondWindowTotal: number;
  channelDueNow: number | null;
  channelDueLater: number | null;
  channelName: string | null;
  guestName: string | null;
  guestCode: string | null;
  guestSchedule: Array<{ date: string; label: string; amount: number; currency: string; bookingNumber: string; roomNumber: string }>;
  unconvertedCurrencies: string[];
  notes: string[];
  hasData: boolean;
}

export interface MonthComparisonFigures {
  month: string;
  label: string;
  hasData: boolean;
  revenue: number;
  expense: number;
  netIncome: number;
  occupancyPct: number;
  roomNights: number;
  collections: number;
  buffetSales: number;
  unconvertedCurrencies: string[];
}

export interface MonthComparisonDelta {
  key: Exclude<MonthComparisonMetric, 'all'>;
  labelAr: string;
  a: number;
  b: number;
  delta: number;
  pct: number | null;
  pctNote: string | null;
  points: boolean;
}

export interface MonthComparisonRich {
  kind: 'month_comparison';
  section: 'compare' | 'best' | 'worst';
  baseCurrency: string;
  metric: MonthComparisonMetric;
  a: MonthComparisonFigures | null;
  b: MonthComparisonFigures | null;
  deltas: MonthComparisonDelta[];
  ranked: MonthComparisonFigures[];
  rangeLabel: string | null;
  unconvertedCurrencies: string[];
  notes: string[];
}

/** Weekly owner digest (wave-3 item 20) — read-only: one week (or two
 * weeks compared) from the same sources as Reports/GL. Week =
 * Saturday–Friday; labels are day + month only. No salaries, no
 * national IDs anywhere in the payload. */
export type WeeklyDigestMetric =
  | 'revenue'
  | 'expenses'
  | 'profit'
  | 'occupancy'
  | 'collections'
  | 'buffet'
  | 'laundry'
  | 'tours'
  | 'all';

export interface WeeklyDigestFigures {
  /** First day of the week (Saturday, YYYY-MM-DD). */
  weekStart: string;
  /** Last day of the week (Friday, YYYY-MM-DD). */
  weekEnd: string;
  /** Day + month label only («5 – 11 ديسمبر»). */
  label: string;
  hasData: boolean;
  revenue: number;
  expense: number;
  netIncome: number;
  occupancyPct: number;
  roomNights: number;
  collections: number;
  buffetSales: number;
  laundrySales: number;
  toursSales: number;
  unconvertedCurrencies: string[];
}

export interface WeeklyDigestDelta {
  key: Exclude<WeeklyDigestMetric, 'all'>;
  labelAr: string;
  /** Current-week figure (money, or occupancy %). */
  cur: number;
  /** Previous-week figure (money, or occupancy %). */
  prev: number;
  /** cur - prev (money, or percentage points for occupancy). */
  delta: number;
  /** Percentage change, null when it cannot be computed. */
  pct: number | null;
  /** Why pct is null, in the answer's words (null when pct exists). */
  pctNote: string | null;
  /** True for occupancy — delta is in percentage points. */
  points: boolean;
}

export interface WeeklyDigestBiggestBooking {
  bookingNumber: string;
  guestName: string;
  roomNumbers: string[];
  nights: number;
  /** Room total only (SUM of stays.total_room_amount). */
  total: number;
  currency: string;
}

export interface WeeklyDigestBiggestExpense {
  accountName: string;
  accountCode: string;
  accountTotal: number;
  topLine: {
    entryNumber: string;
    entryDate: string;
    entryLabel: string;
    description: string;
    accountName: string;
    amount: number;
  } | null;
}

export interface WeeklyDigestVipArrival {
  guestName: string;
  vipLevel: string;
  roomNumber: string;
  checkInDate: string;
  /** Day + month label only («9 ديسمبر»). */
  checkInLabel: string;
  bookingNumber: string;
}

export interface WeeklyDigestAlert {
  rule: string;
  severity: 'high' | 'medium' | 'low';
  title: string;
  text: string;
  ref: string;
  linkRoute: string;
  linkLabel: string;
}

export interface WeeklyDigestRich {
  kind: 'weekly_digest';
  section: 'digest' | 'compare';
  baseCurrency: string;
  metric: WeeklyDigestMetric;
  /** Digest: the week. Compare: the current week. */
  week: WeeklyDigestFigures;
  /** Compare only: the previous week. */
  prevWeek: WeeklyDigestFigures | null;
  /** Compare only: one delta per shown metric. */
  deltas: WeeklyDigestDelta[];
  biggestBooking: WeeklyDigestBiggestBooking | null;
  biggestExpense: WeeklyDigestBiggestExpense | null;
  /** Overdue collections as of today (collections monitor). */
  overdueTotal: number;
  overdueCount: number;
  vipArrivals: WeeklyDigestVipArrival[];
  /** Live anomalies from the alerts service (capped at 10). */
  alerts: WeeklyDigestAlert[];
  alertsTotal: number;
  alertsHighCount: number;
  unconvertedCurrencies: string[];
  notes: string[];
}

/** Dish costing (wave-3 item 17) — read-only: live dish cost, margin, and what-if. */
export interface DishCostingRich {
  kind: 'dish_costing';
  section: 'cost' | 'most_expensive' | 'cheapest' | 'margin' | 'uses_ingredient' | 'whatif';
  dish: DishCostingDish | null;
  ranked: DishCostingDish[];
  dishes: DishCostingUsesRow[];
  ingredientName: string | null;
  ingredientSku: string | null;
  ingredientUom: string | null;
  ingredientOldPrice: number | null;
  ingredientNewPrice: number | null;
  whatifPercent: number | null;
  whatifRows: DishCostingWhatIfRow[];
  baseCurrency: string;
  canSeeProfit: boolean;
  notFound: string | null;
}

export interface DishCostingLine {
  ingredientName: string;
  sku: string;
  uom: string;
  quantity: number;
  unitCost: number;
  lineCost: number;
}

export interface DishCostingDish {
  dishId: number;
  code: string;
  dishName: string;
  categoryNameAr: string;
  itemType: 'RECIPE' | 'STOCK' | 'NON_STOCK';
  salePrice: number;
  cost: number;
  profit: number;
  margin: number;
  lines: DishCostingLine[];
  liveLineTotal: number | null;
  storedCost: number;
}

export interface DishCostingUsesRow {
  dishId: number;
  dishName: string;
  salePrice: number;
  cost: number;
  quantity: number;
  uom: string;
  lineCost: number;
  itemType: 'RECIPE' | 'STOCK' | 'NON_STOCK';
}

export interface DishCostingWhatIfRow {
  dishId: number;
  dishName: string;
  oldCost: number;
  newCost: number;
  delta: number;
  oldMargin: number;
  newMargin: number;
  salePrice: number;
}

export interface PurchasingRich {
  kind: 'purchasing';
  section: 'cheapest' | 'last_price' | 'month' | 'open_pos' | 'supplier' | 'po_one';
  itemName: string | null;
  itemSku: string | null;
  supplierName: string | null;
  supplierCode: string | null;
  /** Cheapest comparison, cheapest first (one row per supplier). */
  priceRows: PurchPriceRow[];
  /** Last price of the item (or null when there is no history). */
  lastPrice: PurchLastPrice | null;
  monthLabel: string | null;
  monthInvoiceTotal: number;
  monthInvoiceCount: number;
  monthPaidTotal: number;
  monthPoTotal: number;
  monthPoCount: number;
  monthInvoices: PurchInvoiceRow[];
  monthPos: PurchPoRow[];
  openPos: PurchPoRow[];
  supplierTotals: PurchSupplierTotals | null;
  supplierPos: PurchPoRow[];
  supplierInvoices: PurchInvoiceRow[];
  poOne: { po: PurchPoRow; lines: PurchLineRow[] } | null;
  baseCurrency: string;
  notFound: string | null;
  notes: string[];
}

/** Price suggestion (wave-1 item 10) — suggestion ONLY, the assistant never changes a price. */
export interface MoneyRich {  kind: 'money';  section: 'pnl_detail' | 'cash_flow' | 'top_expense' | 'payables' | 'profit_distribution';
  periodLabel: string;
  baseCurrency: string;
  totalRevenue: number | null;
  totalExpense: number | null;
  netIncome: number | null;
  revenueRows: Array<{ code: string; nameAr: string; amount: number }>;
  expenseRows: Array<{ code: string; nameAr: string; amount: number }>;
  otherExpense: number;
  cashIn: number | null;
  cashOut: number | null;
  netCash: number | null;
  boxRows: Array<{ boxName: string; currency: string; inflow: number; outflow: number }>;
  topAccount: { code: string; nameAr: string; amount: number } | null;
  topLine: {
    entryNumber: string;
    entryDate: string;
    description: string;
    accountNameAr: string;
    amount: number;
  } | null;
  payableRows: Array<{ partyName: string; amount: number }>;
  payableTotal: number | null;
  commissionPayable: number | null;
  commissionRows: Array<{ partyName: string; amount: number }>;
  distribution: {
    number: string;
    periodName: string;
    status: string;
    statusAr: string;
    totalProfit: number;
    totalDistributed: number;
    journalEntryNumber: string | null;
    rejectionReason: string;
    lines: Array<{ partnerName: string; sharePercent: number; amount: number }>;
  } | null;
  partnerPayable: number | null;
  notes: string[];
  unconvertedCurrencies: string[];
}

export interface PriceRich {
  kind: 'price';
  section: 'suggest' | 'weekend' | 'channel_compare' | 'anomalies';
  date: string;
  dateLabel: string;
  baseCurrency: string;
  roomNumber: string | null;
  roomTypeNameAr: string | null;
  suggestions: Array<{
    roomTypeId: number;
    typeCode: string;
    typeNameAr: string;
    date: string;
    baseRate: number;
    realizedMedian: number | null;
    realizedLabel: string | null;
    realizedCount: number;
    channelRate: number | null;
    channelNameAr: string | null;
    channelCode: string | null;
    occupancyPct: number;
    suggested: number;
    rule: 'high' | 'low' | 'base';
    ruleAr: string;
  }>;
  weekendDates: Array<{ date: string; label: string; weekdayAr: string }>;
  compare: Array<{
    roomTypeId: number;
    typeCode: string;
    typeNameAr: string;
    directBase: number;
    bookingRate: number | null;
    bookingNet: number | null;
    bookingUnconverted: { rate: number; currency: string } | null;
    airbnbRate: number | null;
    airbnbNet: number | null;
    airbnbUnconverted: { rate: number; currency: string } | null;
    bookingCommissionRate: number;
    airbnbCommissionRate: number;
    cheapestNet: 'direct' | 'booking' | 'airbnb' | null;
  }>;
  anomalies: Array<{
    kind: 'stay' | 'override' | 'pending';
    roomNumber: string;
    bookingNumber: string | null;
    requestNumber: string | null;
    nightlyRate: number;
    baseRate: number;
    deviationPct: number;
    severity: 'high' | 'medium';
    note: string;
  }>;
  notes: string[];
  unconvertedCurrencies: string[];
}

/**
 * Ask the Kelany assistant a question (Arabic). The server answers from
 * live system data only; it never invents numbers and refuses money
 * actions / out-of-permission questions with `refused: true`.
 */
export async function askAssistant(
  question: string,
  context?: AssistantContext | null,
  currentPage?: string,
  lastAnswer?: string
): Promise<AskAssistantResponse> {
  return apiFetch<AskAssistantResponse>('/api/assistant/ask', {
    method: 'POST',
    body: JSON.stringify({
      question: question.trim().slice(0, 500),
      context: context ?? null,
      currentPage,
      lastAnswer: lastAnswer ? lastAnswer.slice(0, 2000) : undefined
    })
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

/**
 * Open the assistant panel with a question pre-asked (wave 2, item 7).
 * Used by notification clicks (the morning briefing links to
 * '/assistant'): Layout listens for this event, opens the panel and
 * hands the question to it. The panel sends it once per nonce.
 */
export const ASSISTANT_OPEN_EVENT = 'kelany:open-assistant';

export function openAssistantWithQuestion(question: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(ASSISTANT_OPEN_EVENT, { detail: { question, nonce: Date.now() } })
  );
}

/** Role-scoped suggested questions from the server (manager: all;
    employee: only what his permissions answer). */
export async function getSuggestedQuestions(): Promise<{ roleCode: string; isManager: boolean; questions: string[] }> {
  return apiFetch('/api/assistant/suggested-questions');
}

/** صح/غلط feedback on an answer (+ optional correction / suggestion
    rating). A correction teaches only through governance: manager
    direct, employee proposal pending manager approval. */
export async function sendAssistantFeedback(input: {
  intent?: string;
  verdict: 'CORRECT' | 'WRONG' | 'SUGGESTION';
  rating?: number;
  correctionText?: string;
  question?: string;
  answer?: string;
}): Promise<{ ok: boolean; message: string; learnedStatus: string | null }> {
  return apiFetch('/api/assistant/feedback', {
    method: 'POST',
    body: JSON.stringify(input)
  });
}
