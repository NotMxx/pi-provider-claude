// What the extension shows outside its own commands: a short footer status (`ctx.ui.setStatus`, pi's own API, which pi's footer,
// Gentle Shell and RPC clients all show) for the states the owner must act on, and the plan usage text of `/claude-status`.
// Nothing here reads a file or runs a process: the extension passes in what it knows.
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { PENDING_NOTE, type ProviderUsage } from './usage.ts';

/** The footer status key: the extension's own, so it never replaces or clears another extension's status. */
export const STATUS_KEY = 'pi-provider-claude';

/** Whether the pinned Claude Code (or the one a former pin left) runs: `replaced` is a newer one another session installed. */
export type BinaryState = 'ok' | 'missing' | 'replaced';

export interface StatusInputs {
  binary: BinaryState;
  signedIn: boolean | 'unknown';
  /** The session is stopped by Extra Usage in strict mode. */
  blocked: boolean;
  /** The plan usage to show when nothing else needs saying (plain pi); absent where a harness shows it itself. */
  usage?: ProviderUsage;
}

/** `42` and `18.5`, not `18.500000000000004`. */
const percent = (n: number) => `${Math.round(n * 10) / 10}%`;

/**
 * The plan windows of the `claude` limit as a footer chip would show them (`5h 42% · week 18%`); a limit with no window says
 * which one was reached; nothing while usage is pending or only a model's own limit is known.
 */
export function usageFigure(usage: ProviderUsage): string | undefined {
  const limit = usage.limits[0];
  if (!limit) return undefined;
  if (limit.windows.length) return limit.windows.map((w) => `${w.label} ${percent(w.usedPercent)}`).join(' · ');
  if (usage.plan !== undefined && usage.plan !== PENDING_NOTE) return usage.plan;
  return limit.limitReached ? 'limit reached' : undefined;
}

/**
 * The footer status: what the owner must act on first (Claude Code missing or replaced, not signed in, Extra Usage blocked),
 * else the usage figure when it is given, else nothing. The binary comes before the sign-in as `/claude-login` fixes both.
 */
export function statusText({ binary, signedIn, blocked, usage }: StatusInputs): string | undefined {
  if (binary === 'missing') return 'Claude Code unavailable: run /claude-login';
  if (binary === 'replaced') return 'Claude Code updated by another session: restart pi';
  if (signedIn === false) return 'Claude: not signed in, run /claude-login';
  if (blocked) return 'Claude: Extra Usage blocked (strict)';
  const figure = usage && usageFigure(usage);
  return figure ? `Claude ${figure}` : undefined;
}

/**
 * Sets and clears the footer status, only when the text changed and only where pi has a UI (print mode has none). A UI that
 * throws (the context of a session that was replaced, a pi without `setStatus`) is left alone: the text is tried again next time.
 */
export class FooterStatus {
  private shown: string | undefined;

  publish(ctx: ExtensionContext, text: string | undefined): void {
    if (!ctx.hasUI || text === this.shown) return;
    try {
      ctx.ui.setStatus(STATUS_KEY, text);
      this.shown = text;
    } catch { /* a replaced session's context */ }
  }
}

/** A map that tells when it changed: the strict blocks, so the footer follows them without the guard knowing of it. */
export class WatchedMap<K, V> extends Map<K, V> {
  changed: () => void = () => {};

  override set(key: K, value: V): this {
    super.set(key, value);
    this.changed();
    return this;
  }

  override delete(key: K): boolean {
    const had = super.delete(key);
    if (had) this.changed();
    return had;
  }

  override clear(): void {
    const had = this.size > 0;
    super.clear();
    if (had) this.changed();
  }
}

const pad = (n: number) => String(n).padStart(2, '0');
/** A reset time as the owner's local clock reads it, as the billing messages give it. */
const localTime = (ms: number) => {
  const at = new Date(ms);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};

/** The plan usage for `/claude-status`: each limit with its windows (percent and reset), or the pending note while nothing is known. */
export function usageText(usage: ProviderUsage): string {
  const lines = usage.limits.flatMap((limit) => {
    const windows = limit.windows.map((w) => `${w.label} ${percent(w.usedPercent)}${w.resetAt === null ? '' : ` (resets ${localTime(w.resetAt)})`}`);
    if (windows.length) return [`  ${limit.name}: ${windows.join(', ')}${limit.limitReached ? ', limit reached' : ''}`];
    // A limit with no window says only that it is reached, and the plan label (which window) when there is one.
    return limit.limitReached ? [`  ${limit.name}: ${usage.plan ?? 'limit reached'}`] : [];
  });
  if (!lines.length) return `Plan usage: ${usage.plan ?? PENDING_NOTE}`;
  return `Plan usage (as of the last response):\n${lines.join('\n')}`;
}
