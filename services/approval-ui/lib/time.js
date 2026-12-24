// Times on the dashboard are Indian Standard Time (UTC+5:30, no daylight saving),
// whatever timezone the server runs in.

const { inputError } = require("./input");

const IST_OFFSET_MS = 330 * 60 * 1000;
const IST_TIME_ZONE = "Asia/Kolkata";

function normalizeDailyTime(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseISTDateTime(dateValue, timeValue = "10:00") {
  if (typeof dateValue !== "string") return inputError("date must use YYYY-MM-DD");
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue.trim());
  const time = normalizeDailyTime(timeValue);
  if (!dateMatch || !time)
    return inputError("date/time must use valid YYYY-MM-DD and HH:MM values");
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const [hour, minute] = time.split(":").map(Number);
  const utcMs = Date.UTC(year, month - 1, day, hour, minute) - IST_OFFSET_MS;
  const ist = new Date(utcMs + IST_OFFSET_MS);
  if (
    ist.getUTCFullYear() !== year ||
    ist.getUTCMonth() + 1 !== month ||
    ist.getUTCDate() !== day ||
    ist.getUTCHours() !== hour ||
    ist.getUTCMinutes() !== minute
  )
    return inputError("date/time is not a real calendar value");
  return { ok: true, value: new Date(utcMs), time };
}

function istDateOf(value) {
  // en-CA formats as YYYY-MM-DD, which sorts and compares as a string.
  return new Date(value).toLocaleDateString("en-CA", { timeZone: IST_TIME_ZONE });
}

function currentISTDate() {
  return istDateOf(Date.now());
}

function currentISTTime() {
  return new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(11, 16);
}

// Short timestamp for the status timeline. Tolerates missing or malformed values.
function fmtIST(isoStr) {
  if (!isoStr) return "—";
  try {
    return new Date(isoStr).toLocaleString("en-IN", {
      timeZone: IST_TIME_ZONE,
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "—";
  }
}

// Content from a series is produced ahead of its posting slot and carries that
// slot as `post_at`. The dashboard label and the approval route both use this
// function so they always agree. A past or invalid value means "no slot", and the
// piece is approved for immediate posting.
function futurePostAt(metadata, nowMs = Date.now()) {
  if (!metadata || typeof metadata.post_at !== "string" || !metadata.post_at.trim()) return null;
  const date = new Date(metadata.post_at);
  if (!Number.isFinite(date.getTime()) || date.getTime() <= nowMs) return null;
  return {
    date,
    iso: date.toISOString(),
    label: date.toLocaleString("en-IN", {
      timeZone: IST_TIME_ZONE,
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }),
  };
}

module.exports = {
  IST_TIME_ZONE,
  currentISTDate,
  currentISTTime,
  fmtIST,
  futurePostAt,
  istDateOf,
  normalizeDailyTime,
  parseISTDateTime,
};
