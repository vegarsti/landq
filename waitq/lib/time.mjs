// Parse flexible waitq schedules into UTC Date objects.
// Supports:
//   - Relative: "+30m", "+6h", "+2d", "+1h30m", "30m", "6h"
//   - ISO 8601: "2026-12-15T10:30Z", "2026-12-15T10:30:00+01:00"
//   - Time-of-day UTC: "10:30Z" (next occurrence of 10:30 UTC)
//   - "tomorrow HH:MMZ" or "tomorrow HH:MM" (local if no Z)

const DURATION_PART_RE = /(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)/gi;
const DURATION_FULL_RE = /^\+?(?:\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|day|days))+$/i;
const UTC_TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?Z$/i;
const TOMORROW_TIME_RE = /^tomorrow(?:\s+|@|T)(\d{1,2}):(\d{2})(?::(\d{2}))?(Z)?$/i;

const UNIT_MS = {
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

export function parseDurationMs(input) {
  const trimmed = String(input ?? "").trim();
  if (!DURATION_FULL_RE.test(trimmed)) return null;
  let total = 0;
  for (const match of trimmed.matchAll(DURATION_PART_RE)) {
    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    total += value * UNIT_MS[unit];
  }
  return total > 0 ? total : null;
}

export function parseWhen(input, now = new Date()) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) {
    throw new Error("Missing schedule time (e.g. now, +6h, 10:30Z, 2026-12-15T10:30Z)");
  }

  if (trimmed.toLowerCase() === "now") {
    return new Date(now.getTime());
  }

  const durationMs = parseDurationMs(trimmed);
  if (durationMs !== null) {
    return new Date(now.getTime() + durationMs);
  }

  const utcMatch = UTC_TIME_RE.exec(trimmed);
  if (utcMatch) {
    const hour = Number(utcMatch[1]);
    const min = Number(utcMatch[2]);
    const sec = Number(utcMatch[3] ?? 0);
    if (hour > 23 || min > 59 || sec > 59) {
      throw new Error(`Invalid UTC time: ${trimmed}`);
    }
    const candidate = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, min, sec),
    );
    if (candidate.getTime() <= now.getTime()) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
    return candidate;
  }

  const tomorrowMatch = TOMORROW_TIME_RE.exec(trimmed);
  if (tomorrowMatch) {
    const hour = Number(tomorrowMatch[1]);
    const min = Number(tomorrowMatch[2]);
    const sec = Number(tomorrowMatch[3] ?? 0);
    const isUtc = Boolean(tomorrowMatch[4]);
    if (hour > 23 || min > 59 || sec > 59) {
      throw new Error(`Invalid time: ${trimmed}`);
    }
    if (isUtc) {
      return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, hour, min, sec),
      );
    }
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hour, min, sec);
  }

  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return new Date(parsed);
  }

  throw new Error(
    `Could not parse time "${trimmed}". Use +6h, 10:30Z, "tomorrow 10:30Z", or an ISO timestamp.`,
  );
}

export function formatRelativeTime(isoString, now = new Date()) {
  const target = Date.parse(isoString);
  if (!Number.isFinite(target)) return isoString;
  const diffMs = target - now.getTime();
  const abs = Math.abs(diffMs);
  const sign = diffMs >= 0 ? "in " : "";
  const suffix = diffMs < 0 ? " ago" : "";

  if (abs < 60_000) return diffMs >= 0 ? "due now" : "just now";
  const mins = Math.round(abs / 60_000);
  if (mins < 60) return `${sign}${mins}m${suffix}`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 48) {
    return remMins > 0 ? `${sign}${hours}h${remMins}m${suffix}` : `${sign}${hours}h${suffix}`;
  }
  const days = Math.round(hours / 24);
  return `${sign}${days}d${suffix}`;
}
