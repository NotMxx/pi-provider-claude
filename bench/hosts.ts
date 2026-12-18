// The two hosts the benchmark runs every project in: pi itself, and Gentle Shell (the npm package `gentle-pi`), whose launcher starts the same pi
// with its own home folder and its own package loaded. Both are driven the same way, in RPC mode, with the project's extension loaded by `-e`.
export const HOSTS = ['pi', 'gentle-shell'] as const;
export type Host = (typeof HOSTS)[number];

/** The programs a run starts, by absolute path. */
export interface HostTools {
  node: string;
  /** pi's own entry file (`dist/bundle/cli.js`), an executable script. */
  piCli: string;
  /** Gentle Shell's launcher (`bin/gentle-shell.mjs` of the installed `gentle-pi`); needed for the host `gentle-shell` only. */
  gentleShell?: string;
}

export interface Launch {
  command: string;
  args: string[];
  /** Variables the host needs on top of the run's confined environment. */
  env: Record<string, string>;
}

/**
 * The command that starts one pi in RPC mode in `host`, with the pi arguments that load the project's extension and select its model (`piArgs`,
 * then any extra, such as `--continue`). `agentDir` is pi's agent folder of the run: pi gets it as `PI_CODING_AGENT_DIR`, and Gentle Shell as its
 * isolated home (`GENTLE_SHELL_HOME`), from which it sets `PI_CODING_AGENT_DIR` itself.
 *
 * Gentle Shell runs through its launcher, `gentle-shell -- --mode rpc ...`: what follows `--` goes to pi, which is the one in `GENTLE_SHELL_PI`
 * (the same pi as in the host `pi`). `GENTLE_SHELL_NO_AUTO_SETUP=1` stops the launcher from provisioning a home that was never set up, which
 * downloads its companion packages: the run is offline, and the home holds only the project's own files. The launcher then loads its own
 * package with `-e`, after which pi's `-ne` keeps every other discovered extension out, so the run has this project's extension and Gentle Shell's.
 */
export function hostLaunch(host: Host, tools: HostTools, agentDir: string, piArgs: string[]): Launch {
  const rpc = ['--mode', 'rpc', '-ne', ...piArgs];
  if (host === 'pi') return { command: tools.node, args: [tools.piCli, ...rpc], env: {} };
  if (!tools.gentleShell) throw new Error('the host gentle-shell needs the path of its launcher');
  return {
    command: tools.node,
    args: [tools.gentleShell, '--', ...rpc],
    env: { GENTLE_SHELL_PI: tools.piCli, GENTLE_SHELL_HOME: agentDir, GENTLE_SHELL_NO_AUTO_SETUP: '1' },
  };
}

/** What the report says about how each host is started. */
export const HOST_NOTES: Record<Host, string> = {
  pi: '`pi --mode rpc -ne -e <project extension> --model <model>`',
  'gentle-shell': '`gentle-shell -- --mode rpc -ne -e <project extension> --model <model>` (`GENTLE_SHELL_PI` is the same pi; `GENTLE_SHELL_HOME` is a scratch folder; `GENTLE_SHELL_NO_AUTO_SETUP=1`: nothing is installed at run time, so Gentle Shell\'s companion packages are not loaded; the launcher loads the gentle-pi package itself)',
};
