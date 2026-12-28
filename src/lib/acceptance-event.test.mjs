// A check that never finished must not show up as a pass.
//
// Real case this pins (the orchestrator building itself, phase 89): the
// acceptance check failed 1 of 9 criteria, a repair ran, and the re-check was
// cancelled after 38 seconds. No verdict existed, yet the run timeline said
// "acceptance pass · unmet: 0", because decideVerdict({}) finds no unmet
// criteria. The deferred path already guarded against this; the default gate
// path did not.
//
// No real `claude` subprocess is ever spawned.
// Run with: node --test src/lib/acceptance-event.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

process.env.DB_PATH = ':memory:';

const { acceptanceEvent } = await import('./verify-loop.js');
const { runAcceptanceGateLoop } = await import('./phase-runner.js');
const { spawnDetachedVerify } = await import('../auto-runner.js');
const { upsertProject, startAutoRun, listRunEvents } = await import('../state.js');

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CANCELLED = 'claude subprocess cancelled (signal: unknown)';
const FAIL = {
  status: 'fail',
  verdict: {
    verdict: 'fail',
    criteria: [
      { criterion: 'QA runs before the ready-for-qa transition', status: 'unmet' },
      { criterion: 'Report mode never blocks', status: 'met' },
    ],
    must_fix: ['Defer the status change until QA has run'],
  },
};
const PASS = { status: 'pass', verdict: { verdict: 'pass', criteria: [{ criterion: 'a', status: 'met' }] } };

function projectDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'aorch-acceptance-event-'));
  mkdirSync(path.join(dir, '.guide'), { recursive: true });
  return dir;
}

test('acceptanceEvent: only a real verdict can be a pass or a fail', () => {
  assert.deepEqual(acceptanceEvent(PASS), { kind: 'acceptance-pass', detail: { unmet: 0 } });
  assert.deepEqual(acceptanceEvent(FAIL), { kind: 'acceptance-fail', detail: { unmet: 1 } });
});

test('acceptanceEvent: cancelled, rate-limited and unreadable checks are inconclusive, with the reason', () => {
  for (const status of ['inconclusive', 'usage-limit']) {
    assert.deepEqual(
      acceptanceEvent({ status, verdict: null, errors: [CANCELLED] }),
      { kind: 'acceptance-inconclusive', detail: { reason: CANCELLED } },
    );
  }
  assert.equal(acceptanceEvent({}).kind, 'acceptance-inconclusive', 'an empty outcome is not a pass');
  assert.equal(
    acceptanceEvent({ status: 'inconclusive', verdict: PASS.verdict }).kind,
    'acceptance-inconclusive',
    'a stale passing verdict cannot upgrade an inconclusive check',
  );
});

test('acceptanceEvent: a skipped check says skipped, and no check says nothing', () => {
  assert.equal(acceptanceEvent({ status: 'skipped-trivial', verdict: null }).kind, 'acceptance-skipped');
  assert.equal(acceptanceEvent(null), null);
  assert.equal(acceptanceEvent(undefined), null);
});

test('phase 89 replay: fail → repair → re-check cancelled is recorded as not verified', async () => {
  const projDir = projectDir();
  const { outcome, verified, inconclusive } = await runAcceptanceGateLoop(
    {
      cfg: {
        model: 'claude-sonnet-5', models: { 'acceptance-check': 'claude-sonnet-5' },
        verify: { mode: 'gate', max_refine_attempts: 2, fail_open: true },
        tools: { allowed_default: ['Read'], permission_mode: 'acceptEdits' }, phases: {},
      },
      projectName: 'demo', projDir, workspaceDir: path.join(projDir, 'workspace'),
      phaseMeta: { n: 89, title: 'Wire runtime QA', acceptance_criteria: ['a', 'b'] }, fix: null,
      preSha: 'aaa1111', commitSha: 'bbb2222', nextPhase: 89, sessionId: 'dev-1',
      gateEvent: { phase: 89, phaseTitle: 'Wire runtime QA' }, gateLabel: 'Phase 89',
      devSystemPromptExtra: null, initialOutcome: FAIL,
    },
    {
      runClaude: async () => ({ session_id: 'dev-2', is_error: false, result: 'done' }),
      runValidatorGate: async () => ({ results: [], allPassed: true, hasFailures: false }),
      runAcceptanceCheck: async () => ({ status: 'inconclusive', verdict: null, errors: [CANCELLED] }),
      changedFilesSince: async () => ({ ok: true, files: ['src/auto-runner.js'] }),
      getHeadSha: async () => 'ccc3333',
    },
  );
  assert.equal(verified, false);
  assert.equal(inconclusive, true);
  assert.deepEqual(acceptanceEvent(outcome), { kind: 'acceptance-inconclusive', detail: { reason: CANCELLED } });
});

test('the deferred check writes the same honest row to run_events', async () => {
  upsertProject({ name: 'acceptance-event', tech_stack: 'node', total_phases: 1 });
  const runId = startAutoRun({ project: 'acceptance-event' });
  for (const outcome of [PASS, FAIL, { status: 'inconclusive', verdict: null, errors: [CANCELLED] }]) {
    // eslint-disable-next-line no-await-in-loop
    await spawnDetachedVerify(
      { cfg: { verify: { mode: 'report' } }, projectName: 'acceptance-event', projDir: projectDir(), workspaceDir: '/tmp/x', job: { phaseN: 1 }, runId },
      { runDetachedAcceptanceCheck: async () => outcome },
    ).promise;
  }
  const rows = listRunEvents(runId);
  assert.deepEqual(rows.map((r) => r.kind), ['acceptance-pass', 'acceptance-fail', 'acceptance-inconclusive']);
  assert.equal(JSON.parse(rows[2].detail).reason, CANCELLED);
});

test('no other source file decides what counts as an acceptance pass', () => {
  const files = readdirSync(SRC, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.js') && !f.startsWith('public'));
  const offenders = files.filter((f) => f !== path.join('lib', 'verify-loop.js')
    && /['"]acceptance-pass['"]/.test(readFileSync(path.join(SRC, f), 'utf-8')));
  assert.deepEqual(offenders, [], 'write acceptance events through acceptanceEvent()');
});

test('a phase that fails its gate is recorded before the error branch', () => {
  const src = readFileSync(path.join(SRC, 'auto-runner.js'), 'utf-8');
  const record = src.indexOf('recordAcceptanceEvent(runId, projectName, action.phaseN, result.verify_outcome)');
  const errorBranch = src.indexOf('if (result.is_error)', src.indexOf("'dev-failed' : 'dev-completed', { project: projectName, phase: action.phaseN }"));
  assert.ok(record > 0 && errorBranch > record);
});
