// The projects the benchmark runs, how each is installed and the settings of each variant. A variant is a project run with
// one setting: its default and, where it has one, the setting nearest to ours `claudeCodeContext`.
// Every setting here is one the project documents; nothing is set to make a project look worse.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeClaudeSettings } from '../src/settings.ts';

export type Source =
  | { kind: 'local' }
  | { kind: 'npm'; name: string; version: string }
  | { kind: 'git'; repo: string; commit: string };

/** The folders of one run, all under a scratch folder: nothing of the owner's home is reachable from them. */
export interface RunDirs {
  /** HOME of every process of the run. */
  home: string;
  /** pi's agent folder (`PI_CODING_AGENT_DIR`): settings, sessions and each project's own files. */
  agent: string;
  /** The working folder of pi: holds the two files the tools read. */
  work: string;
  /** TMPDIR. */
  tmp: string;
  /** Claude Code's config folder (`CLAUDE_CONFIG_DIR`), holding the made-up sign-in. */
  claudeConfig: string;
  /** The extension's own data folder (ours; others do not use it). */
  data: string;
}

export interface Prepare {
  dirs: RunDirs;
  /** Absolute path of the extension's entry file. */
  extension: string;
  /** The `claude` wrapper: the pinned Claude Code binary pointed at the scripted API, logging each start. */
  claude: string;
}

export interface Prepared {
  /** pi arguments that load the extension and select the model. */
  args: string[];
  /** Environment variables the project reads, added to the confined environment. */
  env: Record<string, string>;
}

export interface Variant {
  id: string;
  /** The setting, as the report names it. */
  setting: string;
  /** Whether the variant is the project's default settings. */
  isDefault: boolean;
  /** Which side of our `claudeCodeContext` the setting is nearest to: Claude Code's own prompt kept (`on`), pi's alone (`off`), or neither. */
  context: 'on' | 'off' | 'other';
  prepare(prep: Prepare): Prepared;
}

export interface Project {
  id: string;
  name: string;
  source: Source;
  homepage: string;
  variants: Variant[];
  /** Set when the project cannot be run through this benchmark: why, with what was observed. */
  notMeasured?: string;
  /** For such a project, the setup `probe.ts` tries once to show where the requests go: it is run with a `claude` that redirects nothing. */
  diagnosis?: Variant;
}

const writeJson = (file: string, value: unknown) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); };
const load = (extension: string, model: string): string[] => ['-e', extension, '--model', model];

export const OURS: Project = {
  id: 'ours',
  name: 'pi-provider-claude',
  source: { kind: 'local' },
  homepage: 'https://github.com/smugtoast/pi-provider-claude',
  variants: [false, true].map((on): Variant => ({
    id: on ? 'context-on' : 'context-off',
    setting: `claudeCodeContext ${on ? 'on' : 'off'}${on ? '' : ' (default)'}`,
    isDefault: !on,
    context: on ? 'on' : 'off',
    prepare({ dirs, extension }) {
      mkdirSync(dirs.data, { recursive: true });
      writeClaudeSettings(dirs.data, { claudeCodeContext: on, extraUsage: 'ask' });
      return { args: load(extension, 'claude-subscription/claude-sonnet-5-5'), env: { PI_PROVIDER_CLAUDE_DATA: dirs.data } };
    },
  })),
};

export const BRIDGE: Project = {
  id: 'pi-claude-bridge',
  name: 'pi-claude-bridge',
  source: { kind: 'npm', name: 'pi-claude-bridge', version: '0.13.3' },
  homepage: 'https://github.com/elidickinson/pi-claude-bridge',
  variants: [undefined, false].map((preset): Variant => ({
    id: preset === undefined ? 'default' : 'preset-false',
    setting: preset === undefined ? 'systemPromptPreset "claude_code" (default)' : 'systemPromptPreset false',
    isDefault: preset === undefined,
    context: preset === undefined ? 'on' : 'off',
    prepare({ dirs, extension, claude }) {
      writeJson(join(dirs.agent, 'claude-bridge.json'), { provider: { pathToClaudeCodeExecutable: claude, ...(preset === false ? { systemPromptPreset: false } : {}) } });
      return { args: load(extension, 'claude-bridge/claude-sonnet-5-5'), env: {} };
    },
  })),
};

export const PI_CLAUDE_CODE: Project = {
  id: 'pi-claude-code',
  name: 'earendil-works/pi-claude-code',
  source: { kind: 'git', repo: 'https://github.com/earendil-works/pi-claude-code.git', commit: 'd5b5e04c314d3452d357174d16d10dda34daa2d2' },
  homepage: 'https://github.com/earendil-works/pi-claude-code',
  variants: [],
  notMeasured: 'its Claude Code processes talk to a relay the extension starts on 127.0.0.1, whose upstream is fixed to https://api.anthropic.com ' +
    '(src/claude-cli.ts:940 and :989; only its own tests change it), and an `ANTHROPIC_BASE_URL` in the environment is refused (src/claude-cli.ts:564). ' +
    'Pointing Claude Code at the scripted API past the relay would not measure the project (it then rejects the answer: "final response differs from its incremental stream").',
  // The one diagnosis: its documented setup, with the command it documents, and nothing that redirects the relay.
  diagnosis: {
    id: 'diagnosis', setting: 'defaults', isDefault: true, context: 'other',
    prepare({ extension, claude }) { return { args: load(extension, 'claude-code/claude-sonnet-5-5'), env: { PI_CLAUDE_CODE_COMMAND: claude } }; },
  },
};

export const PROJECTS: Project[] = [OURS, BRIDGE, PI_CLAUDE_CODE];
