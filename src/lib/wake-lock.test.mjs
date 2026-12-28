// A stopped caffeinate reports its exit a moment later. By then a new one may be running, and the
// late report must not make the wake lock forget it: nothing would ever stop the new one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { preventSleep, allowSleep, releaseAll, wakeLockStatus } from './wake-lock.js';

const skip = process.platform === 'darwin' ? false : 'caffeinate is only used on macOS';

/** Pids of the caffeinate processes this test file started, and no others. */
function ownCaffeinates() {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,ucomm='], { encoding: 'utf-8' });
  return out.split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, ppid, name]) => Number(ppid) === process.pid && name === 'caffeinate')
    .map(([pid]) => Number(pid));
}

test('a late exit from the old caffeinate does not lose the new one', { skip }, async (t) => {
  // Leave nothing running, even when the test fails: a leftover also keeps Node from exiting.
  t.after(() => {
    releaseAll();
    for (const pid of ownCaffeinates()) process.kill(pid, 'SIGTERM');
  });

  preventSleep();
  allowSleep();
  preventSleep();
  await sleep(500);
  assert.equal(wakeLockStatus().active, true, 'the new caffeinate is still tracked');

  allowSleep();
  assert.equal(wakeLockStatus().active, false);
  for (let i = 0; i < 50 && ownCaffeinates().length > 0; i += 1) await sleep(100);
  assert.deepEqual(ownCaffeinates(), [], 'no caffeinate is left running');
});
