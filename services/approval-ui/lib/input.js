// Validation for everything the dashboard forwards to the content factory.
//
// Each parser returns { ok: true, value } or { ok: false, error }, so a route can
// answer 400 with a sentence a person can act on. Nothing unvalidated is proxied.

const FACTORY_FORMATS = new Set(["REEL", "CAROUSEL", "STORY"]);
const AUTONOMY_LEVELS = new Set(["SILENT", "REVIEW", "DRAFT"]);
const CADENCES = new Set(["daily", "weekdays", "weekly"]);
const BRAND_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function inputError(error) {
  return { ok: false, error };
}

function cleanOptionalString(value, field, maxLength) {
  if (value == null || value === "") return { ok: true, value: undefined };
  if (typeof value !== "string") return inputError(`${field} must be a string`);
  const cleaned = value.trim();
  if (!cleaned) return { ok: true, value: undefined };
  if (cleaned.length > maxLength)
    return inputError(`${field} must be at most ${maxLength} characters`);
  return { ok: true, value: cleaned };
}

function cleanRequiredString(value, field, maxLength) {
  const result = cleanOptionalString(value, field, maxLength);
  if (!result.ok) return result;
  if (!result.value) return inputError(`${field} is required`);
  return result;
}

function parseInteger(value, field, fallback, min, max) {
  if (value == null || value === "") return { ok: true, value: fallback };
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "string" && !/^\d+$/.test(value.trim()))
  )
    return inputError(`${field} must be an integer from ${min} to ${max}`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return inputError(`${field} must be an integer from ${min} to ${max}`);
  }
  return { ok: true, value: parsed };
}

function parseIdempotencyKey(value) {
  if (value == null || value === "") return { ok: true, value: undefined };
  if (
    typeof value !== "string" ||
    value.length < 8 ||
    value.length > 128 ||
    !/^[A-Za-z0-9._:-]+$/.test(value)
  )
    return inputError("requestId/idempotency-key must be an 8-128 character token");
  return { ok: true, value };
}

function parseBrandId(value, field = "brandId", { optional = false } = {}) {
  if (optional && (value == null || value === "")) return { ok: true, value: undefined };
  if (typeof value !== "string") return inputError(`${field} is required`);
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > 64 || !BRAND_ID_PATTERN.test(cleaned)) {
    return inputError(`${field} must be 1-64 characters in lowercase kebab-case`);
  }
  return { ok: true, value: cleaned };
}

function parseGenerateInput(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return inputError("request body must be an object");
  }
  const topic = cleanOptionalString(raw.topic, "topic", 300);
  if (!topic.ok) return topic;
  const count = parseInteger(raw.count, "count", 1, 1, 10);
  if (!count.ok) return count;
  const requestId = parseIdempotencyKey(raw.requestId);
  if (!requestId.ok) return requestId;
  const brandId = parseBrandId(raw.brandId, "brandId", { optional: true });
  if (!brandId.ok) return brandId;

  let format;
  if (raw.format != null && raw.format !== "") {
    if (typeof raw.format !== "string" || !FACTORY_FORMATS.has(raw.format)) {
      return inputError("format must be REEL, CAROUSEL or STORY");
    }
    format = raw.format;
  }

  let autonomy;
  if (raw.autonomy != null && raw.autonomy !== "") {
    if (typeof raw.autonomy !== "string" || !AUTONOMY_LEVELS.has(raw.autonomy)) {
      return inputError("autonomy must be SILENT, REVIEW, or DRAFT");
    }
    autonomy = raw.autonomy;
  }

  return {
    ok: true,
    value: {
      topic: topic.value,
      format,
      count: count.value,
      autonomy,
      requestId: requestId.value,
      ...(brandId.value ? { brandId: brandId.value } : {}),
    },
  };
}

function parseSeriesInput(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return inputError("request body must be an object");
  }
  const name = cleanRequiredString(raw.name, "name", 100);
  if (!name.ok) return name;
  const pillar = cleanRequiredString(raw.pillar, "pillar", 80);
  if (!pillar.ok) return pillar;
  const requestId = parseIdempotencyKey(raw.requestId);
  if (!requestId.ok) return requestId;
  const brandId = parseBrandId(raw.brandId, "brandId", { optional: true });
  if (!brandId.ok) return brandId;
  if (typeof raw.cadence !== "string" || !CADENCES.has(raw.cadence)) {
    return inputError("cadence must be daily, weekdays, or weekly");
  }

  const suppliedPlan =
    raw.formatPlan == null || raw.formatPlan === ""
      ? ["REEL"]
      : Array.isArray(raw.formatPlan)
        ? raw.formatPlan
        : [raw.formatPlan];
  if (
    !suppliedPlan.length ||
    suppliedPlan.some((f) => typeof f !== "string" || !FACTORY_FORMATS.has(f))
  ) {
    return inputError("formatPlan must contain only REEL, CAROUSEL or STORY");
  }
  const formatPlan = [...new Set(suppliedPlan)];

  let autonomy;
  if (raw.autonomy != null && raw.autonomy !== "") {
    if (typeof raw.autonomy !== "string" || !AUTONOMY_LEVELS.has(raw.autonomy)) {
      return inputError("autonomy must be SILENT, REVIEW, or DRAFT");
    }
    autonomy = raw.autonomy;
  }

  let topicSource;
  let topicList;
  if (raw.topicSource === "list") {
    topicSource = "list";
    // The form ships one textarea, one topic per line.
    const rawLines = Array.isArray(raw.topicList)
      ? raw.topicList
      : String(raw.topicList ?? "").split(/\r?\n/);
    const seen = new Set();
    topicList = [];
    for (const line of rawLines) {
      if (typeof line !== "string") continue;
      const topic = line.trim().replace(/\s+/g, " ");
      if (!topic || topic.length > 200) continue;
      const key = topic.toLocaleLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      topicList.push(topic);
    }
    if (topicList.length === 0) {
      return inputError("add at least one topic when topic source is 'fixed list'");
    }
  }

  let postHourIST;
  if (raw.postHourIST != null && raw.postHourIST !== "") {
    const parsed = Number(raw.postHourIST);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) {
      return inputError("post hour must be a whole number from 0 to 23");
    }
    postHourIST = parsed;
  }

  let generationLeadMinutes;
  if (raw.generationLeadMinutes != null && raw.generationLeadMinutes !== "") {
    const parsed = Number(raw.generationLeadMinutes);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 1439) {
      return inputError("generation lead must be a whole number from 0 to 1439 minutes");
    }
    generationLeadMinutes = parsed;
  }

  return {
    ok: true,
    value: {
      name: name.value,
      pillar: pillar.value,
      cadence: raw.cadence,
      formatPlan,
      autonomy,
      topicSource,
      topicList,
      postHourIST,
      generationLeadMinutes,
      requestId: requestId.value,
      ...(brandId.value ? { brandId: brandId.value } : {}),
    },
  };
}

function parseFactoryId(value, field = "id") {
  if (typeof value !== "string") return inputError(`${field} is required`);
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > 200 || /[\u0000-\u001f/\\?#]/.test(cleaned)) {
    return inputError(`${field} is invalid`);
  }
  return { ok: true, value: cleaned };
}

function parsePaused(value) {
  if (value == null || value === "") return { ok: true, value: true };
  if (value === true || value === "true") return { ok: true, value: true };
  if (value === false || value === "false") return { ok: true, value: false };
  return inputError("paused must be true or false");
}

function parsePiecesLimit(value) {
  if (value == null || value === "") return { ok: true, value: 60 };
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    return inputError("limit must be a positive integer");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1)
    return inputError("limit must be a positive integer");
  return { ok: true, value: Math.min(parsed, 200) };
}

module.exports = {
  inputError,
  parseIdempotencyKey,
  parseBrandId,
  parseGenerateInput,
  parseSeriesInput,
  parseFactoryId,
  parsePaused,
  parsePiecesLimit,
};
