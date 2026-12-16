// The extension's own settings, in its data folder. They are read again on every new Claude process and every turn, so
// a change applies from the next Claude turn.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ClaudeSettings {
  /** Keep Claude Code's own system prompt and add pi's to it, instead of replacing it (default false: pi's replaces it). */
  claudeCodeContext: boolean;
  /**
   * What a turn does when Claude Code reports it is billed to Extra Usage (usage credits) instead of the plan:
   * `strict` stops it; `ask` (default) asks the owner, and a yes allows it for that pi session only; `allow` lets it
   * through with a warning every time.
   */
  extraUsage: ExtraUsageMode;
  /** Whether the model sees the web tools, `claude_web_search` and `claude_web_fetch` (default true). */
  webTools: boolean;
  /**
   * The context window the models declare to pi, which compacts the conversation when it nears it (pi's
   * `compaction.reserveTokens` before it). `400k` (default) is Claude Code's own auto-compact window on 1M models since
   * 2.1.334; `1m` is the models' whole window. Claude Code's compaction stays off either way: pi owns it.
   */
  contextWindow: ContextWindow;
  /**
   * Record why warm processes are continued, started or retired and each turn's cache usage, in the data folder's `trace`
   * (default false; absent reads as off). `PI_PROVIDER_CLAUDE_TRACE=1` turns it on whatever this says.
   */
  trace?: boolean;
  /**
   * Whether, and from how many tokens, a long conversation left idle on this provider is summarized shortly before its
   * 1-hour prompt cache expires, asked as a continuation of the cached conversation (default `200k`, as Claude Code's
   * `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`; absent reads as the default). See `src/idle-compaction.ts`.
   */
  idleCompaction?: IdleCompaction;
  /**
   * Price each turn's `usage.cost` (and each web call's) at Anthropic's API list price for the same model, from pi-ai's
   * catalog: an API-equivalent estimate, not what the subscription bills (default false: cost stays 0; absent reads as off).
   */
  apiCost?: boolean;
}

export const CONTEXT_WINDOWS = ['400k', '1m'] as const;
export type ContextWindow = (typeof CONTEXT_WINDOWS)[number];
export const CONTEXT_WINDOW_TOKENS: Record<ContextWindow, number> = { '400k': 400_000, '1m': 1_000_000 };
const contextWindow = (value: unknown): ContextWindow => value === '1m' ? '1m' : '400k';

export const IDLE_COMPACTIONS = ['off', '100k', '200k', '300k'] as const;
export type IdleCompaction = (typeof IDLE_COMPACTIONS)[number];
/** The context size from which each value compacts an idle conversation. */
export const IDLE_COMPACTION_TOKENS: Record<Exclude<IdleCompaction, 'off'>, number> = { '100k': 100_000, '200k': 200_000, '300k': 300_000 };
const idleCompaction = (value: unknown): IdleCompaction => (IDLE_COMPACTIONS as readonly unknown[]).includes(value) ? value as IdleCompaction : '200k';

export const EXTRA_USAGE_MODES = ['strict', 'ask', 'allow'] as const;
export type ExtraUsageMode = (typeof EXTRA_USAGE_MODES)[number];

const mode = (value: unknown): ExtraUsageMode => (EXTRA_USAGE_MODES as readonly unknown[]).includes(value) ? value as ExtraUsageMode : 'ask';

const FILE = 'settings.json';

/** The settings in `dataDir`; missing or unreadable settings are the defaults. */
export function readClaudeSettings(dataDir: string): ClaudeSettings {
  try {
    const saved = JSON.parse(readFileSync(join(dataDir, FILE), 'utf8'));
    return { claudeCodeContext: saved?.claudeCodeContext === true, extraUsage: mode(saved?.extraUsage), webTools: saved?.webTools !== false, contextWindow: contextWindow(saved?.contextWindow), trace: saved?.trace === true, idleCompaction: idleCompaction(saved?.idleCompaction), apiCost: saved?.apiCost === true };
  } catch {
    return { claudeCodeContext: false, extraUsage: 'ask', webTools: true, contextWindow: '400k', trace: false, idleCompaction: '200k', apiCost: false };
  }
}

/** Saves the settings in `dataDir` (which must exist), readable by the owner only. */
export function writeClaudeSettings(dataDir: string, settings: Pick<ClaudeSettings, 'claudeCodeContext' | 'extraUsage'> & Partial<Pick<ClaudeSettings, 'webTools' | 'contextWindow' | 'trace' | 'idleCompaction' | 'apiCost'>>): void {
  const temp = join(dataDir, `.${FILE}.${process.pid}`);
  writeFileSync(temp, JSON.stringify({ claudeCodeContext: settings.claudeCodeContext, extraUsage: settings.extraUsage, webTools: settings.webTools !== false, contextWindow: contextWindow(settings.contextWindow), trace: settings.trace === true, idleCompaction: idleCompaction(settings.idleCompaction), apiCost: settings.apiCost === true }) + '\n', { mode: 0o600 });
  renameSync(temp, join(dataDir, FILE));
}
