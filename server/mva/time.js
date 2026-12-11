export const TZ = 'America/Los_Angeles';

export function isoDatePT(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d);
}

export function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function windowEndingToday(days, now = new Date()) {
  const end = isoDatePT(now);
  return { start: addDays(end, -(days - 1)), end, days };
}

export function allWindows(now = new Date()) {
  return {
    complete: { start: addDays(isoDatePT(now), -3), end: addDays(isoDatePT(now), -1), days: 3 },
    d3: windowEndingToday(3, now),
    d5: windowEndingToday(5, now),
    d14: windowEndingToday(14, now),
    d30: windowEndingToday(30, now),
  };
}

export function pacificClock(now = new Date()) {
  const date = isoDatePT(now);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now);
  const [hour, minute] = time.split(':').map(Number);
  return { date, hour, minute, time };
}

// 07, 09, 11, 13, 15, 17, 19, 21, 23 local. Those hours are odd, so DST's
// missing 02:00 does not land on a slot.
export function slotFor(now = new Date()) {
  const clock = pacificClock(now);
  if (clock.hour < 7 || clock.hour > 23 || clock.hour % 2 === 0) return null;
  return `${clock.date}T${String(clock.hour).padStart(2, '0')}`;
}

export function inRefreshWindow(now = new Date()) {
  const { hour } = pacificClock(now);
  return hour >= 7 && hour <= 23;
}
