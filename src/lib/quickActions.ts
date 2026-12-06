import type { RouteKey } from '../types';

// Quick actions on the home screen (program item 6, GAP §6): the four
// most repeated reception actions, one tap from the first screen. Each
// button opens the flow that already exists in v3 — the front-desk
// arrivals list (check-in), the booking wizard, the guests quick-add
// form, the rooms add-room popup — nothing is rebuilt here.
//
// Visibility rule: a button shows ONLY for a user who already holds
// the permission the action itself enforces (the same code the target
// page / server checks), so a button can never lead to a 403 page.
export type QuickActionKey = 'checkin' | 'new-booking' | 'new-guest' | 'new-room';

export interface QuickActionDef {
  key: QuickActionKey;
  /** Page the button navigates to (the action opens on arrival). */
  route: RouteKey;
  /** Permission gating the button — the action's own permission. */
  perm: string;
}

export const QUICK_ACTIONS: QuickActionDef[] = [
  { key: 'checkin', route: 'frontdesk', perm: 'frontdesk.operate' },
  { key: 'new-booking', route: 'reservations', perm: 'reservations.create' },
  { key: 'new-guest', route: 'guests', perm: 'guests.manage' },
  { key: 'new-room', route: 'rooms', perm: 'rooms.manage' }
];

/** The quick actions this user may see, in display order. */
export function visibleQuickActions(permissions: string[] | Set<string>): QuickActionDef[] {
  const perms = Array.isArray(permissions) ? new Set(permissions) : permissions;
  return QUICK_ACTIONS.filter((a) => perms.has(a.perm));
}
