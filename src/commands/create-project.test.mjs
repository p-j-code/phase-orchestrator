import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeGitUrl } from './create-project.js';

test('looksLikeGitUrl: accepts hosted remotes and a bare repo on this machine', () => {
  for (const url of ['https://github.com/me/app.git', 'git@github.com:me/app.git', 'ssh://git@host/app.git', 'file:///Users/me/app.git']) {
    assert.equal(looksLikeGitUrl(url), true, url);
  }
});

test('looksLikeGitUrl: still refuses plain text and incomplete file addresses', () => {
  for (const url of ['', null, 'todo-cli', 'file://', 'file://app.git']) assert.equal(looksLikeGitUrl(url), false, String(url));
});
