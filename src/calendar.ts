/** Dates and times on the walker's clock. Dates are YYYY-MM-DD strings, which
 * compare as dates; instants are ISO strings in UTC. */

const DAY = 86_400_000;
export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

const formats = new Map<string, Intl.DateTimeFormat>();

function format(timeZone: string): Intl.DateTimeFormat {
  let made = formats.get(timeZone);
  if (!made) {
    made = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    formats.set(timeZone, made);
  }
  return made;
}

/** An IANA name, not an offset such as +01:00, which has no clock changes. */
export function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z]/.test(name)) return false;
  try {
    format(name);
    return true;
  } catch {
    return false;
  }
}

/** What the clock in `timeZone` reads at `at`, to the minute, as if it were UTC. */
function clock(at: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const { type, value } of format(timeZone).formatToParts(at)) parts[type] = Number(value);
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
}

/** The date in `timeZone` at `at`. */
export function dateAt(at: string, timeZone: string): string {
  return new Date(clock(Date.parse(at), timeZone)).toISOString().slice(0, 10);
}

/** When the clock in `timeZone` reads `time` on `date`. A time that comes twice,
 * as clocks go back, is the first of the two. One that is skipped, as they go
 * forward, is as much later as they moved. */
export function instant(date: string, time: string, timeZone: string): string {
  const wanted = Date.parse(`${date}T${time}:00Z`);
  const candidates = [wanted - DAY, wanted + DAY].map((near) => wanted - (clock(near, timeZone) - near));
  const exact = candidates.filter((at) => clock(at, timeZone) === wanted);
  return new Date(exact.length > 0 ? Math.min(...exact) : Math.max(...candidates)).toISOString();
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
}
