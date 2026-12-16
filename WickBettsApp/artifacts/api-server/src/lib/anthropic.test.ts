import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetClaudeBreaker, assertClaudeAvailable, CLAUDE_BREAKER, claudePause, noteClaudeFailure } from "./anthropic.js";

test("out of credit pauses every Claude call for 30 minutes, once", () => {
  _resetClaudeBreaker();
  const now = Date.UTC(2026, 11, 16, 12);
  assert.equal(noteClaudeFailure(400, "Your credit balance is too low to access the Anthropic API.", null, now), true);
  assert.equal(noteClaudeFailure(400, "Your credit balance is too low to access the Anthropic API.", null, now + 1000), false, "already paused: no second alert");
  // The repeat failure extends the pause from its own time.
  assert.equal(claudePause(now)!.until, now + 1000 + CLAUDE_BREAKER.accountPauseMs);
  assert.throws(() => assertClaudeAvailable(now + 60_000), /Claude paused until/);
  assert.doesNotThrow(() => assertClaudeAvailable(now + 1000 + CLAUDE_BREAKER.accountPauseMs + 1));
});

test("rate limits pause briefly (honouring retry-after); ordinary errors don't pause", () => {
  _resetClaudeBreaker();
  const now = Date.UTC(2026, 11, 16, 12);
  assert.equal(noteClaudeFailure(400, "max_tokens: too large", null, now), false);
  assert.equal(noteClaudeFailure(500, "internal", null, now), false);
  assert.equal(claudePause(now), null);
  noteClaudeFailure(429, "rate limited", 90, now);
  assert.equal(claudePause(now)!.until, now + 90_000);
  _resetClaudeBreaker();
  noteClaudeFailure(529, "overloaded", null, now);
  assert.equal(claudePause(now)!.until, now + CLAUDE_BREAKER.busyPauseMs);
  _resetClaudeBreaker();
  noteClaudeFailure(401, "invalid x-api-key", null, now);
  assert.equal(claudePause(now)!.until, now + CLAUDE_BREAKER.accountPauseMs);
});
