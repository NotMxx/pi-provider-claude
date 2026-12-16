// S2 (odd/tasks/pi-compat.md): the load-time check of the pi APIs the extension uses. A pi that lacks one gets one clear
// message (the minimum pi, its own version when known, the missing names, how to update) and nothing registered; a
// supported pi loads exactly as before.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as piAi from '@earendil-works/pi-ai';
import { createExtension } from '../src/extension.ts';
import { registerIdleCompaction } from '../src/idle-compaction.ts';
import { dataPaths } from '../src/env.ts';
import { MIN_PI_VERSION, missingContextApis, missingPiApis, PI_AI_VALUES, PI_METHODS, piTooOldMessage } from '../src/pi-check.ts';
import { scratch } from './fixtures/scratch.ts';

/** A pi API with every method the extension calls on `pi`, recording what is registered. */
function fakePi(without: string[] = []) {
  const registered: string[] = [];
  const pi: Record<string, unknown> = {};
  for (const name of PI_METHODS) {
    pi[name] = (...args: unknown[]) => {
      const first = args[0] as { name?: string } | string | undefined;
      registered.push(`${name}(${typeof first === 'string' ? first : first?.name ?? ''})`);
      return [];
    };
  }
  for (const name of without) delete pi[name];
  return { pi, registered };
}

// Not a Gentle Shell subagent: idle compaction is off in one.
delete process.env.GENTLE_PI_AGENTS_CHILD;

const ISSUES = 'https://github.com/NotMxx/pi-provider-claude/issues';

test('a pi with every API the extension uses has nothing missing', () => {
  assert.deepEqual(missingPiApis(piAi, fakePi().pi), []);
});

test('the pi-ai values and the pi methods the extension needs are the ones it calls', () => {
  assert.deepEqual([...PI_AI_VALUES].sort(), ['calculateCost', 'createAssistantMessageEventStream', 'createProvider', 'getCurrentSystemPrompt', 'getCurrentTools', 'parseStreamingJson', 'renderSystemMessageUpdate']);
  assert.deepEqual([...PI_METHODS].sort(), ['getActiveTools', 'on', 'registerCommand', 'registerProvider', 'registerTool', 'setActiveTools']);
});

test('a missing pi-ai value is named, whatever else is present', () => {
  assert.deepEqual(missingPiApis({ ...piAi, createProvider: undefined }, fakePi().pi), ['pi-ai createProvider']);
  assert.deepEqual(missingPiApis({ ...piAi, createProvider: 'not a function' }, fakePi().pi), ['pi-ai createProvider']);
});

test('a missing pi method is named', () => {
  assert.deepEqual(missingPiApis(piAi, fakePi(['getActiveTools']).pi), ['pi.getActiveTools']);
});

test('a pi-ai without renderSystemMessageUpdate is reported at load, by name', () => {
  assert.deepEqual(missingPiApis({ ...piAi, renderSystemMessageUpdate: undefined }, fakePi().pi), ['pi-ai renderSystemMessageUpdate']);
});

test('several missing APIs are all named, pi-ai values first', () => {
  assert.deepEqual(missingPiApis({ ...piAi, getCurrentTools: undefined, createProvider: undefined }, fakePi(['setActiveTools', 'registerTool']).pi),
    ['pi-ai createProvider', 'pi-ai getCurrentTools', 'pi.registerTool', 'pi.setActiveTools']);
});

test('the minimum pi is the floor the manifest declares, read from one constant', () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.equal(MIN_PI_VERSION, '0.99.1');
  assert.equal(manifest.peerDependencies['@earendil-works/pi-coding-agent'], `>=${MIN_PI_VERSION}`);
});

test('the message names the minimum pi, the version, the missing APIs and how to update', () => {
  assert.equal(piTooOldMessage(['pi-ai createProvider', 'pi.registerTool'], '0.50.1'),
    'pi-provider-claude needs a newer pi and was not loaded. Your pi (version 0.50.1) lacks pi-ai createProvider and pi.registerTool; ' +
    'pi 0.99.1 or later is supported. Update pi with `pi update` (or `gentle-shell update`) and start it again. ' +
    `If pi is already the newest release, report it at ${ISSUES}.`);
});

test('the message says so when pi does not tell its version, and names one missing API alone', () => {
  assert.equal(piTooOldMessage(['pi.getActiveTools'], undefined),
    'pi-provider-claude needs a newer pi and was not loaded. Your pi (version unknown) lacks pi.getActiveTools; ' +
    'pi 0.99.1 or later is supported. Update pi with `pi update` (or `gentle-shell update`) and start it again. ' +
    `If pi is already the newest release, report it at ${ISSUES}.`);
});

test('loading the extension in a pi that lacks an API registers nothing and fails with the message', async () => {
  const { pi, registered } = fakePi(['registerTool']);
  const load = createExtension({ paths: dataPaths(scratch('ppc-check-')), gentleConfigHome: null, piVersion: async () => '0.80.0' })(pi as never) as Promise<void>;
  assert.ok(load instanceof Promise);
  await assert.rejects(load, { message: piTooOldMessage(['pi.registerTool'], '0.80.0') });
  assert.deepEqual(registered, []);
});

test('a pi-ai that lacks a value fails the same way, before anything is registered', async () => {
  const { pi, registered } = fakePi();
  const load = createExtension({ paths: dataPaths(scratch('ppc-check-')), gentleConfigHome: null, piAiApis: { ...piAi, calculateCost: undefined }, piVersion: async () => undefined })(pi as never) as Promise<void>;
  await assert.rejects(load, { message: piTooOldMessage(['pi-ai calculateCost'], undefined) });
  assert.deepEqual(registered, []);
});

test('a version lookup that fails is the same as an unknown version', async () => {
  const { pi } = fakePi(['on']);
  const load = createExtension({ paths: dataPaths(scratch('ppc-check-')), gentleConfigHome: null, piVersion: async () => { throw new Error('no module'); } })(pi as never) as Promise<void>;
  await assert.rejects(load, { message: piTooOldMessage(['pi.on'], undefined) });
});

test('a pi with every API loads as before: synchronously, the provider, the two tools and the commands registered', () => {
  const { pi, registered } = fakePi();
  const result = createExtension({ paths: dataPaths(scratch('ppc-check-')), gentleConfigHome: null })(pi as never);
  assert.equal(result, undefined);
  assert.equal(registered.filter((r) => r.startsWith('registerProvider(')).length, 1);
  assert.ok(registered.includes('registerTool(claude_web_search)') && registered.includes('registerTool(claude_web_fetch)'));
  assert.ok(registered.includes('registerCommand(claude-login)'));
});

test('a complete pi gets exactly the registrations the extension made before the check existed, in order', () => {
  // Every property of this pi is a recording function, so a call to anything the check does not list is seen too.
  const calls: string[] = [];
  let handlers = 0;
  const pi = new Proxy({}, {
    get: (_target, method) => (...args: unknown[]) => {
      if (method === 'on') { handlers++; return; }
      const first = args[0] as { name?: string } | string;
      calls.push(`${String(method)}(${typeof first === 'string' ? first : first.name ?? ''})`);
      return [];
    },
  });
  assert.equal(createExtension({ paths: dataPaths(scratch('ppc-check-')), gentleConfigHome: null })(pi as never), undefined);
  assert.deepEqual(calls, [
    'registerProvider(Claude (subscription, through Claude Code))',
    'registerTool(claude_web_search)',
    'registerTool(claude_web_fetch)',
    'registerCommand(claude-login)',
    'registerCommand(claude-logout)',
    'registerCommand(claude-status)',
    'registerCommand(claude-settings)',
    'registerCommand(claude-trace)',
  ]);
  assert.equal(handlers, 17); // 9 in extension.ts (2 for the usage source), 8 in idle-compaction.ts
});

test('the context members idle compaction calls are listed when a pi lacks them', () => {
  const ctx = { isIdle: () => true, compact: () => {}, getContextUsage: () => undefined, sessionManager: { getBranch: () => [] } };
  assert.deepEqual(missingContextApis(ctx), []);
  assert.deepEqual(missingContextApis({ ...ctx, isIdle: undefined }), ['ctx.isIdle']);
  assert.deepEqual(missingContextApis({ ...ctx, compact: undefined, sessionManager: {} }), ['ctx.compact', 'ctx.sessionManager.getBranch']);
  assert.deepEqual(missingContextApis({ ...ctx, getContextUsage: undefined, sessionManager: undefined }), ['ctx.getContextUsage', 'ctx.sessionManager.getBranch']);
});

/** Idle compaction's handlers on a recording pi, and a UI context that may lack members. */
function idle(ctxMembers: Record<string, unknown>) {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const notified: [string, string][] = [];
  registerIdleCompaction({ on: (event: string, handler: never) => handlers.set(event, handler) } as never, {
    settings: () => ({ idleCompaction: '200k' }) as never, service: () => undefined, trace: () => { throw new Error('no trace'); },
  });
  const ctx = { hasUI: true, model: { provider: 'claude-subscription', id: 'm' }, ui: { notify: (m: string, l: string) => notified.push([m, l]) }, ...ctxMembers };
  return { agentEnd: () => handlers.get('agent_end')!({}, ctx), notified };
}

test('idle compaction in a pi without ctx.isIdle is off with one warning, not an error', async () => {
  const { agentEnd, notified } = idle({ compact: () => {}, getContextUsage: () => ({ tokens: 300_000 }), sessionManager: { getSessionId: () => 's', getBranch: () => [] } });
  await agentEnd();
  await agentEnd();
  assert.deepEqual(notified, [['pi-provider-claude: idle compaction is off because this pi has no ctx.isIdle. Update pi with `pi update` (or `gentle-shell update`) to use it; everything else works.', 'warning']]);
});

test('idle compaction in a complete pi says nothing', async () => {
  const { agentEnd, notified } = idle({ isIdle: () => true, compact: () => {}, getContextUsage: () => ({ tokens: 100 }), sessionManager: { getSessionId: () => 's', getBranch: () => [] } });
  await agentEnd();
  assert.deepEqual(notified, []);
});
