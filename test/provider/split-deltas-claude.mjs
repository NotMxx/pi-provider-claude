#!/usr/bin/env node
// The stand-in Claude Code (test/fixtures/fake-claude.mjs) behind a filter that cuts each tool call's `input_json_delta` into many
// small pieces, as the API streams a large write or edit: the fake itself sends a call's arguments in two. The cut is read from
// `split.json` in CLAUDE_CONFIG_DIR (`{ size, gapMs }`): pieces of `size` characters, `gapMs` apart. Everything else passes through.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const { size = 64, gapMs = 0 } = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'split.json'), 'utf8'));
const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs'), ...process.argv.slice(2)], { stdio: ['pipe', 'pipe', 'inherit'] });
process.stdin.pipe(child.stdin);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Lines go out in order, whatever a pause takes, and the process ends after the last one.
let chain = Promise.resolve();
child.on('close', async (code, signal) => { await chain; if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });
createInterface({ input: child.stdout }).on('line', (line) => {
  chain = chain.then(async () => {
    let event;
    try { event = JSON.parse(line); } catch { process.stdout.write(line + '\n'); return; }
    const delta = event.type === 'stream_event' && event.event?.type === 'content_block_delta' ? event.event.delta : undefined;
    if (delta?.type !== 'input_json_delta' || delta.partial_json.length <= size) { process.stdout.write(line + '\n'); return; }
    for (let at = 0; at < delta.partial_json.length; at += size) {
      process.stdout.write(JSON.stringify({ ...event, event: { ...event.event, delta: { ...delta, partial_json: delta.partial_json.slice(at, at + size) } } }) + '\n');
      if (gapMs) await sleep(gapMs);
    }
  });
});
