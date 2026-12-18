// The load-time check of what the extension uses from pi (pi-ai's values, the ExtensionAPI's methods), and the message for a
// pi that lacks one. pi runs the extension in its own process and the owner chooses the pi, so an older (or later, changed)
// one can lack an API: without this check the extension would fail at its first call, with an error about `undefined`.
//
// pi-ai is read as a namespace (`import * as piAi`), never by named imports: a named import of a value the pi lacks fails
// when the module links, before any code runs, so no message could be shown. test/compat.test.ts keeps the extension to that.
// This module imports nothing at run time: it takes the namespace and the `pi` API it checks.

/** The oldest pi supported: the floor of the `@earendil-works/pi-coding-agent` peerDependency in package.json (a test keeps them equal). */
export const MIN_PI_VERSION = '1.2.0';

/** Where to report a pi that is up to date and still lacks something. */
const ISSUES_URL = 'https://github.com/smugtoast/pi-provider-claude/issues';

/** The pi-ai values the extension calls (pi 1.2.0 gives extensions all of them; test/compat.test.ts checks the code uses no others). */
export const PI_AI_VALUES = ['calculateCost', 'createAssistantMessageEventStream', 'createProvider', 'getCurrentSystemPrompt', 'getCurrentTools', 'parseStreamingJson', 'renderSystemMessageUpdate'] as const;

/** The ExtensionAPI methods the extension calls on `pi`. */
export const PI_METHODS = ['on', 'registerProvider', 'registerTool', 'registerCommand', 'getActiveTools', 'setActiveTools'] as const;

const lacks = (holder: unknown, name: string) => typeof (holder as Record<string, unknown> | null | undefined)?.[name] !== 'function';

/** The APIs the extension needs that `piAi` and `pi` lack, named for the owner: pi-ai values first, then `pi` methods. Empty when pi has them all. */
export function missingPiApis(piAi: object, pi: object): string[] {
  return [
    ...PI_AI_VALUES.filter((name) => lacks(piAi, name)).map((name) => `pi-ai ${name}`),
    ...PI_METHODS.filter((name) => lacks(pi, name)).sort().map((name) => `pi.${name}`),
  ];
}

/**
 * The members of the context pi hands to handlers that idle compaction calls. They exist only in a context, so they cannot
 * be checked when the extension loads: idle compaction checks the context it gets, and is off with a warning when one is missing.
 */
export function missingContextApis(ctx: object): string[] {
  const c = ctx as { sessionManager?: unknown };
  return [
    ...(['isIdle', 'compact', 'getContextUsage'] as const).filter((name) => lacks(ctx, name)).map((name) => `ctx.${name}`),
    ...(lacks(c.sessionManager, 'getBranch') ? ['ctx.sessionManager.getBranch'] : []),
  ];
}

const HOW_TO_UPDATE = 'Update pi with `pi update` (or `gentle-shell update`)';

/** The message of a pi that lacks `missing`, with the pi's own version when it is known. */
export function piTooOldMessage(missing: string[], version: string | undefined): string {
  return `pi-provider-claude needs a newer pi and was not loaded. Your pi (version ${version ?? 'unknown'}) lacks ${missing.join(' and ')}; ` +
    `pi ${MIN_PI_VERSION} or later is supported. ${HOW_TO_UPDATE} and start it again. If pi is already the newest release, report it at ${ISSUES_URL}.`;
}

/** The warning of idle compaction being off in a pi whose context lacks `missing`. */
export function idleCompactionOffMessage(missing: string[]): string {
  return `pi-provider-claude: idle compaction is off because this pi has no ${missing.join(' and ')}. ${HOW_TO_UPDATE} to use it; everything else works.`;
}

/** The version of the running pi, when its package exposes one (`VERSION` of pi-coding-agent; read only when something is missing). */
export async function runningPiVersion(): Promise<string | undefined> {
  const { VERSION } = (await import('@earendil-works/pi-coding-agent')) as { VERSION?: unknown };
  return typeof VERSION === 'string' ? VERSION : undefined;
}
