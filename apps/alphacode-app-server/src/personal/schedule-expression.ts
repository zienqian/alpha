const minIntervalMinutes = 5;
const maxIntervalMinutes = 7 * 24 * 60;
const calendarCycleYears = 400;
const dayMs = 86_400_000;

const weekdayAliases: Readonly<Record<string, number>> = Object.freeze({
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
});

const weekdayCanonical = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

export type ParsedScheduleKind = "interval" | "daily" | "weekdays" | "weekends" | "weekly" | "cron";

export type ParsedSchedule =
  | {
      readonly ok: true;
      readonly kind: "interval";
      readonly canonical: string;
      readonly intervalMinutes: number;
    }
  | {
      readonly ok: true;
      readonly kind: "daily" | "weekdays" | "weekends" | "weekly";
      readonly canonical: string;
      readonly hour: number;
      readonly minute: number;
      readonly weekdays: ReadonlySet<number>;
    }
  | {
      readonly ok: true;
      readonly kind: "cron";
      readonly canonical: string;
      readonly minutes: ReadonlySet<number>;
      readonly hours: ReadonlySet<number>;
      readonly daysOfMonth: ReadonlySet<number>;
      readonly months: ReadonlySet<number>;
      readonly daysOfWeek: ReadonlySet<number>;
      readonly domWildcard: boolean;
      readonly dowWildcard: boolean;
    };

export type ParseScheduleResult = ParsedSchedule | { readonly ok: false; readonly error: string };

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function parseTimeOfDay(raw: string): { hour: number; minute: number } | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return undefined;
  }
  return { hour, minute };
}

function parseCronToken(token: string, min: number, max: number, isDow: boolean): number | undefined {
  const lower = token.toLowerCase();
  if (isDow && Object.hasOwn(weekdayAliases, lower)) {
    return weekdayAliases[lower];
  }
  if (!/^\d+$/.test(token)) return undefined;
  const num = Number(token);
  if (!Number.isInteger(num) || num < min || num > max) return undefined;
  return num;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  isDow = false,
): { values: Set<number>; wildcard: boolean } | undefined {
  const values = new Set<number>();
  const trimmed = field.trim();
  if (!trimmed) return undefined;
  const wildcard = trimmed.startsWith("*");

  for (const rawPart of trimmed.split(",")) {
    const part = rawPart.trim();
    if (!part) return undefined;
    const stepParts = part.split("/");
    if (stepParts.length > 2) return undefined;

    let step = 1;
    if (stepParts.length === 2) {
      const stepStr = stepParts[1] ?? "";
      if (!/^\d+$/.test(stepStr)) return undefined;
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) return undefined;
    }

    const base = stepParts[0] ?? "";
    if (base === "*") {
      for (let v = min; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v);
      }
      continue;
    }

    if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2) return undefined;
      const rawStart = rangeParts[0] ?? "";
      const rawEnd = rangeParts[1] ?? "";
      const start = parseCronToken(rawStart, min, max, isDow);
      const end = parseCronToken(rawEnd, min, max, isDow);
      if (start === undefined || end === undefined || end < start) return undefined;
      for (let v = start; v <= end; v += step) {
        values.add(isDow && v === 7 ? 0 : v);
      }
      continue;
    }

    const single = parseCronToken(base, min, max, isDow);
    if (single === undefined) return undefined;
    if (stepParts.length === 2) {
      for (let v = single; v <= max; v += step) {
        values.add(isDow && v === 7 ? 0 : v);
      }
    } else {
      values.add(isDow && single === 7 ? 0 : single);
    }
  }

  return values.size > 0 ? { values, wildcard } : undefined;
}

export interface ParseScheduleOptions {
  readonly minIntervalMinutes?: number;
}

export function parseScheduleExpression(raw: string, options?: ParseScheduleOptions): ParseScheduleResult {
  const effectiveMinInterval = options?.minIntervalMinutes ?? minIntervalMinutes;
  const normalized = raw.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 120) {
    return { ok: false, error: "Schedule expression is empty or too long." };
  }

  const lower = normalized.toLowerCase();

  if (lower === "hourly") {
    return { ok: true, kind: "interval", canonical: "every 1h", intervalMinutes: 60 };
  }

  const intervalMatch = /^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/.exec(lower);
  if (intervalMatch?.[1] && intervalMatch[2]) {
    const amount = Number(intervalMatch[1]);
    const isHour = intervalMatch[2].startsWith("h");
    const minutes = isHour ? amount * 60 : amount;
    if (!Number.isFinite(minutes) || minutes < effectiveMinInterval || minutes > maxIntervalMinutes) {
      return {
        ok: false,
        error: `Interval must be between ${effectiveMinInterval}m and ${maxIntervalMinutes / 60}h.`,
      };
    }
    const canonical = isHour ? `every ${amount}h` : `every ${amount}m`;
    return { ok: true, kind: "interval", canonical, intervalMinutes: minutes };
  }

  const dailyMatch = /^daily\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (dailyMatch?.[1]) {
    const time = parseTimeOfDay(dailyMatch[1]);
    if (!time) return { ok: false, error: "Invalid time of day (expected HH:MM, 00:00–23:59)." };
    return {
      ok: true,
      kind: "daily",
      canonical: `daily ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([0, 1, 2, 3, 4, 5, 6]),
    };
  }

  const weekdaysMatch = /^weekdays\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (weekdaysMatch?.[1]) {
    const time = parseTimeOfDay(weekdaysMatch[1]);
    if (!time) return { ok: false, error: "Invalid time of day (expected HH:MM, 00:00–23:59)." };
    return {
      ok: true,
      kind: "weekdays",
      canonical: `weekdays ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([1, 2, 3, 4, 5]),
    };
  }

  const weekendsMatch = /^weekends\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (weekendsMatch?.[1]) {
    const time = parseTimeOfDay(weekendsMatch[1]);
    if (!time) return { ok: false, error: "Invalid time of day (expected HH:MM, 00:00–23:59)." };
    return {
      ok: true,
      kind: "weekends",
      canonical: `weekends ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([0, 6]),
    };
  }

  const weeklyMatch = /^weekly\s+([a-z]+)\s+(\d{1,2}:\d{2})$/.exec(lower);
  if (weeklyMatch?.[1] && weeklyMatch[2]) {
    const dow = weekdayAliases[weeklyMatch[1]];
    const time = parseTimeOfDay(weeklyMatch[2]);
    if (dow === undefined || !time) {
      return { ok: false, error: "Expected weekly <mon..sun> HH:MM (for example: weekly mon 09:00)." };
    }
    return {
      ok: true,
      kind: "weekly",
      canonical: `weekly ${weekdayCanonical[dow]} ${pad2(time.hour)}:${pad2(time.minute)}`,
      hour: time.hour,
      minute: time.minute,
      weekdays: new Set([dow]),
    };
  }

  const cronFields = normalized.split(" ");
  if (cronFields.length === 5) {
    const [minField = "", hourField = "", domField = "", monthField = "", dowField = ""] = cronFields;
    const minutes = parseCronField(minField, 0, 59, false);
    const hours = parseCronField(hourField, 0, 23, false);
    const daysOfMonth = parseCronField(domField, 1, 31, false);
    const months = parseCronField(monthField, 1, 12, false);
    const daysOfWeek = parseCronField(dowField, 0, 7, true);
    if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) {
      return { ok: false, error: "Invalid 5-field cron expression." };
    }
    const parsed: CronSchedule = {
      ok: true,
      kind: "cron",
      canonical: lower,
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: daysOfWeek.values,
      domWildcard: daysOfMonth.wildcard,
      dowWildcard: daysOfWeek.wildcard,
    };
    const error = validateCronCalendar(parsed, effectiveMinInterval);
    return error ? { ok: false, error } : parsed;
  }

  return {
    ok: false,
    error: "Use daily HH:MM, weekdays HH:MM, weekly <day> HH:MM, every <N>m/h, or 5-field cron.",
  };
}

type CronSchedule = Extract<ParsedSchedule, { kind: "cron" }>;

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

// UTC is only used for civil-date arithmetic, independent of DST and local
// midnight transitions. Actual execution times are constructed in server time.
function civilDate(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function dayMatches(parsed: CronSchedule, day: number, weekday: number): boolean {
  const dom = parsed.daysOfMonth.has(day);
  const dow = parsed.daysOfWeek.has(weekday);
  // Vixie-style star fields (including */n) use intersection; two restricted
  // fields use union. Keep the original syntax flags, not just expanded sets.
  return parsed.domWildcard || parsed.dowWildcard ? dom && dow : dom || dow;
}

function* matchingDays(parsed: CronSchedule, firstYear: number, lastYear: number, firstMonth = 1, firstDay = 1) {
  const months = [...parsed.months].sort((a, b) => a - b);
  for (let year = firstYear; year <= Math.min(lastYear, 275760); year++) {
    for (const month of months) {
      if (year === firstYear && month < firstMonth) continue;
      const start = year === firstYear && month === firstMonth ? firstDay : 1;
      for (let day = start; day <= daysInMonth(year, month); day++) {
        const date = civilDate(year, month, day);
        if (Number.isFinite(date.getTime()) && dayMatches(parsed, day, date.getUTCDay())) {
          yield { year, month, day, epochDay: date.getTime() / dayMs };
        }
      }
    }
  }
}

function timesOfDay(parsed: CronSchedule): number[] {
  return [...parsed.hours].flatMap(hour => [...parsed.minutes].map(minute => hour * 60 + minute))
    .sort((a, b) => a - b);
}

// Cache only validation outcomes: callers can never mutate cached field sets.
// Bound it because expressions come from API requests and model tool calls.
const calendarValidation = new Map<string, string | null>();
function validateCronCalendar(parsed: CronSchedule, minGapMinutes: number = minIntervalMinutes): string | undefined {
  const cacheKey = `${minGapMinutes}:${parsed.canonical}`;
  const cached = calendarValidation.get(cacheKey);
  if (cached !== undefined) return cached ?? undefined;
  const error = checkCronCalendar(parsed, minGapMinutes);
  if (calendarValidation.size >= 256) {
    const oldest = calendarValidation.keys().next().value;
    if (oldest !== undefined) calendarValidation.delete(oldest);
  }
  calendarValidation.set(cacheKey, error ?? null);
  return error;
}

function checkCronCalendar(parsed: CronSchedule, minGapMinutes: number): string | undefined {
  const times = timesOfDay(parsed);
  const tooFrequent = `Scheduled occurrences must be at least ${minGapMinutes} minutes apart.`;
  let previousTime: number | undefined;
  for (const time of times) {
    if (previousTime !== undefined && time - previousTime < minGapMinutes) return tooFrequent;
    previousTime = time;
  }
  const first = times[0] ?? 0;
  const last = times.at(-1) ?? 0;
  const checkAdjacentDays = 1440 + first - last < minGapMinutes;
  let previousDay: number | undefined;
  // Gregorian dates and weekdays repeat every 400 years. Include the first
  // date of the next cycle to validate a short gap across the cycle boundary.
  const endDay = civilDate(2400, 1, 1).getTime() / dayMs;
  for (const date of matchingDays(parsed, 2000, 2400)) {
    if (date.epochDay > endDay) break;
    if (!checkAdjacentDays) return undefined;
    if (previousDay !== undefined && date.epochDay - previousDay === 1) return tooFrequent;
    previousDay = date.epochDay;
  }
  return previousDay === undefined ? "Schedule has no matching calendar date." : undefined;
}

export function computeNextRunAt(raw: string, from: Date = new Date(), options?: ParseScheduleOptions): string | undefined {
  if (!Number.isFinite(from.getTime())) return undefined;
  const parsed = parseScheduleExpression(raw, options);
  if (!parsed.ok) return undefined;

  if (parsed.kind === "interval") {
    const next = new Date(from.getTime() + parsed.intervalMinutes * 60_000);
    return Number.isFinite(next.getTime()) ? next.toISOString() : undefined;
  }

  const calendar: CronSchedule = parsed.kind === "cron" ? parsed : {
    ok: true, kind: "cron", canonical: parsed.canonical,
    minutes: new Set([parsed.minute]), hours: new Set([parsed.hour]),
    daysOfMonth: new Set(Array.from({ length: 31 }, (_, i) => i + 1)),
    months: new Set(Array.from({ length: 12 }, (_, i) => i + 1)),
    daysOfWeek: parsed.weekdays, domWildcard: true, dowWildcard: false,
  };
  const times = timesOfDay(calendar);
  const year = from.getFullYear();
  for (const date of matchingDays(calendar, year, year + calendarCycleYears, from.getMonth() + 1, from.getDate())) {
    for (const time of times) {
      const hour = Math.floor(time / 60);
      const minute = time % 60;
      const candidate = new Date(0);
      candidate.setFullYear(date.year, date.month - 1, date.day);
      candidate.setHours(hour, minute, 0, 0);
      // Reject normalized nonexistent wall times. On a fall-back fold Date
      // chooses the first occurrence, so each wall-clock slot runs at most once.
      if (candidate.getFullYear() !== date.year || candidate.getMonth() !== date.month - 1
        || candidate.getDate() !== date.day || candidate.getHours() !== hour || candidate.getMinutes() !== minute) continue;
      if (candidate.getTime() > from.getTime()) return candidate.toISOString();
    }
  }
  return undefined;
}
