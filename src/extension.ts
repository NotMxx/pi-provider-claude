// The pi extension: registers the `claude-subscription` provider, the `claude_web_search` and `claude_web_fetch` tools and
// the `/claude-*` commands. Nothing starts when it loads: the warm Claude Code processes start with the first turn and
// close with the session, a web tool runs one Claude Code process per call, and the pinned binary is downloaded only
// after the owner says yes: from `/claude-login`, or when a session starts after an update moved the pin (turns keep
// running on the previous binary until then).
// pi-ai is read as a namespace: a pi that lacks a value must reach the check in pi-check.ts, not fail when this module links.
import * as piAi from '@earendil-works/pi-ai';
import type { Provider, SimpleStreamOptions, Usage } from '@earendil-works/pi-ai';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { NOT_SIGNED_IN, signInState } from './account.ts';
import { assertNotBlocked, declinedMessage, guardExtraUsage, type ExtraUsageHooks } from './billing.ts';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DownloadDeclined, ensureBinary as nodeEnsureBinary, installedBinary, newerVersion, PinReplaced, PINNED, previousBinary, type BinaryNote } from './binary.ts';
import { COMMANDS, runCommand, type CommandName, type Owner } from './command.ts';
import { CLAUDE_CODE_VERSION, dataPaths, PROVIDER_ID, type DataPaths } from './env.ts';
import { gentleConfigHome, syncOverlay } from './gentle-shell.ts';
import { registerIdleCompaction } from './idle-compaction.ts';
import { priceAtListRates, type RatesLookup } from './cost.ts';
import { claudeModels } from './models.ts';
import { missingPiApis, piTooOldMessage, runningPiVersion } from './pi-check.ts';
import { reasoned } from './provider/observe.ts';
import { openClaudeService, type ClaudeService } from './provider/provider.ts';
import { CONTEXT_WINDOW_TOKENS, readClaudeSettings, type ContextWindow } from './settings.ts';
import { FooterStatus, statusText, WatchedMap, type BinaryState } from './status.ts';
import { openTrace, type Trace } from './trace.ts';
import { UsageTracker, USAGE_FILE, USAGE_SOURCE_EVENT, usageSnapshot, usageSource } from './usage.ts';
import { formatResults } from './web/prompts.ts';
import { forModel } from './web/errors.ts';
import { ClaudeRunError, claudeRunner } from './web/run.ts';
import type { Limiter } from './web/limit.ts';
import { WEB_MODEL, webRequests, type WebOptions } from './web/web.ts';

export interface ExtensionOptions {
  /** The data folder's paths (default: `dataPaths()`, read when the extension loads). */
  paths?: DataPaths;
  /** The download of the pin offered at session start (default: the checked npm download); tests replace it. */
  ensureBinary?: typeof nodeEnsureBinary;
  /**
   * gentle-pi's config home, where the extension keeps its tool overlay drop-in for Gentle Shell subagents (default: where
   * gentle-pi looks, from the environment; `null` writes none). Tests pass a scratch folder or `null`.
   */
  gentleConfigHome?: string | null;
  /** The clock for the end of a strict session block (default `Date.now`); tests replace it. */
  now?: () => number;
  /** The Node platform the extension acts for (default: this system's); tests run macOS and Windows on Linux with it. */
  platform?: string;
  /** The limiter of parallel web runs (default: the process's shared one); tests pass a fresh one. */
  limiter?: Limiter;
  /** Milliseconds from the end of a run to the idle compaction (default: the warm idle time minus five minutes); tests shorten it. */
  idleCompactionDelayMs?: number;
  /** Opens the diagnostic trace (default `openTrace`), once for the whole extension; tests replace it. */
  openTrace?: typeof openTrace;
  /** The price lookup of the API-equivalent cost (default: pi-ai's catalog, read lazily); tests replace it. */
  rates?: RatesLookup;
  /** The pi-ai namespace the load check reads (default: the one this extension calls); tests pass one that lacks a value. */
  piAiApis?: object;
  /** The running pi's version, asked only when the check finds something missing (default: pi-coding-agent's `VERSION`); tests replace it. */
  piVersion?: () => Promise<string | undefined>;
  /** The environment that says whether Gentle Shell runs this pi, for the footer status (default: the process's); tests replace it. */
  env?: NodeJS.ProcessEnv;
}

const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
const largest = Math.max(...Object.values(PINNED).map((pin) => pin.bytes ?? 0));

/**
 * The binary a turn runs: the pin, or the one a former pin left while the owner has not downloaded the new one yet. When
 * neither is there, or the sign-in is missing, it says what to do: it never downloads on its own. A pin that another pi
 * session replaced with a newer one (same data folder) is told to restart; a newer version is never run.
 */
async function usableBinary(paths: DataPaths, note?: BinaryNote, platform?: string): Promise<string> {
  const where = platform ? { platform } : {};
  const bin = (await installedBinary(paths, { ...(note ? { note } : {}), ...where })) ?? (await previousBinary(paths, { ...(note ? { note } : {}), ...where }));
  if (!bin) {
    const newer = await newerVersion(paths, where);
    // Each failure carries the reason the diagnostic trace records for it (the messages are the owner's, the trace never holds them).
    if (newer) throw reasoned(new PinReplaced(CLAUDE_CODE_VERSION, newer), 'pin-replaced');
    throw reasoned(new Error(`Claude Code ${CLAUDE_CODE_VERSION} is not installed for pi-provider-claude. Run /claude-login: it asks before ` +
      `downloading it (about ${mb(largest)} MB) and then signs you in to your Claude subscription.`), 'binary-missing');
  }
  // On macOS the sign-in may be in the Keychain, which is never read: with no file it is unknown, not false, and the turn goes on
  // for Claude Code itself to report a missing sign-in (src/account.ts).
  if (signInState(paths, platform ? { platform } : {}) === false) throw reasoned(new Error(NOT_SIGNED_IN), 'not-signed-in');
  return bin;
}

/** The reason a failure carries for the diagnostic trace (`reasoned`), if any. */
const reasonOf = (error: unknown): string | undefined => (error as { traceReason?: string } | null)?.traceReason;

/** pi's dialogs as the commands' owner; without a UI (print or JSON mode) output goes to stdout and nothing can be asked. */
export function ownerOf(ctx: ExtensionContext): Owner {
  return {
    async print(text) { if (ctx.hasUI) ctx.ui.notify(text, 'info'); else process.stdout.write(`${text}\n`); },
    // The only question is the sign-in code: `blockedKind: 'auth'` (pi 1.6.1 and later) lets a host show it as a login.
    // Older pi does not know the option and ignores it.
    async ask(question) { return ctx.hasUI ? (await ctx.ui.input(question, undefined, { blockedKind: 'auth' } as Parameters<ExtensionContext['ui']['input']>[2])) ?? null : null; },
    async confirm(question) { return ctx.hasUI ? ctx.ui.confirm('Claude Code download', question.replace(/\s*\(y\/n\)$/, '')) : false; },
    ...(ctx.hasUI ? { async choose(title: string, options: string[]) { return (await ctx.ui.select(title, options)) ?? null; } } : {}),
  };
}

/** The extension's web tools. */
const WEB_TOOLS = ['claude_web_search', 'claude_web_fetch'];

export function createExtension(options: ExtensionOptions = {}) {
  return function piProviderClaude(pi: ExtensionAPI): void | Promise<void> {
    // Before anything is registered: a pi that lacks an API the extension calls fails the load, with the message below.
    // pi reports a factory's error as a startup error of this extension in every mode and drops what the factory registered,
    // so nothing half-working stays. The version is looked up only then, so a supported pi loads synchronously as before.
    const missing = missingPiApis(options.piAiApis ?? piAi, pi);
    if (missing.length) {
      return (async () => {
        const version = await (options.piVersion ?? runningPiVersion)().catch(() => undefined);
        throw new Error(piTooOldMessage(missing, version));
      })();
    }
    const paths = options.paths ?? dataPaths();
    const platform = options.platform;
    const where = platform ? { platform } : {};
    // Sessions whose owner accepted Extra Usage (the `ask` mode), in memory only: a new session or a restart asks again.
    const allowed = new Set<string>();
    // Sessions whose owner declined it: not sent again on any model until allow-session.
    const declined = new Set<string>();
    // Strict sessions already billed to Extra Usage: stopped before Claude Code until the mode changes, allow-session or the plan window resets.
    const blocked = new WatchedMap<string, number | undefined>();
    // The newest context pi handed the extension, so a turn can warn and ask through pi's UI.
    let latest: ExtensionContext | undefined;
    // Counts session starts and ends: a binary check that finishes after the session ended publishes nothing.
    let generation = 0;
    // It also keeps the footer status (below) up to date: a session start begins it, a run's start re-reads it. These share
    // the handlers pi already calls (a handler each for the footer would be more registrations than the load check pins).
    const remember = (event: unknown, ctx: ExtensionContext) => {
      latest = ctx;
      if ((event as { type?: string } | undefined)?.type === 'session_start') {
        generation++;
        refreshStatus(ctx);
        void checkBinary(ctx);
      } else {
        refreshStatus(ctx);
      }
    };
    pi.on('session_start', remember);
    pi.on('agent_start', remember);

    // After an update moved the pin: a signed-in owner is offered the new binary once per pi, and turns run on the
    // previous one until then (on macOS one with no sign-in file may be signed in through the Keychain, so only a known `false` skips
    // the offer). Not awaited, so the session starts while the question is open.
    let offered = false;
    pi.on('session_start', (_event, ctx) => {
      if (offered || !ctx.hasUI) return;
      void (async () => {
        if (signInState(paths, where) === false || (await installedBinary(paths, where))) return;
        const previous = await previousBinary(paths, where);
        if (!previous || offered) return;
        offered = true;
        const version = basename(dirname(previous));
        try {
          await (options.ensureBinary ?? nodeEnsureBinary)(paths, {
            say: (text) => ctx.ui.notify(text, 'info'),
            confirm: (question) => ctx.ui.confirm('Claude Code update', `${question.replace(/\s*\(y\/n\)$/, '')} Until then pi keeps using Claude Code ${version}; your sign-in is kept.`),
          });
        } catch (error) {
          if (error instanceof PinReplaced) ctx.ui.notify(error.message, 'warning');
          else ctx.ui.notify(error instanceof DownloadDeclined ? `Claude Code ${CLAUDE_CODE_VERSION} was not downloaded; pi keeps using ${version}. /claude-login downloads it.`
            : `Claude Code ${CLAUDE_CODE_VERSION} could not be downloaded (${(error as Error).message}); pi keeps using ${version}.`, error instanceof DownloadDeclined ? 'info' : 'warning');
        }
      })().catch(() => { /* a replaced session's context */ });
    });

    // The web tools setting of `/claude-settings`: whether the model sees them. Only this extension's own tools are shown or hidden.
    const showWebTools = (on: boolean) => {
      const active = pi.getActiveTools();
      const next = on ? [...active, ...WEB_TOOLS.filter((n) => !active.includes(n))] : active.filter((n) => !WEB_TOOLS.includes(n));
      // An unchanged set is not set again: a new one rebuilds the system prompt, and so its cache.
      if (next.length !== active.length) pi.setActiveTools(next);
    };
    // A session starts with them hidden when they are off. When on, it is left alone, so a session started without them
    // (pi --tools) stays so.
    pi.on('session_start', () => { if (!readClaudeSettings(paths.data).webTools) showWebTools(false); });

    // Gentle Shell subagents get the web tools through a drop-in in gentle-pi's config home, present while the setting is on.
    // gentle-pi reads it each time it discovers agents, so a subagent started afterwards has the tools.
    const syncGentleShell = (on: boolean) => {
      const home = options.gentleConfigHome === undefined ? gentleConfigHome(process.env, homedir()) : options.gentleConfigHome;
      if (home !== null) syncOverlay(home, on);
    };
    pi.on('session_start', () => syncGentleShell(readClaudeSettings(paths.data).webTools));

    // The usage-credit guard's side in pi, one for the provider and the web tools: a session's yes or no holds for both.
    const extraUsage: ExtraUsageHooks = {
      allowed,
      declined,
      blocked,
      ...(options.now ? { now: options.now } : {}),
      // Whether pi has a UI: print mode and background subagents have none, so nothing says "try again" there.
      interactive: () => latest?.hasUI === true,
      async ask(_session, message, signal) {
        try {
          // The dialog closes when the turn is aborted.
          return latest?.hasUI ? await latest.ui.confirm('Claude Extra Usage', message, signal ? { signal } : undefined) : false;
        } catch {
          return false; // a context of a session that was replaced
        }
      },
      warn(message) {
        // A warning notification in pi's UI; stderr without one (print mode), where pi shows no notifications.
        try {
          if (latest?.hasUI) { latest.ui.notify(message, 'warning'); return; }
        } catch { /* a replaced session's context */ }
        process.stderr.write(`${message}\n`);
      },
    };

    // The plan usage Claude Code reports with turns and web calls, offered to harnesses that show it (src/usage.ts).
    const planUsage = new UsageTracker(join(paths.data, USAGE_FILE));
    // Whether a harness reads the source: its `fetch` is only ever called by one that listens (Gentle Shell). The environment
    // marker Gentle Shell's launcher sets (`PI_PROGRAM_STATUS_APP=gentle-shell`) says so before the first fetch.
    let sourceRead = false;
    const source = usageSource(planUsage, () => { if (!sourceRead) { sourceRead = true; refreshStatus(); } });
    let announced = 0;
    // pi's event bus does not replay, and a harness may load after this extension: the source is announced at load, at every
    // session start, and again after a turn that brought new usage (Gentle Shell then refreshes its panel at once). A
    // registration for the same provider replaces the last one. A harness that does not listen ignores it.
    const announce = () => {
      announced = planUsage.version;
      try { pi.events?.emit(USAGE_SOURCE_EVENT, source); } catch { /* a listener never breaks pi */ }
    };
    announce();
    pi.on('session_start', announce);
    pi.on('agent_end', (_event, ctx) => {
      if (planUsage.version !== announced) announce();
      refreshStatus(ctx);
    });

    // The footer status (src/status.ts), while a model of this provider is active: what the owner must act on (Claude Code missing, not signed in, Extra Usage blocked in
    // strict), and in a harness that does not show the plan usage itself, that too. It is set and cleared with `ctx.ui.setStatus`,
    // never with a UI missing (print mode), and cleared when the session ends.
    const footer = new FooterStatus();
    let binary: BinaryState = 'ok';
    const usageShownElsewhere = () => sourceRead || (options.env ?? process.env).PI_PROGRAM_STATUS_APP === 'gentle-shell';
    const refreshStatus = (ctx: ExtensionContext | undefined = latest) => {
      if (!ctx?.hasUI) return;
      try {
        // The status is ours to show only while the active model is: an owner working with another provider has no use for it.
        if (ctx.model?.provider !== PROVIDER_ID) { footer.publish(ctx, undefined); return; }
        const session = ctx.sessionManager.getSessionId();
        const until = blocked.get(session);
        const stopped = readClaudeSettings(paths.data).extraUsage === 'strict' && blocked.has(session) && (until === undefined || (options.now ?? Date.now)() < until);
        footer.publish(ctx, statusText({ binary, signedIn: signInState(paths, where), blocked: stopped, ...(usageShownElsewhere() ? {} : { usage: usageSnapshot(planUsage, Date.now()) }) }));
      } catch { /* a replaced session's context: the status is a courtesy */ }
    };
    blocked.changed = () => refreshStatus();
    const setBinary = (state: BinaryState) => {
      if (binary === state) return;
      binary = state;
      refreshStatus();
    };
    // Whether Claude Code is there and runs, as a turn would find it (a binary checked before is not run again).
    const checkBinary = async (ctx: ExtensionContext) => {
      if (!ctx.hasUI) return;
      const mine = generation;
      try {
        const state: BinaryState = (await installedBinary(paths, where)) ?? (await previousBinary(paths, where)) ? 'ok' : (await newerVersion(paths, where)) ? 'replaced' : 'missing';
        if (mine === generation) setBinary(state);
      } catch { /* the status only observes */ }
    };
    // With the API-equivalent cost on, a turn or web call that could not be priced (the model price catalog could not be
    // read) shows cost 0; the owner is told once per process, and the catalog is tried again on every turn.
    let costWarned = false;
    const costUnpriced = (reason: string) => {
      if (costWarned) return;
      costWarned = true;
      extraUsage.warn?.(`pi-provider-claude: API-equivalent cost is on, but the model price catalog could not be read (${reason}); turns and web calls show cost 0 until it can, and it is tried again on every turn.`);
    };

    // A turn or web call looks for the binary: what it finds is what the footer says (a missing sign-in is not the binary's).
    const foundBinary = async (note?: BinaryNote) => {
      try {
        const bin = await usableBinary(paths, note, platform);
        setBinary('ok');
        return bin;
      } catch (error) {
        const reason = reasonOf(error);
        if (reason === 'binary-missing') setBinary('missing');
        else if (reason === 'pin-replaced') setBinary('replaced');
        else if (reason === 'not-signed-in') setBinary('ok');
        throw error;
      }
    };

    let service: ClaudeService | undefined;
    // One trace for the extension, opened when it first has something to record, shared by the provider and idle compaction:
    // two writers would each count the size of a file on their own and not share its cap.
    let sharedTrace: Trace | undefined;
    const trace = () => sharedTrace ??= (options.openTrace ?? openTrace)(paths, () => readClaudeSettings(paths.data));
    const open = () => service ??= openClaudeService({ paths, binary: (note) => foundBinary(note), extraUsage, trace: trace(), onRateLimit: (info, model) => planUsage.record(info, Date.now(), model), ...(options.rates ? { rates: options.rates } : {}), onCostUnpriced: costUnpriced });
    pi.on('session_shutdown', async (_event, ctx) => {
      // The footer status ends with the session; a binary check still running publishes nothing after this.
      generation++;
      footer.publish(ctx, undefined);
      const closing = service;
      service = undefined;
      await closing?.close();
    });

    // Idle compaction (src/idle-compaction.ts).
    registerIdleCompaction(pi, {
      settings: () => readClaudeSettings(paths.data),
      service: () => service,
      trace,
      ...(options.idleCompactionDelayMs !== undefined ? { delayMs: options.idleCompactionDelayMs } : {}),
    });

    const streamSimple = (model: Parameters<ClaudeService['streamSimple']>[0], context: Parameters<ClaudeService['streamSimple']>[1], opts?: SimpleStreamOptions) =>
      open().streamSimple(model, context, opts);
    const providerFor = (window: ContextWindow): Provider => piAi.createProvider({
      id: PROVIDER_ID,
      name: 'Claude (subscription, through Claude Code)',
      // The sign-in is Claude Code's own, in its own folder; pi holds no key. Always configured, so a turn without the
      // binary or the sign-in can say to run /claude-login.
      auth: { apiKey: { name: 'Claude Code sign-in (/claude-login)', resolve: async () => ({ auth: {}, source: 'Claude Code login (/claude-login)' }) } },
      // The context window of the settings: pi compacts the conversation when it nears it.
      models: claudeModels(CONTEXT_WINDOW_TOKENS[window]),
      api: { stream: streamSimple, streamSimple },
    });
    let window = readClaudeSettings(paths.data).contextWindow;
    pi.registerProvider(providerFor(window));
    // A changed window registers the provider again, which pi applies at once (the warm processes are unaffected).
    const declareWindow = (next: ContextWindow) => {
      if (next === window) return;
      window = next;
      pi.registerProvider(providerFor(next));
    };
    // Another pi may have changed it since this one started.
    pi.on('session_start', () => declareWindow(readClaudeSettings(paths.data).contextWindow));

    // The web tools: Claude Code's own WebSearch and WebFetch, one run on Haiku per call, on the same sign-in and under the
    // same Extra Usage mode as a turn. A session that declined Extra Usage stops before Claude Code starts.
    const web = webRequests(claudeRunner(paths, () => foundBinary(), () => readClaudeSettings(paths.data).claudeCodeContext, (info, model) => planUsage.record(info, Date.now(), model)), options.limiter);
    // Whether the session may start a web run now: it throws the stop (declined, or blocked after its first Extra Usage charge).
    const checkWeb = (session: string) => {
      const current = readClaudeSettings(paths.data);
      // A stop before Claude Code starts is the same kind of error as one during the run.
      try {
        if (current.extraUsage === 'ask' && declined.has(session) && !allowed.has(session)) throw new Error(declinedMessage('call'));
        assertNotBlocked(extraUsage, current, session);
      } catch (error) {
        throw new ClaudeRunError('billing', (error as Error).message);
      }
      return current;
    };
    const webOptions = (ctx: ExtensionContext, signal: AbortSignal | undefined): WebOptions => {
      latest = ctx;
      const session = ctx.sessionManager.getSessionId();
      let current = checkWeb(session);
      // Calls past the cap of parallel web runs wait in a queue (web/limit.ts); one that waited is checked again as it
      // leaves it, as the session may have been billed to Extra Usage or declined meanwhile, and the guard of its run uses
      // the settings read then (the mode may have changed while it waited), not those of when it queued.
      return { signal, beforeStart: () => { current = checkWeb(session); }, onBilled: (s, info) => guardExtraUsage(extraUsage, current, session, s, info, 'call') };
    };
    // One web call, as the tool's result. `usage` is the Haiku turn the call made: pi counts it in the footer and session totals.
    // A failed call ends with what the model needs to know: permanent, waiting for a time, or worth one more try. A run that
    // already reported its tokens before it failed (an error result, an answer refused for not using the tool) returns the
    // error as a result with `isError: true` and its `usage`: a thrown error carries no usage to pi, and the tokens were
    // billed all the same. pi shows the model the error, and a codemode script gets a rejected call, as for a thrown one. A
    // call that never started, or whose run reported none, throws.
    const callWeb = async <T, D>(signal: AbortSignal | undefined, call: (onUsage: (usage: Usage) => void) => Promise<T>,
      answer: (value: T) => { content: { type: 'text'; text: string }[]; details: D }) => {
      let reported: Usage | undefined;
      let value: T;
      // With the API-equivalent cost on (read as the call starts), the Haiku turn is priced as a conversation turn is,
      // whether the call answered or failed after its run reported its tokens.
      const apiCost = readClaudeSettings(paths.data).apiCost === true;
      const billed = async () => reported && apiCost ? priceAtListRates(reported, WEB_MODEL, options.rates, costUnpriced) : reported;
      try {
        value = await call((u) => { reported = u; });
      } catch (error) {
        const failure = forModel(error, signal);
        const usage = await billed();
        if (!usage || !(failure instanceof Error)) throw failure;
        return { content: [{ type: 'text' as const, text: failure.message }], details: {} as Record<string, never>, usage, isError: true as const };
      }
      const usage = await billed();
      return { ...answer(value), ...(usage ? { usage } : {}) };
    };
    pi.registerTool({
      name: 'claude_web_search',
      label: 'Claude web search',
      description: 'Search the web with Claude Code\'s WebSearch, on your Claude subscription (one Claude Haiku turn on the plan per ' +
        'call). Returns up to 8 results, each with title, URL and snippet. Read a result with claude_web_fetch.',
      promptSnippet: 'Search the web through Claude Code\'s WebSearch on the Claude subscription',
      // It only reads, from the open web: a permission extension need not ask before it runs.
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({ query: Type.String({ description: 'What to search for' }) }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        return callWeb(signal, (onUsage) => web.search(params.query, { ...webOptions(ctx, signal), onUsage }),
          (results) => ({ content: [{ type: 'text', text: formatResults(results) }], details: { results } }));
      },
    });
    pi.registerTool({
      name: 'claude_web_fetch',
      label: 'Claude web fetch',
      description: 'Read a web page with Claude Code\'s WebFetch, on your Claude subscription (one Claude Haiku turn on the plan per ' +
        'call), and answer a question about it, or give its text when there is none. The page is treated as untrusted data.',
      promptSnippet: 'Read a web page through Claude Code\'s WebFetch on the Claude subscription',
      annotations: { readOnlyHint: true, openWorldHint: true },
      parameters: Type.Object({
        url: Type.String({ description: 'The http or https URL of the page' }),
        question: Type.Optional(Type.String({ description: 'What to find out from the page; omit for the page\'s text' })),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        return callWeb(signal, (onUsage) => web.fetch(params.url, params.question, { ...webOptions(ctx, signal), onUsage }),
          (text) => ({ content: [{ type: 'text', text }], details: {} }));
      },
    });

    for (const name of Object.keys(COMMANDS) as CommandName[]) {
      pi.registerCommand(name, {
        description: COMMANDS[name].text,
        handler: async (args, ctx) => {
          latest = ctx;
          await runCommand(name, args, ownerOf(ctx), paths, { ...where, usage: async () => usageSnapshot(planUsage, Date.now()), allowSession: (session) => { allowed.add(session); declined.delete(session); blocked.delete(session); }, extraUsageChanged: (changed) => { declined.clear(); if (changed) blocked.clear(); }, webToolsChanged: (on) => { showWebTools(on); syncGentleShell(on); }, contextWindowChanged: declareWindow }, ctx.sessionManager.getSessionId());
          // A login, logout or setting may have ended or begun what the footer says.
          refreshStatus(ctx);
          void checkBinary(ctx);
        },
      });
    }
  };
}

export default createExtension();
