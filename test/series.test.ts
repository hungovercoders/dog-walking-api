import { describe, expect, it } from "vitest";
import { addDays, dateAt, instant, isTimeZone, weekdayOf } from "../src/calendar";
import { endsAt, horizon, missingWalks, pausesUntil, withPause, type Pattern } from "../src/series";

const LONDON = "Europe/London";
const weekly: Pattern = {
  weekdays: ["monday"],
  start_time: "09:00",
  time_zone: LONDON,
  start_date: "2027-03-22",
  end_date: null,
  pauses: [],
};
const NOW = "2027-03-01T12:00:00.000Z";

describe("the walker's clock", () => {
  it("keeps the same time when the clocks change", () => {
    expect(instant("2027-03-22", "09:00", LONDON)).toBe("2027-03-22T09:00:00.000Z");
    expect(instant("2027-03-29", "09:00", LONDON)).toBe("2027-03-29T08:00:00.000Z");
    expect(instant("2027-01-04", "09:00", "Pacific/Auckland")).toBe("2027-01-03T20:00:00.000Z");
    expect(instant("2027-01-04", "09:00", "America/Los_Angeles")).toBe("2027-01-04T17:00:00.000Z");
  });

  it("moves a time the clocks skip forward with them, and takes the first of one that comes twice", () => {
    expect(instant("2027-03-28", "01:30", LONDON)).toBe("2027-03-28T01:30:00.000Z");
    expect(instant("2027-10-31", "01:30", LONDON)).toBe("2027-10-31T00:30:00.000Z");
  });

  it("knows the date and the weekday there", () => {
    expect(dateAt("2027-01-03T20:00:00.000Z", "Pacific/Auckland")).toBe("2027-01-04");
    expect(weekdayOf("2027-01-04")).toBe("monday");
    expect(weekdayOf("2027-01-03")).toBe("sunday");
    expect(addDays("2028-02-28", 2)).toBe("2028-03-01");
  });

  it("accepts names of time zones only", () => {
    expect(["Europe/London", "UTC"].every(isTimeZone)).toBe(true);
    expect(["+01:00", "Europe/Nowhere", ""].some(isTimeZone)).toBe(false);
  });
});

describe("the walks of a series", () => {
  const dates = (series: Pattern, from: string, through: string, made: string[] = [], now = NOW) =>
    missingWalks(series, from, through, new Set(made), now).map((walk) => walk.occurrence_date);

  it("are made for 8 weeks from the later of today and the start", () => {
    expect(horizon(weekly, NOW)).toBe("2027-05-16");
    expect(horizon(weekly, "2027-04-05T00:30:00.000Z")).toBe("2027-05-30");
    expect(dates(weekly, weekly.start_date, horizon(weekly, NOW))).toHaveLength(8);
  });

  it("leave out days that have a walk, pauses, days past the end and times past", () => {
    const series = { ...weekly, end_date: "2027-04-19", pauses: [{ from: "2027-04-05", to: "2027-04-05" }] };
    expect(dates(series, "2027-01-01", "2027-06-01", ["2027-03-29"])).toEqual(["2027-03-22", "2027-04-12", "2027-04-19"]);
    expect(dates(series, "2027-01-01", "2027-06-01", [], "2027-04-12T08:00:00.000Z")).toEqual(["2027-04-19"]);
  });

  it("end when the last day does, on the walker's clock", () => {
    expect(endsAt("2027-04-19", LONDON)).toBe("2027-04-19T23:00:00.000Z");
    expect(endsAt(null, LONDON)).toBeNull();
  });
});

describe("pauses", () => {
  const april = { from: "2027-04-05", to: "2027-04-11" };

  it("join up when they touch, and stay in order", () => {
    expect(withPause([april], { from: "2027-04-12", to: "2027-04-13" })).toEqual([{ from: "2027-04-05", to: "2027-04-13" }]);
    expect(withPause([april], { from: "2027-03-01", to: "2027-03-02" })).toEqual([{ from: "2027-03-01", to: "2027-03-02" }, april]);
    expect(withPause([april], { from: "2027-04-06", to: "2027-04-07" })).toEqual([april]);
  });

  it("are cut short or dropped when the series is resumed", () => {
    expect(pausesUntil([april, { from: "2027-06-01", to: "2027-06-02" }], "2027-04-08")).toEqual([{ from: "2027-04-05", to: "2027-04-07" }]);
    expect(pausesUntil([april], "2027-04-05")).toEqual([]);
  });
});
