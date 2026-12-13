const STORE_TIMEZONE = 'Africa/Lagos';

// "HH:mm" in the store's timezone, regardless of what timezone the server runs in.
function currentTime(now: Date): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: STORE_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);
}

export function isWithinStoreHours(openTime: string, closeTime: string, now = new Date()): boolean {
  const nowTime = currentTime(now);
  return nowTime >= openTime && nowTime < closeTime;
}

// Africa/Lagos is UTC+1 all year (no DST).
const STORE_UTC_OFFSET_MS = 60 * 60 * 1000;

/** Midnight at the start of the current store-local day, as a UTC instant. */
export function startOfStoreDay(now = new Date()): Date {
  const local = new Date(now.getTime() + STORE_UTC_OFFSET_MS);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - STORE_UTC_OFFSET_MS);
}
