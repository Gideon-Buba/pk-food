import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ApiResponse, AppSettings } from '../types';

const DAY = 24 * 60;

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Minutes since midnight at the canteen, whatever timezone the phone is in. */
function canteenMinutes(now: Date): number {
  return toMinutes(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now),
  );
}

/** "08:00" → "8 AM", "08:30" → "8:30 AM" */
export function formatTime(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** What to tell someone while the server says we're closed. */
export function nextOpening(
  { openTime, closeTime }: Pick<AppSettings, 'openTime' | 'closeTime'>,
  now = new Date(),
): { title: string; opens: string; wait: string } {
  const current = canteenMinutes(now);
  const open = toMinutes(openTime);

  // Opening time has just passed and the next check with the server is moments away.
  if (current >= open && current < toMinutes(closeTime)) return { title: 'Almost open', opens: 'Opening now', wait: '' };

  const later = current < open;
  const minutes = later ? open - current : open - current + DAY;
  const hours = Math.floor(minutes / 60);
  const parts = [hours && `${hours} hr`, minutes % 60 && `${minutes % 60} min`].filter(Boolean);
  return {
    title: later ? 'Not open yet' : 'Closed for today',
    opens: `Opens ${later ? 'today' : 'tomorrow'} at ${formatTime(openTime)}`,
    wait: `in ${parts.join(' ')}`,
  };
}

// The last known answer is kept on the device, so the menu opens in the right
// state instead of jumping a moment later when the fresh one arrives.
const SAVED = 'pk_food_settings';

function readSaved(): AppSettings | null {
  try {
    return JSON.parse(localStorage.getItem(SAVED) ?? 'null') as AppSettings | null;
  } catch {
    return null;
  }
}

let lastSettings: AppSettings | null = readSaved();

/** Canteen settings, kept fresh so the app opens and closes by itself. Null until first loaded. */
export function useSettings(): AppSettings | null {
  const [settings, setSettings] = useState(lastSettings);

  useEffect(() => {
    const load = () => {
      api
        .get<ApiResponse<AppSettings>>('/settings')
        .then(({ data }) => {
          lastSettings = data.data;
          setSettings(data.data);
          localStorage.setItem(SAVED, JSON.stringify(data.data));
        })
        .catch(() => undefined);
    };
    // Phones pause timers in the background, so check again on the way back.
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };

    load();
    const id = setInterval(load, 60_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return settings;
}
