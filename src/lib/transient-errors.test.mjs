import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  isProviderRateLimitError, isTransientError, extractProviderResetAt, formatResetTime,
} = await import('./transient-errors.js');

// Regression for P2-4: a lost heavy-call lease must classify as TRANSIENT (so
// the job retries for a fresh lease) but NOT as a provider rate limit (which
// would make it wait for a provider reset instead of retrying promptly).
test('lost heavy-call lease is transient but not a provider rate limit', () => {
  const msg = 'provider heavy-call lease lost — slot reclaimed mid-call (signal: SIGTERM); retrying for a fresh lease';
  assert.equal(isTransientError(msg), true);
  assert.equal(isProviderRateLimitError(msg), false);
});

test('isProviderRateLimitError recognizes provider quota events but not ordinary network failures', () => {
  assert.equal(isProviderRateLimitError('rate_limit_event: resetsAt 1780000000'), true);
  assert.equal(isProviderRateLimitError('HTTP 429 too many requests'), true);
  assert.equal(isProviderRateLimitError('five_hour usage window reached'), true);
  assert.equal(isProviderRateLimitError("You've hit your session limit · resets 12:40am (Asia/Calcutta)"), true);
  assert.equal(isProviderRateLimitError('usage limit reached · resets 1pm'), true);
  assert.equal(isProviderRateLimitError("You've hit your limit · resets 1pm"), true);
  assert.equal(isProviderRateLimitError("You've reached your weekly limit"), true);
  assert.equal(isProviderRateLimitError('Provider circuit breaker open for anthropic/max_pooled'), true);
  assert.equal(isProviderRateLimitError('Paused: billing window exhausted'), false);
  assert.equal(isProviderRateLimitError('HTTP 529 overloaded'), false);
  assert.equal(isProviderRateLimitError('ETIMEDOUT while connecting to provider'), false);
});

test('extractProviderResetAt parses Unix and Asia/Calcutta human reset times', () => {
  const nowMs = Date.UTC(2026, 6, 16, 12, 0); // 17:30 India
  assert.equal(
    extractProviderResetAt('{"resetsAt": 1784217600}', { nowMs }),
    1784217600 * 1000,
  );
  assert.equal(
    extractProviderResetAt('usage limit · resets 6:30pm (Asia/Calcutta)', { nowMs }),
    Date.UTC(2026, 6, 16, 13, 0),
  );
  assert.equal(extractProviderResetAt('usage limit with no timestamp', { nowMs }), null);
});

test('extractProviderResetAt reads the reset time in the zone the message names', () => {
  const nowMs = Date.parse('2026-12-28T16:00:00Z');
  const cases = [
    ['resets 3pm (America/New_York)', '2026-12-28T20:00:00Z'],
    ['resets 6:30pm (Europe/London)', '2026-12-28T18:30:00Z'],
    ['resets 11pm (UTC)', '2026-12-28T23:00:00Z'],
    // 16:00Z is already 01:00 on the 29th in Tokyo, so "today" there is the 29th.
    ['resets 3am (Asia/Tokyo)', '2026-12-28T18:00:00Z'],
    // 10am has passed in New York, so this can only be tomorrow.
    ['resets 10am (America/New_York)', '2026-12-29T15:00:00Z'],
  ];
  for (const [text, expected] of cases) {
    assert.equal(extractProviderResetAt(`usage limit · ${text}`, { nowMs }), Date.parse(expected), text);
  }
});

test('extractProviderResetAt follows daylight saving in summer and winter', () => {
  const text = 'usage limit · resets 3pm (America/New_York)';
  assert.equal(
    extractProviderResetAt(text, { nowMs: Date.parse('2026-07-16T12:00:00Z') }),
    Date.parse('2026-07-16T19:00:00Z'), // summer, UTC-4
  );
  assert.equal(
    extractProviderResetAt(text, { nowMs: Date.parse('2026-12-28T12:00:00Z') }),
    Date.parse('2026-12-28T20:00:00Z'), // winter, UTC-5
  );
});

test('extractProviderResetAt stays exact when the clocks change before the reset', () => {
  // Clocks go forward at 07:00Z on 2026-03-08, so the wait is 23 hours, not 24.
  assert.equal(
    extractProviderResetAt('resets 3pm (America/New_York)', { nowMs: Date.parse('2026-03-07T20:00:00Z') }),
    Date.parse('2026-03-08T19:00:00Z'),
  );
  // Clocks go back at 06:00Z on 2026-11-01, so 1:30am happens twice: use the next one.
  const twice = 'resets 1:30am (America/New_York)';
  assert.equal(
    extractProviderResetAt(twice, { nowMs: Date.parse('2026-11-01T04:00:00Z') }),
    Date.parse('2026-11-01T05:30:00Z'),
  );
  assert.equal(
    extractProviderResetAt(twice, { nowMs: Date.parse('2026-11-01T05:45:00Z') }),
    Date.parse('2026-11-01T06:30:00Z'),
  );
});

test('extractProviderResetAt returns null for a zone it cannot trust', () => {
  const nowMs = Date.parse('2026-12-28T16:00:00Z');
  // Intl accepts BST and AST but reads them as Bangladesh and Alaska.
  for (const zone of ['Mars/Olympus_Mons', 'local time', 'BST', 'AST', 'PDT']) {
    assert.equal(extractProviderResetAt(`usage limit · resets 3pm (${zone})`, { nowMs }), null, zone);
  }
});

test('extractProviderResetAt returns null when no zone is given', () => {
  const nowMs = Date.parse('2026-12-28T16:00:00Z');
  assert.equal(extractProviderResetAt('usage limit reached · resets 3pm', { nowMs }), null);
  assert.equal(extractProviderResetAt('usage limit · resets 3pm. See (America/New_York)', { nowMs }), null);
});

test('formatResetTime names the zone and defaults to the zone of this machine', () => {
  const resetMs = Date.parse('2026-12-28T20:00:00Z');
  assert.match(formatResetTime(resetMs, { timeZone: 'America/New_York' }), /^3:00\sPM \(America\/New_York\)$/);
  assert.match(formatResetTime(resetMs, { timeZone: 'Asia/Calcutta' }), /^1:30\sAM \(Asia\/Calcutta\)$/);

  const savedTz = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Tokyo';
    assert.match(formatResetTime(resetMs), /^5:00\sAM \(Asia\/Tokyo\)$/);
    process.env.TZ = 'not-a-zone';
    assert.match(formatResetTime(resetMs), /^8:00\sPM \(UTC\)$/);
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  }
});
