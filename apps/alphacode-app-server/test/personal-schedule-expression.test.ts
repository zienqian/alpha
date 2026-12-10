import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { computeNextRunAt, parseScheduleExpression } from "../src/personal/scheduler";

const local = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  new Date(year, month - 1, day, hour, minute);

function inTimezone(zone: string, cases: Array<[string, string]>): Array<string | null> {
  const modulePath = fileURLToPath(new URL("../src/personal/schedule-expression.ts", import.meta.url));
  const script = `import { computeNextRunAt } from ${JSON.stringify(modulePath)};
    console.log(JSON.stringify(${JSON.stringify(cases)}.map(([expression, from]) => computeNextRunAt(expression, new Date(from)))));`;
  const child = Bun.spawnSync([process.execPath, "--eval", script], {
    env: { ...process.env, TZ: zone }, stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
  expect(child.stderr.toString()).toBe("");
  expect(child.exitCode).toBe(0);
  return JSON.parse(child.stdout.toString()) as Array<string | null>;
}

test("calendar schedules skip nonexistent DST times and share natural/cron semantics", () => {
  expect(inTimezone("America/New_York", [
    ["daily 02:30", "2026-03-08T00:00:00-05:00"],
    ["30 2 * * *", "2026-03-08T00:00:00-05:00"],
    ["every 2h", "2026-03-08T01:30:00-05:00"],
  ])).toEqual(["2026-03-09T06:30:00.000Z", "2026-03-09T06:30:00.000Z", "2026-03-08T08:30:00.000Z"]);
});

test("fall-back chooses the first wall-clock slot once, including calls during the repeated hour", () => {
  expect(inTimezone("America/New_York", [
    ["daily 01:30", "2026-11-01T00:00:00-04:00"],
    ["30 1 * * *", "2026-11-01T01:30:00-04:00"],
    ["30 1 * * *", "2026-11-01T01:15:00-05:00"],
    ["*/5 * * * *", "2026-11-01T01:55:00-04:00"],
  ])).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-02T06:30:00.000Z", "2026-11-02T06:30:00.000Z", "2026-11-01T07:00:00.000Z"]);
});

test("half-hour clock transitions and a skipped civil day do not normalize into false matches", () => {
  expect(inTimezone("Australia/Lord_Howe", [
    ["daily 02:15", "2026-10-04T00:00:00+10:30"],
    ["15 2 * * *", "2026-10-04T00:00:00+10:30"],
  ])).toEqual(["2026-10-04T15:15:00.000Z", "2026-10-04T15:15:00.000Z"]);
  expect(inTimezone("Pacific/Apia", [
    ["daily 09:00", "2011-12-29T10:00:00-10:00"],
    ["0 9 30 12 *", "2011-12-29T10:00:00-10:00"],
  ])).toEqual(["2011-12-30T19:00:00.000Z", "2012-12-29T19:00:00.000Z"]);
});

test("leap-day schedules survive multi-year gaps and non-leap centuries", () => {
  expect(computeNextRunAt("0 9 29 2 *", local(2026, 12, 10))).toBe(local(2028, 2, 29, 9).toISOString());
  expect(computeNextRunAt("0 9 29 2 *", local(2096, 2, 29, 9))).toBe(local(2104, 2, 29, 9).toISOString());
  // Sunday-only leap days can have a 40-year gap around a non-leap century.
  expect(computeNextRunAt("0 9 29 2 */7", local(2088, 2, 29, 9))).toBe(local(2128, 2, 29, 9).toISOString());
});

test("impossible dates are rejected while day-of-week alternatives remain reachable", () => {
  for (const expression of ["0 9 31 4 *", "0 9 30,31 2 *", "0 9 31 2,4,6,9,11 *"]) {
    expect(parseScheduleExpression(expression).ok).toBe(false);
    expect(computeNextRunAt(expression, local(2026, 1, 1))).toBeUndefined();
  }
  expect(parseScheduleExpression("0 9 31 2 mon").ok).toBe(true);
  expect(computeNextRunAt("0 9 31 2 mon", local(2026, 1, 1))).toBe(local(2026, 2, 2, 9).toISOString());
});

test("cron enforces the five-minute floor including hour and day rollover", () => {
  for (const expression of ["* * * * *", "*/2 * * * *", "0,4 9 * * *", "*/7 * * * *", "0,59 0,23 * * *", "0,59 0,23 31,1 * *", "0,59 0,23 29,1 2,3 *"]) {
    expect(parseScheduleExpression(expression).ok).toBe(false);
  }
  // A short circular gap does not matter when the matching days are not adjacent.
  for (const expression of ["*/5 * * * *", "0,59 0,23 * * mon", "0,59 0,23 1 * *", "*/7 9 * * *"]) {
    expect(parseScheduleExpression(expression).ok).toBe(true);
  }
});

test("star-prefixed day fields combine their actual matches with weekday restrictions", () => {
  expect(computeNextRunAt("0 9 */1 * mon", local(2026, 12, 10))).toBe(local(2026, 12, 14, 9).toISOString());
  expect(computeNextRunAt("0 9 */2 * mon", local(2026, 12, 10))).toBe(local(2026, 12, 21, 9).toISOString());
  expect(computeNextRunAt("0 9 13 * */2", local(2026, 12, 1))).toBe(local(2026, 12, 13, 9).toISOString());
});

test("Sunday 7 retains its numeric meaning until range and step expansion", () => {
  const base = local(2026, 12, 7);
  for (const dow of ["7", "7-7", "7/1", "sun"]) {
    expect(computeNextRunAt(`0 9 * * ${dow}`, base)).toBe(local(2026, 12, 13, 9).toISOString());
  }
  expect(parseScheduleExpression("0 9 * * 7-1").ok).toBe(false);
});

test("invalid reference dates and overflowing intervals return no occurrence", () => {
  for (const expression of ["every 30m", "daily 09:00", "0 9 * * *"]) {
    expect(computeNextRunAt(expression, new Date(NaN))).toBeUndefined();
    expect(computeNextRunAt(expression, new Date(8.64e15))).toBeUndefined();
  }
});

test("next occurrence is strict, ordered and agrees with a minute-by-minute calendar oracle", () => {
  const examples: Array<{ expression: string; matches: (date: Date) => boolean }> = [
    { expression: "*/5 * * * *", matches: d => d.getMinutes() % 5 === 0 },
    { expression: "5,35 8-18 * * 1-5", matches: d => [5, 35].includes(d.getMinutes()) && d.getHours() >= 8 && d.getHours() <= 18 && d.getDay() >= 1 && d.getDay() <= 5 },
    { expression: "15 9 13 * fri", matches: d => d.getMinutes() === 15 && d.getHours() === 9 && (d.getDate() === 13 || d.getDay() === 5) },
    { expression: "0 9 */2 * mon", matches: d => d.getMinutes() === 0 && d.getHours() === 9 && d.getDate() % 2 === 1 && d.getDay() === 1 },
    { expression: "0 0 1 * *", matches: d => d.getMinutes() === 0 && d.getHours() === 0 && d.getDate() === 1 },
  ];
  for (const { expression, matches } of examples) {
    let from = local(2026, 12, 10, 8, 15);
    for (let occurrence = 0; occurrence < 12; occurrence++) {
      const cursor = new Date(Math.floor(from.getTime() / 60_000) * 60_000 + 60_000);
      const deadline = cursor.getTime() + 40 * 86_400_000;
      while (!matches(cursor) && cursor.getTime() < deadline) cursor.setTime(cursor.getTime() + 60_000);
      expect(cursor.getTime()).toBeLessThan(deadline);
      expect(computeNextRunAt(expression, from)).toBe(cursor.toISOString());
      from = cursor;
    }
  }
});
