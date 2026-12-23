/** What a series asks of its walks. Pure: routes/series.ts reads and writes. */
import { addDays, dateAt, instant, weekdayOf, type Weekday } from "./calendar";

/** How many days of walks are kept made: 8 weeks, the first day included. */
export const DAYS_AHEAD = 56;

export type Pause = { from: string; to: string };

export type Pattern = {
  weekdays: Weekday[];
  start_time: string;
  time_zone: string;
  start_date: string;
  end_date: string | null;
  pauses: Pause[];
};

/** A walk of the series as far as the plan needs it. */
export type SeriesWalk = {
  walk_id: string;
  scheduled_at: string;
  /** The day of the series it was made for; null once the series dropped it. */
  occurrence_date: string | null;
  status: string;
  changed_alone: boolean;
};

/** The last day walks should be made for by `now`. */
export function horizon(series: Pick<Pattern, "start_date" | "time_zone">, now: string): string {
  const today = dateAt(now, series.time_zone);
  return addDays(today > series.start_date ? today : series.start_date, DAYS_AHEAD - 1);
}

/** The instant from which the series is over; null when it has no end. */
export function endsAt(endDate: string | null, timeZone: string): string | null {
  return endDate === null ? null : instant(addDays(endDate, 1), "00:00", timeZone);
}

function paused(pauses: Pause[], date: string): boolean {
  return pauses.some((p) => p.from <= date && date <= p.to);
}

/** The walks to make for `from` to `through` that are not in `made` and still to come. */
export function missingWalks(
  series: Pattern,
  from: string,
  through: string,
  made: ReadonlySet<string>,
  now: string,
): { occurrence_date: string; scheduled_at: string }[] {
  const missing = [];
  const last = series.end_date !== null && series.end_date < through ? series.end_date : through;
  for (let date = from > series.start_date ? from : series.start_date; date <= last; date = addDays(date, 1)) {
    if (made.has(date) || !series.weekdays.includes(weekdayOf(date)) || paused(series.pauses, date)) continue;
    const scheduled_at = instant(date, series.start_time, series.time_zone);
    if (scheduled_at > now) missing.push({ occurrence_date: date, scheduled_at });
  }
  return missing;
}

/** The walks still scheduled for `from` to `to`, wherever they were moved from. */
export function scheduledBetween<W extends SeriesWalk>(walks: W[], timeZone: string, from: string, to: string | null): W[] {
  return walks.filter((walk) => {
    if (walk.status !== "scheduled") return false;
    const date = dateAt(walk.scheduled_at, timeZone);
    return date >= from && (to === null || date <= to);
  });
}

/** The scheduled walks that follow the series, for its days from `from` on. */
export function followers<W extends SeriesWalk>(walks: W[], from: string): (W & { occurrence_date: string })[] {
  return walks.filter(
    (walk): walk is W & { occurrence_date: string } =>
      walk.status === "scheduled" && !walk.changed_alone && walk.occurrence_date !== null && walk.occurrence_date >= from,
  );
}

/** `pauses` with one more: in order, overlapping and adjoining ones as one. */
export function withPause(pauses: Pause[], added: Pause): Pause[] {
  const merged: Pause[] = [];
  for (const pause of [...pauses, added].sort((a, b) => a.from.localeCompare(b.from))) {
    const last = merged.at(-1);
    if (last && pause.from <= addDays(last.to, 1)) {
      if (pause.to > last.to) last.to = pause.to;
    } else merged.push({ ...pause });
  }
  return merged;
}

/** `pauses` with nothing from `date` on. */
export function pausesUntil(pauses: Pause[], date: string): Pause[] {
  return pauses.filter((p) => p.from < date).map((p) => ({ from: p.from, to: p.to < date ? p.to : addDays(date, -1) }));
}
