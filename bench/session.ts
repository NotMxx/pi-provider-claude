// One run's setup and its helpers, shared by every scenario: the scratch folders, a made-up sign-in, the `claude` wrapper, the confined environment, and
// pi started in a host. A run is a new `Session`; `destroy()` ends what is left of it and removes its folders.
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fakeInstall } from '../test/conformance/claude.ts';
import type { Captured, MockApi, Reply } from '../test/conformance/mock-api.ts';
import { CLAUDE_CODE_VERSION } from '../src/env.ts';
import { hostLaunch, type Host } from './hosts.ts';
import type { Plan } from './measure.ts';
import { PiProcess } from './pi-rpc.ts';
import type { Prepared, RunDirs, Variant } from './projects.ts';
import { files, type Size } from './scenario.ts';
import { isRunning, parseWrapperLog, type WrapperLog } from './scenarios.ts';
import { wrapperScript } from './wrapper.ts';

export const now = () => performance.timeOrigin + performance.now();
const readText = (file: string): string => { try { return readFileSync(file, 'utf8'); } catch { return ''; } };
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The environment of every process of a run: scratch folders, a made-up sign-in's config folder, no credential, a sealed network. */
function confinedEnv(plan: Plan, dirs: RunDirs, extra: Record<string, string>): Record<string, string> {
  const proxy = 'http://127.0.0.1:9';
  return {
    PATH: `${dirname(plan.node)}:/usr/bin:/bin`,
    HOME: dirs.home, TMPDIR: dirs.tmp, LANG: 'C.UTF-8',
    PI_CODING_AGENT_DIR: dirs.agent, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0',
    CLAUDE_CONFIG_DIR: dirs.claudeConfig,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
    ...extra,
  };
}

/** One request the scripted API got, with when it came, when it was answered, and whether the answer asked for tool calls. */
export interface Capture { turn: string; at: number; repliedAt: number; body: any; length: number | undefined; toolCalled: boolean }

export class Session {
  readonly dirs: RunDirs;
  readonly prepared: Prepared;
  readonly captured: Capture[] = [];
  /** Which conversation turn the requests that arrive now belong to. */
  turn = 'startup';
  readonly turnStarts: Array<{ name: string; sentAt: number }> = [];
  /** The pi processes started, so that `destroy` can end what a scenario left. */
  private readonly started: PiProcess[] = [];
  private readonly root: string;
  private readonly spawnLog: string;
  private readonly env: Record<string, string>;
  private readonly plan: Plan;
  private readonly host: Host;
  private readonly api: MockApi;

  constructor(plan: Plan, host: Host, variant: Variant, extension: string, api: MockApi, size: Size) {
    this.plan = plan;
    this.host = host;
    this.api = api;
    const made = fakeInstall(plan.claude, api.url);
    this.root = made.root;
    this.dirs = {
      home: join(made.root, 'home'), agent: join(made.root, 'agent'), work: join(made.root, 'work'), tmp: join(made.root, 'tmp'),
      claudeConfig: made.paths.configDir, data: made.paths.data,
    };
    for (const dir of [this.dirs.home, this.dirs.agent, this.dirs.work, this.dirs.tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [name, text] of Object.entries(files(size))) writeFileSync(join(this.dirs.work, name), text);
    this.spawnLog = join(made.root, 'claude-starts.log');
    const wrapper = join(made.root, 'claude-wrapper');
    writeFileSync(wrapper, wrapperScript(plan.claude, api.url, this.spawnLog));
    chmodSync(wrapper, 0o700);
    // Our extension runs the pinned version from its own data folder: the wrapper stands in that place.
    const ours = join(made.paths.binDir, CLAUDE_CODE_VERSION, 'claude');
    mkdirSync(dirname(ours), { recursive: true });
    writeFileSync(ours, readFileSync(wrapper));
    chmodSync(ours, 0o700);
    api.requests.length = 0;
    api.others.length = 0;
    this.prepared = variant.prepare({ dirs: this.dirs, extension, claude: wrapper });
    this.env = confinedEnv(plan, this.dirs, this.prepared.env);
  }

  /** Answers the API's requests with `reply` and records each one. */
  answerWith(reply: (request: Captured) => Reply): void {
    this.api.reply = (request: Captured) => {
      const at = now();
      const answer = reply(request);
      this.captured.push({
        turn: this.turn, at, repliedAt: now(), body: request.body, length: Number(request.headers['content-length']) || undefined,
        toolCalled: 'blocks' in answer && answer.blocks.some((b) => b.type === 'tool_use'),
      });
      return answer;
    };
  }

  /** Starts pi in the host with the project's extension loaded and its model selected. */
  start(extraArgs: string[] = []): PiProcess {
    const launch = hostLaunch(this.host, this.plan, this.dirs.agent, [...this.prepared.args, ...extraArgs]);
    const pi = new PiProcess(launch.command, launch.args, { env: { ...this.env, ...launch.env }, cwd: this.dirs.work });
    this.started.push(pi);
    return pi;
  }

  /** Waits until pi answers its first command, checks that the project's model is the one selected, and returns the milliseconds that took. */
  async ready(pi: PiProcess, label: string, startedAt: number): Promise<number> {
    const state = await pi.command({ type: 'get_state' }, 60_000);
    const took = Math.round(now() - startedAt);
    const model = state.data?.model;
    const want = this.prepared.args[this.prepared.args.indexOf('--model') + 1];
    if (!model || `${model.provider}/${model.id}` !== want) throw new Error(`${label}: pi selected ${model ? `${model.provider}/${model.id}` : 'no model'}, not ${want}`);
    return took;
  }

  /** Sends a prompt as turn `name` and waits for pi to settle; throws when the answer ended with an error or an abort. */
  async ask(pi: PiProcess, name: string, text: string, ms = 120_000): Promise<void> {
    const from = await this.send(pi, name, text, ms);
    const failed = pi.events.slice(from).find((r) => r.type === 'message_end' && r.message?.role === 'assistant' && (r.message.stopReason === 'error' || r.message.stopReason === 'aborted'));
    if (failed) throw new Error(`the ${name} answer ended with ${failed.message.stopReason}: ${String(failed.message.errorMessage ?? '').slice(0, 300)}`);
  }

  /** Sends a prompt as turn `name` and waits for pi to settle; returns the index of the first event after the prompt. Whatever the answer was, it is not an error here. */
  async send(pi: PiProcess, name: string, text: string, ms = 120_000): Promise<number> {
    this.turn = name;
    const from = pi.events.length;
    this.turnStarts.push({ name, sentAt: now() });
    await pi.command({ type: 'prompt', message: text });
    await pi.waitFor((r) => r.type === 'agent_settled', ms, from, `the end of ${name}`);
    return from;
  }

  /** The wrapper's log so far: every `claude` start and exit of the run. */
  claudeLog(): WrapperLog {
    return parseWrapperLog(readText(this.spawnLog));
  }

  /** How many of the `claude` processes the wrapper started are still running. */
  running(): number {
    return this.claudeLog().starts.filter((s) => isRunning(s.pid)).length;
  }

  /** Ends every pi and `claude` that is left, and removes the run's folders. */
  async destroy(): Promise<void> {
    for (const pi of this.started) await pi.close(5000).catch(() => undefined);
    for (const s of this.claudeLog().starts) if (isRunning(s.pid)) { try { process.kill(s.pid, 'SIGKILL'); } catch { /* gone */ } }
    rmSync(this.root, { recursive: true, force: true });
  }
}
