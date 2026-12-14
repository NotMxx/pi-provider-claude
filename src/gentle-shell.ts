// Gentle Shell (gentle-pi) support: its subagents are child pi processes whose tools come from the agent's `tools:` list,
// and `gentle-ai-explore` lists none of ours. gentle-pi lets an extension add tools to an agent with a drop-in, a JSON file
// in `<config home>/agent-overlays.d/` (lib/agent-tool-overlay.ts: `{"<agent>": {"add": [...], "remove": [...]}}`, every
// `*.json` file of the folder, read each time agents are discovered, never written back to the agent file). This writes
// that drop-in, adding the web tools to `gentle-ai-explore` and nothing else, while the web tools setting is on.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const AGENT = 'gentle-ai-explore';
const WEB_TOOLS = ['claude_web_search', 'claude_web_fetch'];
const FOLDER = 'agent-overlays.d';
const FILE = 'pi-provider-claude.json';
const CONTENT = JSON.stringify({ [AGENT]: { add: WEB_TOOLS } }, null, 2) + '\n';

/**
 * gentle-pi's config home, the folder where its overlays live. Mirrors gentle-pi's `resolveGentlePiConfigHome`
 * (lib/gentle-shell-bundled.ts), without importing it: a bundled Gentle Shell's `<GENTLE_SHELL_PREFIX>/config/gentle-ai`, then
 * `GENTLE_PI_CONFIG_HOME`, then the standalone launcher's `GENTLE_SHELL_CONFIG_HOME` (absolute only), then
 * `~/.pi/gentle-ai`; empty values count as unset. (gentle-pi also checks that the prefix is the install it runs from;
 * here a prefix that names no existing config home just means nothing is written.)
 */
export function gentleConfigHome(env: Record<string, string | undefined>, home: string): string {
  const prefix = env.GENTLE_SHELL_PREFIX;
  if (prefix && isAbsolute(prefix)) return join(prefix, 'config', 'gentle-ai');
  if (env.GENTLE_PI_CONFIG_HOME) return env.GENTLE_PI_CONFIG_HOME;
  const marker = env.GENTLE_SHELL_CONFIG_HOME;
  if (marker && isAbsolute(marker)) return marker;
  return join(home, '.pi', 'gentle-ai');
}

/**
 * Brings the drop-in in line with the web tools setting: written when on, removed when off. Only when gentle-pi's config
 * home already exists (the home itself is never created), only our own file, and never rewritten when it is current.
 * A filesystem error is swallowed: this must not break a session or a command.
 */
export function syncOverlay(configHome: string, webTools: boolean): void {
  try {
    if (!statSync(configHome).isDirectory()) return;
    const folder = join(configHome, FOLDER);
    const file = join(folder, FILE);
    if (!webTools) {
      rmSync(file, { force: true });
      return;
    }
    if (existsSync(file) && readFileSync(file, 'utf8') === CONTENT) return;
    mkdirSync(folder, { recursive: true });
    // The temporary name does not end in `.json`, so gentle-pi never reads a half-written file.
    const temp = join(folder, `.${FILE}.${process.pid}.tmp`);
    try {
      writeFileSync(temp, CONTENT);
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  } catch {
    /* gentle-pi absent, or the folder not writable: nothing to do */
  }
}
