/**
 * Time-of-day / day-of-week gating.
 *
 * A schedule is:
 *   {
 *     enabled: boolean,
 *     days: number[],                       // 0 = Sunday ... 6 = Saturday
 *     windows: [{ start: "07:30", end: "22:00" }]
 *   }
 *
 * Windows where `end` is earlier than `start` wrap past midnight. In that case
 * the *day* check applies to the day the window started on, so a Friday
 * "22:00 - 02:00" window stays active into Saturday morning.
 */

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MINUTES_PER_DAY = 24 * 60;

/** Parse "HH:MM" into minutes past midnight, or `null` when malformed. */
export function parseTimeOfDay(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;

  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;

  return hours * 60 + minutes;
}

/** Inverse of `parseTimeOfDay`. */
export function formatTimeOfDay(minutes) {
  const wrapped = ((Math.round(minutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hh = String(Math.floor(wrapped / 60)).padStart(2, '0');
  const mm = String(wrapped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function minutesOfDay(date) {
  return date.getHours() * 60 + date.getMinutes();
}

/**
 * Is `date` (interpreted in the runtime's local timezone) inside the schedule?
 * A disabled schedule, or one with no windows, is always "on" — the schedule is
 * a restriction, and an empty restriction restricts nothing.
 */
export function isWithinSchedule(schedule, date = new Date()) {
  if (!schedule || schedule.enabled === false) return true;

  const windows = Array.isArray(schedule.windows) ? schedule.windows : [];
  if (windows.length === 0) return true;

  const days = Array.isArray(schedule.days) && schedule.days.length > 0
    ? schedule.days
    : [0, 1, 2, 3, 4, 5, 6];

  const today = date.getDay();
  const yesterday = (today + 6) % 7;
  const nowMinutes = minutesOfDay(date);

  for (const window of windows) {
    const start = parseTimeOfDay(window?.start);
    const end = parseTimeOfDay(window?.end);
    if (start === null || end === null) continue;

    if (start === end) {
      // Degenerate window: treat as the full day.
      if (days.includes(today)) return true;
      continue;
    }

    if (start < end) {
      if (days.includes(today) && nowMinutes >= start && nowMinutes < end) return true;
    } else {
      // Wraps midnight: the evening half belongs to today, the small hours to
      // the window that opened yesterday.
      if (days.includes(today) && nowMinutes >= start) return true;
      if (days.includes(yesterday) && nowMinutes < end) return true;
    }
  }

  return false;
}

/**
 * When does the schedule next allow notifications, starting from `date`?
 * Returns a `Date`, or `null` if it is already active or never opens.
 * Resolution is one minute, searched over the next week.
 */
export function nextScheduleOpening(schedule, date = new Date()) {
  if (isWithinSchedule(schedule, date)) return null;

  const cursor = new Date(date.getTime());
  cursor.setSeconds(0, 0);

  for (let i = 0; i < MINUTES_PER_DAY * 7; i += 1) {
    cursor.setMinutes(cursor.getMinutes() + 1);
    if (isWithinSchedule(schedule, cursor)) return new Date(cursor.getTime());
  }
  return null;
}

/** Compact human summary, e.g. "Mon–Fri, 07:00–09:00 and 17:00–20:00". */
export function describeSchedule(schedule) {
  if (!schedule || schedule.enabled === false) return 'Any time';

  const windows = (schedule.windows ?? [])
    .filter((w) => parseTimeOfDay(w?.start) !== null && parseTimeOfDay(w?.end) !== null)
    .map((w) => `${w.start}–${w.end}`);
  if (windows.length === 0) return 'Any time';

  const days = Array.isArray(schedule.days) ? [...schedule.days].sort((a, b) => a - b) : [];
  const dayLabel =
    days.length === 0 || days.length === 7
      ? 'Every day'
      : describeDayRun(days);

  const windowLabel =
    windows.length === 1
      ? windows[0]
      : `${windows.slice(0, -1).join(', ')} and ${windows[windows.length - 1]}`;

  return `${dayLabel}, ${windowLabel}`;
}

function describeDayRun(days) {
  const isRun = days.every((day, i) => i === 0 || day === days[i - 1] + 1);
  if (isRun && days.length > 2) {
    return `${DAY_NAMES[days[0]]}–${DAY_NAMES[days[days.length - 1]]}`;
  }
  return days.map((day) => DAY_NAMES[day]).join(', ');
}
