// A new workspace sits inside the orchestrator's own checkout. It must never be taken for that repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isGitRepo, runGit } from './git.js';

test('isGitRepo: an empty folder inside another repo is not a repo of its own', async (t) => {
  const outer = await fs.mkdtemp(path.join(os.tmpdir(), 'own-repo-'));
  t.after(() => fs.rm(outer, { recursive: true, force: true }));
  const inner = path.join(outer, 'projects', 'app', 'workspace');
  await fs.mkdir(inner, { recursive: true });
  assert.equal(await isGitRepo(inner), false);
  assert.ok((await runGit(outer, ['init', '-b', 'main'])).ok);
  assert.equal(await isGitRepo(outer), true);
  assert.equal(await isGitRepo(inner), false, 'the repo above it does not count');
  assert.ok((await runGit(inner, ['init', '-b', 'develop'])).ok);
  assert.equal(await isGitRepo(inner), true);
  assert.equal(await isGitRepo(path.join(outer, 'missing')), false);
});
