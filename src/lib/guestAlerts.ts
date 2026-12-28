import { useSyncExternalStore } from 'react';
import { apiFetch } from './api';

/**
 * Guest-request alerts store — unreceived (NEW) portal requests for
 * this user's own department(s), behind the alert window, the sound
 * and the header counter. The server scopes by department; once any
 * colleague receives a request it leaves the list for everyone.
 */

export interface GuestAlert {
  id: number;
  type: string;
  isSos: boolean;
  department: string;
  titleAr: string;
  titleEn: string;
  details: string;
  roomNumber: string;
  createdAt: string;
}

interface GuestAlertsState {
  alerts: GuestAlert[];
  count: number;
  sosCount: number;
  loaded: boolean;
}

let state: GuestAlertsState = { alerts: [], count: 0, sosCount: 0, loaded: false };
const listeners = new Set<() => void>();

function setState(next: GuestAlertsState) {
  state = next;
  for (const l of listeners) l();
}

export const guestAlertsStore = {
  getSnapshot(): GuestAlertsState {
    return state;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  async resync(): Promise<void> {
    try {
      const data = await apiFetch<{ alerts: GuestAlert[]; count: number; sosCount: number }>(
        '/api/guest-portal/alerts'
      );
      setState({
        alerts: data.alerts || [],
        count: data.count ?? (data.alerts || []).length,
        sosCount: data.sosCount ?? 0,
        loaded: true
      });
    } catch {
      // Keep last good state; a failed poll never blanks the counter.
    }
  },
  removeLocal(id: number): void {
    const alerts = state.alerts.filter((a) => a.id !== id);
    setState({
      alerts,
      count: alerts.length,
      sosCount: alerts.filter((a) => a.isSos).length,
      loaded: state.loaded
    });
  }
};

export function useGuestAlerts(): GuestAlertsState {
  return useSyncExternalStore(guestAlertsStore.subscribe, guestAlertsStore.getSnapshot);
}
