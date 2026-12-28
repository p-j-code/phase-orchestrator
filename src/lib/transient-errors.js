// Transient external-failure classification (v0.14.44).
//
// "Transient" = the code is fine; the WORLD was broken — API rate limits,
// overload shedding, server errors, network drops, billing windows. These
// must not strand a job or pause a night: the job layer reschedules the same
// job after a cooldown, recursively, until the world recovers.
//
// Deliberately NOT transient: authentication/key errors (need a human),
// validator-gate failures, no-commit, plan/coverage validation, runner
// timeouts and stalls (those have their own reprompt/escalation flows and
// usually indicate phase size, not weather).

const TRANSIENT_RE = new RegExp([
  'rate.?limit',
  'session.?limit',
  'usage.?limit',
  'you.?ve.{0,12}(hit|reached).{0,20}limit',
  'max.?plan.{0,20}limit',
  'weekly.{0,24}(usage|rate|token|message)?.{0,12}limit',
  '(usage|rate|token|message).{0,24}weekly.{0,12}limit',
  'provider circuit (breaker )?open',
  'heavy-call lease lost',
  'overloaded',
  '\\b429\\b',
  '\\b529\\b',
  // 5xx needs adjacent HTTP/status context: a bare \b5\d\d\b matches "line 543"
  // or "phase 512" in a pause reason and loops wait-and-resume on a hard failure.
  '(?:http|status|code|error)[ :]{0,3}5\\d\\d\\b',
  'internal.?server.?error',
  'server.?error',
  'service.?unavailable',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  'socket hang ?up',
  'fetch failed',
  'network error',
  'connection (error|closed|refused|reset)',
  'temporarily unavailable',
  'quota.{0,20}exceeded',
  'credit balance',
  'billing window',
].join('|'), 'i');

const NON_TRANSIENT_RE = new RegExp([
  'authentication', 'invalid.?api.?key', 'unauthorized', '\\b401\\b', '\\b403\\b',
  'validator', 'no git commit', 'structural validation', 'coverage',
].join('|'), 'i');

// A provider quota/rate-limit is distinct from a generic network failure: a
// second LLM call cannot repair it and merely consumes more queue capacity.
const PROVIDER_RATE_LIMIT_RE = new RegExp([
  'rate.?limit', 'rate_limit_event', 'too many requests', '\\b429\\b',
  'session.?limit', 'usage.?limit',
  'you.?ve.{0,12}(hit|reached).{0,20}limit', 'max.?plan.{0,20}limit',
  'weekly.{0,24}(usage|rate|token|message)?.{0,12}limit',
  '(usage|rate|token|message).{0,24}weekly.{0,12}limit',
  'quota.{0,20}exceeded', 'credit balance', 'five[_ -]?hour',
  'provider circuit (breaker )?open',
].join('|'), 'i');

export function isTransientError(text) {
  if (!text) return false;
  const t = String(text);
  if (NON_TRANSIENT_RE.test(t)) return false;
  return TRANSIENT_RE.test(t);
}

export function isProviderRateLimitError(text) {
  return text ? PROVIDER_RATE_LIMIT_RE.test(String(text)) : false;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Only region names ("Europe/London") and UTC/GMT are trusted. Short codes are
// ambiguous, and Intl accepts some with the wrong meaning: it reads BST as
// Bangladesh and AST as Alaska.
const ZONE_NAME_RE = /^(?:UTC|GMT|[a-z_]+(?:\/[a-z0-9_+-]+)+)$/i;

/** Returns epoch ms → that zone's clock reading (as if it were UTC), or null for an unknown zone. */
function clockInZone(timeZone) {
  if (!ZONE_NAME_RE.test(timeZone)) return null;
  let format;
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
  } catch {
    return null; // Intl throws RangeError for a zone it does not know
  }
  return (ms) => {
    const p = Object.fromEntries(format.formatToParts(ms).map((part) => [part.type, Number(part.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };
}

/** The next moment after nowMs when the zone's clock shows hour:minute, or null for an unknown zone. */
function nextClockTime({ hour, minute, timeZone, nowMs }) {
  const clock = clockInZone(timeZone);
  if (!clock) return null;
  const today = new Date(clock(nowMs));
  // Two days ahead covers a time that a clock change skips tomorrow.
  for (let day = 0; day <= 2; day += 1) {
    const wanted = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day, hour, minute);
    // Try the UTC offset from a day before and a day after: they differ around
    // a clock change, and only a right one makes the clock show the wanted time.
    const matches = [wanted - DAY_MS, wanted + DAY_MS]
      .map((nearby) => wanted - (clock(nearby) - nearby))
      .filter((ms) => ms > nowMs && clock(ms) === wanted);
    if (matches.length) return Math.min(...matches);
  }
  return null;
}

/**
 * Parse Claude's prose reset time, such as "resets 6:30pm (America/New_York)",
 * as epoch milliseconds. A missing or unknown zone returns null: a guess can be
 * wrong by most of a day, while null makes callers wait their short fallback
 * cooldown and then ask the provider again.
 */
export function extractHumanResetAt(text, { nowMs = Date.now() } = {}) {
  if (!text) return null;
  const match = String(text).match(/\bresets?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^()]+)\)/i);
  if (!match) return null;
  const hour = (Number(match[1]) % 12) + (match[3].toLowerCase() === 'pm' ? 12 : 0);
  return nextClockTime({ hour, minute: Number(match[2] || 0), timeZone: match[4].trim(), nowMs });
}

/**
 * Extract the provider's advertised reset time as epoch milliseconds.
 * Claude currently emits either a JSON `resetsAt` Unix timestamp or prose such
 * as "resets 6:30pm (Asia/Calcutta)". Unknown formats deliberately return null
 * so the circuit breaker can apply its configured conservative cooldown.
 */
export function extractProviderResetAt(text, { nowMs = Date.now() } = {}) {
  if (!text) return null;
  const value = String(text);

  const jsonMatch = value.match(/["']?resetsAt["']?\s*[:=]\s*["']?(\d{10,13})/i);
  if (jsonMatch) {
    const raw = Number(jsonMatch[1]);
    const millis = raw < 10_000_000_000 ? raw * 1000 : raw;
    if (Number.isFinite(millis) && millis > nowMs) return millis;
  }

  return extractHumanResetAt(value, { nowMs });
}

/**
 * Show a reset time to a person, e.g. "3:00 PM (America/New_York)". Defaults to
 * the zone of the machine this runs on, which the TZ environment variable can
 * override, and always names the zone so a remote reader is not misled.
 */
export function formatResetTime(ms, { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone } = {}) {
  // Node reports undefined or "Etc/Unknown" when TZ is unusable, and runs in UTC.
  const zone = timeZone && timeZone !== 'Etc/Unknown' ? timeZone : 'UTC';
  const time = new Date(ms).toLocaleTimeString('en-US', {
    timeZone: zone, hour: 'numeric', minute: '2-digit', hour12: true,
  });
  return `${time} (${zone})`;
}
