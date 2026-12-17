// A Claude service on the scripted fake `claude` (test/fixtures/fake-claude.mjs), for the tests that go through `openClaudeService`
// and look at what pi gets: the turn's result, its events, the fake's log and the trace. The data folder is a scratch directory.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeContext, type AssistantMessageEvent, type Message, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { runCommand } from '../../src/command.ts';
import { dataPaths } from '../../src/env.ts';
import { claudeModel } from '../../src/models.ts';
import { openClaudeService, type ExtraUsageHooks } from '../../src/provider/provider.ts';
import type { ClaudeSettings, ExtraUsageMode } from '../../src/settings.ts';
import { scratch } from './scratch.ts';

export const FAKE = join(import.meta.dirname, 'fake-claude.mjs');
export const NOT_SIGNED_IN = 'Not signed in to Claude for pi-provider-claude. Run /claude-login to sign in with your Claude subscription.';

/** The settings the service reads: Claude Code context off, the trace on, and the Extra Usage mode given (strict by default). */
export const settings = (mode: ExtraUsageMode = 'strict'): ClaudeSettings => ({ claudeCodeContext: false, extraUsage: mode, webTools: true, contextWindow: '400k', trace: true });

/** One read-only tool, the one the scripts of the fake call. */
export const tools = [{ name: 'read_note', description: 'Read a note.', parameters: { type: 'object', properties: { name: { type: 'string' } } } }];
export const user = (text: string): Message => ({ role: 'user', content: text, timestamp: Date.now() });
export const text = (t: string) => ({ type: 'text', text: t });

/**
 * A service whose `claude` is the fake following `script`. `log()` is what the fake was given, `trace()` the trace of session
 * `s1`, and `logout()` runs `/claude-logout` as the extension does: after it the binary lookup says "not signed in".
 */
export function setup(script: unknown[], options: { mode?: ExtraUsageMode; extraUsage?: ExtraUsageHooks } = {}) {
  const root = scratch('ppc-service-');
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true });
  writeFileSync(join(paths.configDir, 'script.json'), JSON.stringify(script));
  // As the extension's: a turn that finds no sign-in says so before anything starts.
  let signedIn = true;
  const service = openClaudeService({ paths, binary: async () => { if (!signedIn) throw new Error(NOT_SIGNED_IN); return FAKE; }, settings: () => settings(options.mode), extraUsage: options.extraUsage });
  const logFile = join(paths.configDir, 'log.jsonl');
  const log = (): any[] => existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const traceFile = join(paths.data, 'trace', 's1.jsonl');
  const trace = (): any[] => existsSync(traceFile) ? readFileSync(traceFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const logout = async () => {
    signedIn = false;
    const owner = { print: async () => {}, ask: async () => null, confirm: async () => false };
    assert.equal(await runCommand('claude-logout', '', owner, paths), 0);
  };
  return { root, paths, service, log, trace, logout };
}
export type Env = ReturnType<typeof setup>;

/** One turn of session `s1`: pi's final message, the events it got, and how many of them ended the turn (there must be one). */
export async function turn(env: Env, messages: Message[], options: SimpleStreamOptions = {}, onEvent?: (event: AssistantMessageEvent) => void) {
  const stream = env.service.streamSimple(claudeModel('claude-haiku-5-5')!, normalizeContext({ systemPrompt: 'You are pi.', messages, tools }), { sessionId: 's1', ...options });
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) { events.push(event); onEvent?.(event); }
  return { msg: await stream.result(), events, kinds: events.map((e) => e.type), terminals: events.filter((e) => e.type === 'done' || e.type === 'error').length };
}

/** A turn that must be answered: a signal ends it after 8 seconds, and an abort is a failure of the test. */
export async function answer(env: Env, messages: Message[], options: SimpleStreamOptions = {}) {
  const result = await turn(env, messages, { signal: AbortSignal.timeout(8_000), ...options });
  assert.notEqual(result.msg.stopReason, 'aborted', 'the turn got no answer in time');
  return result;
}
