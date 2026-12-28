import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.DB_PATH = ':memory:';
process.env.ORCHESTRATOR_ROLE = 'mac';
process.env.ORCHESTRATOR_HOST_ID = 'mac';
process.env.ORCHESTRATOR_SKIP_TRUST = '1';

const { createChatThread } = await import('../state.js');
const { resolve: resolveConfig } = await import('../config-resolver.js');
const {
  providerCircuitStatus, resetProviderCircuit,
} = await import('../lib/provider-circuit-breaker.js');
const { sendChatMessage, __chatTestHooks } = await import('./chat-engine.js');

const saved = { TZ: process.env.TZ, CLAUDE_BIN: process.env.CLAUDE_BIN };

afterEach(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetProviderCircuit(await resolveConfig({ project: null, task: 'chat' }));
});

// Neither UTC nor Tokyo has daylight saving, so this holds all year round.
test('chat shows the reset time in the zone of this machine, not always IST', { timeout: 20000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-usage-limit-'));
  const fakeClaude = path.join(dir, 'fake-claude.mjs');
  await fs.writeFile(fakeClaude, [
    '#!/usr/bin/env node',
    "console.log(JSON.stringify({ type:'result', subtype:'error_during_execution', is_error:true, result:'usage limit reached · resets 3pm (UTC)', session_id:'s', total_cost_usd:0, usage:{input_tokens:1,output_tokens:1} }));",
    'process.exitCode = 1;',
  ].join('\n'));
  await fs.chmod(fakeClaude, 0o755);
  process.env.CLAUDE_BIN = fakeClaude;
  process.env.TZ = 'Asia/Tokyo';

  try {
    const threadId = Number(createChatThread({ title: 'limit' }));

    const rejected = await sendChatMessage({ threadId, message: 'hello' });
    assert.equal(rejected.rate_limited, true);
    assert.match(rejected.reply, /chat resumes after 12:00\sAM \(Asia\/Tokyo\)\./);

    // The rejection opened the breaker, so the next turn stops before any spawn.
    // It stays closed until a safety buffer after the reset, hence 12:01.
    const cfg = await resolveConfig({ project: null, task: 'chat' });
    assert.equal(providerCircuitStatus(cfg).open, true);
    const blocked = await sendChatMessage({ threadId, message: 'again' });
    assert.equal(blocked.rate_limited, true);
    assert.match(blocked.reply, /chat is paused until 12:01\sAM \(Asia\/Tokyo\)\./);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a pause message shows its reset time in the zone of this machine', () => {
  process.env.TZ = 'Asia/Tokyo';
  const resetSeconds = Date.parse('2026-12-28T15:00:00Z') / 1000;
  assert.match(
    __chatTestHooks.formatPauseMessage(`Paused: billing window exhausted. {"resetsAt": ${resetSeconds}}`),
    /^Paused: billing window exhausted\. Resets at 12:00\sAM \(Asia\/Tokyo\) — /,
  );
});
