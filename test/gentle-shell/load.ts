// Loads Gentle Shell's real code (the `gentle-pi` package, its TypeScript lib files) from the directory GENTLE_SHELL_DIR names, for
// the contract tests. Only the modules the extension's workarounds depend on are imported, and only the parts of them the tests
// call are typed here: the types say what this extension relies on, nothing more.
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// An installed gentle-pi lives under node_modules, where node will not strip types: see the hook.
register('./strip-types-hook.mjs', import.meta.url);

export interface UsageWindow { label: string; usedPercent: number; windowSeconds: number; resetAt: number | null }
export interface UsageLimit { name: string; limitReached: boolean; windows: UsageWindow[] }
export interface ProviderUsage { provider: string; plan: string | undefined; limits: UsageLimit[]; fetchedAt: number }
export interface Cooldown {
  available(model: string, now: number): boolean;
}
export interface AgentDefinition { name: string; tools: string[] }

export interface GentleShell {
  dir: string;
  usage: {
    USAGE_SOURCE_EVENT: string;
    USAGE_SOURCE_SCHEMA: string;
    parseUsageSource(value: unknown): { provider: string; pendingNote?: string } | undefined;
    /** The public function that calls `parseSourceUsageLimit` (not exported) on each limit of a source's answer. */
    parseProviderUsage(value: unknown, expectedProvider: string): ProviderUsage | undefined;
  };
  policy: {
    COOLDOWN_MS: { exhausted: number; transient: number };
    ModelCooldown: new () => Cooldown;
    syncUsageCooldown(usage: ProviderUsage, cooldown: Cooldown, now: number): void;
    shouldFallBack(category: string | undefined): boolean;
  };
  protocol: {
    TERMINAL_ERROR_CATEGORY: { QUOTA: string };
    assistantErrorCategory(message: { stopReason?: unknown; errorMessage?: unknown } | undefined): string | undefined;
  };
  launcher: {
    buildPiInvocation(input: Record<string, unknown>): { env: Record<string, string | undefined> };
  };
  childSession: { isChildSession(env: Record<string, string | undefined>): boolean };
  overlay: {
    loadToolOverlays(configHome: string, cwd: string): { entries: Record<string, { add: string[]; remove: string[] }>; notices: string[] };
  };
  agents: {
    AGENT_SCOPE: { GLOBAL: string };
    discoverAgentsIn(roots: { cwd: string; home: string; configHome?: string }, directories: { dir: string; scope: string; source: string }[]): { agents: AgentDefinition[]; errors: string[]; notices: string[] };
  };
  agentHome: { gentlePiConfigHome(env: Record<string, string | undefined>): string };
}

/** Imports the lib files; a failure names the file and the error, so a break at import time says where. */
export async function loadGentleShell(dir: string): Promise<GentleShell> {
  const load = async (file: string): Promise<any> => {
    try {
      return await import(pathToFileURL(join(dir, file)).href);
    } catch (error) {
      throw new Error(`Gentle Shell's ${file} could not be imported from GENTLE_SHELL_DIR=${dir}: ${(error as Error).message}`, { cause: error });
    }
  };
  const [usage, policy, protocol, launcher, childSession, overlay, agents, agentHome] = await Promise.all([
    load('lib/shell-usage.ts'), load('lib/model-fallback-policy.ts'), load('lib/agents-protocol.ts'), load('lib/gentle-shell-launcher.ts'),
    load('lib/child-session.ts'), load('lib/agent-tool-overlay.ts'), load('lib/agents-config.ts'), load('lib/agent-home.ts'),
  ]);
  return { dir, usage, policy, protocol, launcher, childSession, overlay, agents, agentHome };
}
