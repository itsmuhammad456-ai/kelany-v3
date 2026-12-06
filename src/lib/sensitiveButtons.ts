/**
 * Sensitive-button policy (GAP §8, program item 8 — Kelany 1's
 * hide-sensitive-buttons-by-default policies, adapted to v3).
 *
 * Pure helpers, no DOM — shared by the Settings page (editing), the
 * Approvals modal, the Accounting page and the Laundry page (gating).
 *
 * Rule (same on every button): the button shows ONLY when its switch
 * is ON *and* the user holds the underlying permission. A switch that
 * is off hides the button even from a manager/admin who holds the
 * permission. The switches are a display layer only — permissions,
 * SoD and audit are untouched and still enforced server-side.
 *
 * Button bindings (the sensitive buttons that exist in v3 today):
 * - showVoid → «عكس المعاملة» (Reverse) in the approval detail modal
 * - showHardDelete → «حذف نهائي» on a chart-of-accounts account
 * - showCorrectPaymentMethod → «تصحيح طريقة الدفع» in the approval
 *   detail modal
 * - showLaundryDelete → «حذف» on a laundry price-list service
 *   (v3 has no laundry-ORDER delete — orders are never deleted)
 */

export type SensitiveButtonPolicy = {
  showVoid: boolean;
  showHardDelete: boolean;
  showCorrectPaymentMethod: boolean;
  showLaundryDelete: boolean;
};

/** All switches off — the default, and the fallback while settings load. */
export const SENSITIVE_BUTTONS_OFF: SensitiveButtonPolicy = {
  showVoid: false,
  showHardDelete: false,
  showCorrectPaymentMethod: false,
  showLaundryDelete: false
};

/** Read the four switches out of a GET /api/settings `settings` map. */
export function policyFromSettings(settings: Record<string, string> | undefined | null): SensitiveButtonPolicy {
  const s = settings ?? {};
  return {
    showVoid: s.show_void_button === '1',
    showHardDelete: s.show_hard_delete_button === '1',
    showCorrectPaymentMethod: s.show_correct_payment_method_button === '1',
    showLaundryDelete: s.show_laundry_delete_button === '1'
  };
}

/** One button's visibility: switch ON and the permission held. */
export function showSensitiveButton(switchOn: boolean, hasPermission: boolean): boolean {
  return switchOn && hasPermission;
}
