export const STATYX_BASE = "https://api.statyx.io/v1";
export const ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard";
export const ESPN_SUMMARY = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary";

export const MODEL_VERSION = "NBA Predict Experimental v1";
export const HOME_ADVANTAGE = 2.2;
export const PROBABILITY_SCALE = 11.5;

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

export function rows(body) {
  if (Array.isArray(body)) return body;

  for (const key of [
    "data",
    "events",
    "items",
    "results",
    "injuries",
    "games"
  ]) {
    if (Array.isArray(body?.[key])) return body[key];
  }

  return [];
}

export function aliasCode(value) {
  const aliases = {
    WSH: "WAS",
    BRK: "BKN",
    PHO: "PHX",
    GS: "GSW",
    NO: "NOP",
    SA: "SAS"
  };

  const code = String(value || "").toUpperCase();
  return aliases[code] || code;
}

export function addDays(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return date.toISOString().slice(0, 10);
}

export function germanDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);

  const get = type => parts.find(p => p.type === type)?.value;

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: Number(get("hour"))
  };
}

export function getTargetSlateDate(now = new Date()) {
  const p = germanDateParts(now);
  const today = `${p.year}-${p.month}-${p.day}`;

  return p.hour < 9 ? addDays(today, -1) : today;
}

export function easternDate(value) {
  if (!value) return null;

  const text = String(value);

  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return null;

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const get = type => parts.find(p => p.type === type)?.value;

  return `${get("year")}-${get("month")}-${get("day")}`;
}

export async function fetchJSON(url, headers = {}) {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      ...headers
    }
  });

  const raw = await response.text();
  let body;

  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { message: raw.slice(0, 400) };
  }

  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status}: ${
        body?.message ||
        body?.error ||
        "Datenquelle nicht erreichbar"
      }`
    );
  }

  return body;
}

export async function statyx(path, key) {
  return fetchJSON(`${STATYX_BASE}${path}`, {
    "x-api-key": key
  });
}

export async function cacheGet(env, key) {
  if (!env.NBA_CACHE) return null;

  try {
    const value = await env.NBA_CACHE.get(key);
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

export async function cachePut(env, key, value, ttl = 2592000) {
  if (!env.NBA_CACHE) return false;

  try {
    await env.NBA_CACHE.put(
      key,
      JSON.stringify(value),
      { expirationTtl: ttl }
    );

    return true;
  } catch {
    return false;
  }
}

export function scoreboardEvents(body) {
  if (Array.isArray(body?.events)) return body.events;
  return rows(body);
}
