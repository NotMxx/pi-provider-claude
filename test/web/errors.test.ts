import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forModel } from '../../src/web/errors.ts';
import { ClaudeRunError } from '../../src/web/run.ts';

test('a timeout may be retried once; a limit with no reset time waits without a time; a cancel and other errors pass through', () => {
  const timeout = forModel(new ClaudeRunError('failed', 'Claude Code took too long'));
  assert.ok(timeout instanceof ClaudeRunError && timeout.kind === 'failed');
  assert.equal(timeout.message, 'Claude Code took too long. Temporary: this may work if retried once. If it fails again, do not retry this tool; continue without web results or tell the user.');
  const limit = forModel(new ClaudeRunError('limit', 'Claude Code exited with 1'));
  assert.equal((limit as Error).message, 'Claude Code hit a usage or rate limit (Claude Code exited with 1). Temporary, but when it clears is not known. Do not retry this tool now; continue without web results or tell the user.');
  const aborted = AbortSignal.abort();
  const cancelled = new ClaudeRunError('failed', 'cancelled');
  assert.equal(forModel(cancelled, aborted), cancelled);
  const input = new Error('claude_web_search needs a query');
  assert.equal(forModel(input), input);
});
