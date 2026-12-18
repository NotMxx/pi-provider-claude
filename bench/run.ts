// `npm run bench`: installs the projects, runs the scenario through each, and writes bench/results/<date>.{json,md}.
//
// Phase 1 (network): pi, Gentle Shell (`gentle-pi` at the version in .github/gentle-shell-version.json), the projects (`--ignore-scripts`, each in
// its own new folder under the OS temp folder) and the pinned Claude Code binary are fetched. Phase 2 (no network): `measure.ts` runs inside a bubblewrap sandbox that has no network but
// loopback and no view of the real home folder, with a scratch HOME, a made-up sign-in and no credential in the environment.
// Without bubblewrap only our own extension runs, unless BENCH_UNSANDBOXED=1 says the other projects may run on the bare host.
//
// BENCH_REPEATS (a positive whole number, default 5), BENCH_SIZES (short,long), BENCH_HOSTS (pi,gentle-shell), BENCH_SCENARIOS (conversation,email,quit,abort,rounds);
// an invalid one stops the run at once, exit code 1. BENCH_ONLY (project ids, comma-separated), BENCH_UNSANDBOXED=1,
// BENCH_KEEP=1 (keep the install folders, `ppc-bench-*` in the OS temp folder, to look at them).
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CLAUDE_CODE_VERSION } from '../src/env.ts';
import { pinnedBinary } from '../test/conformance/claude.ts';
import { findPath, scrubPaths } from './metrics.ts';
import { HOST_NOTES } from './hosts.ts';
import type { Output, Plan } from './measure.ts';
import type { Diagnosis } from './probe.ts';
import { PROJECTS, type Project } from './projects.ts';
import { render, type Result } from './report.ts';
import { isPartial, readOptions } from './options.ts';
import { sandboxAvailable, sandboxed } from './sandbox.ts';

const PI_VERSION = '1.10.0';
const root = resolve(import.meta.dirname, '..');
const bench = import.meta.dirname;

const log = (text: string) => process.stderr.write(`${text}\n`);
// Checked before anything is installed or run: a bad setting ends the run here, with one line and exit code 1.
let options: ReturnType<typeof readOptions>;
try {
  options = readOptions(process.env);
} catch (error) {
  log(`bench: ${(error as Error).message}`);
  process.exit(1);
}
const { repeats, sizes, hosts, scenarios } = options;
const only = process.env.BENCH_ONLY?.split(',').map((s) => s.trim());

/** Runs a command to completion and returns its stdout; a failure throws with its stderr. */
function run(command: string, args: string[], cwd?: string): string {
  try {
    return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    throw new Error(`${command} ${args.join(' ')} failed: ${String((error as { stderr?: string }).stderr ?? error).trim().slice(-600)}`);
  }
}
const readJson = (file: string): any => JSON.parse(readFileSync(file, 'utf8'));
const created: string[] = [];
/** A new, empty folder under the OS temp folder; the run removes it at the end unless BENCH_KEEP=1. */
const fresh = (name: string) => { const dir = mkdtempSync(join(tmpdir(), `ppc-bench-${name}-`)); created.push(dir); return dir; };

/** Installs an npm package at an exact version, scripts off, into a new folder; returns the package's folder. */
function installNpm(name: string, version: string): { dir: string; packageDir: string; notes: Record<string, string | undefined> } {
  const dir = fresh(name.replace(/[^\w-]/g, '-'));
  run('npm', ['install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `${name}@${version}`]);
  const packageDir = join(dir, 'node_modules', name);
  const lock = readJson(join(dir, 'package-lock.json'));
  return { dir, packageDir, notes: {
    version: readJson(join(packageDir, 'package.json')).version,
    integrity: lock.packages?.[`node_modules/${name}`]?.integrity,
    gitHead: run('npm', ['view', `${name}@${version}`, 'gitHead']).trim() || undefined,
    agentSdk: sdkVersion(dir),
  } };
}

/** Installs a project from npm (an exact version) or an exact git commit, scripts off, into a new folder; returns the package's folder. */
function install(project: Project): { dir: string; packageDir: string; notes: Record<string, string | undefined> } {
  const source = project.source;
  if (source.kind === 'local') return { dir: root, packageDir: root, notes: { version: readJson(join(root, 'package.json')).version } };
  if (source.kind === 'npm') return installNpm(source.name, source.version);
  const dir = fresh(project.id);
  const checkout = join(dir, 'checkout');
  mkdirSync(checkout);
  run('git', ['init', '-q'], checkout);
  run('git', ['fetch', '-q', '--depth', '1', source.repo, source.commit], checkout);
  run('git', ['checkout', '-q', 'FETCH_HEAD'], checkout);
  if (run('git', ['rev-parse', 'HEAD'], checkout).trim() !== source.commit) throw new Error(`${project.id}: fetched commit is not ${source.commit}`);
  run('npm', ['ci', '--prefix', checkout, '--ignore-scripts', '--no-audit', '--no-fund']);
  return { dir: checkout, packageDir: checkout, notes: { version: readJson(join(checkout, 'package.json')).version, gitHead: source.commit, agentSdk: sdkVersion(checkout) } };
}

const sdkVersion = (dir: string): string | undefined => {
  const file = join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json');
  return existsSync(file) ? readJson(file).version : undefined;
};

/** The extension's entry file: the package's own `pi.extensions[0]`. */
const entryOf = (packageDir: string): string => join(packageDir, readJson(join(packageDir, 'package.json')).pi.extensions[0]);

function execute(argv: string[], sandbox: boolean, readonly: string[], writable: string[], scratch: string): Promise<number | null> {
  const launch = sandbox ? sandboxed(argv, readonly, writable) : { command: argv[0]!, args: argv.slice(1) };
  // Without the sandbox the child still gets nothing of the host's environment.
  const env = sandbox ? {} : { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: scratch, TMPDIR: scratch, LANG: 'C.UTF-8' };
  return new Promise((done) => { spawn(launch.command, launch.args, { env, stdio: ['ignore', 'inherit', 'inherit'] }).on('close', done); });
}

async function main(): Promise<void> {
  const selected = PROJECTS.filter((p) => !only || only.includes(p.id));
  if (selected.length === 0) throw new Error(`BENCH_ONLY names no known project (${PROJECTS.map((p) => p.id).join(', ')})`);
  const sandbox = sandboxAvailable();
  const unsandboxed = process.env.BENCH_UNSANDBOXED === '1';
  log(sandbox ? 'sandbox: bubblewrap (no network but loopback, no real home)' : unsandboxed ? 'sandbox: none (BENCH_UNSANDBOXED=1: third-party code runs on the bare host, with a scratch HOME and a clean environment only)' : 'sandbox: none available: only this checkout will run');

  log(`installing pi ${PI_VERSION}`);
  const piDir = fresh('pi');
  run('npm', ['install', '--prefix', piDir, '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `@earendil-works/pi-coding-agent@${PI_VERSION}`]);
  const piPackage = join(piDir, 'node_modules', '@earendil-works', 'pi-coding-agent');
  const piCli = join(piPackage, 'dist', 'bundle', 'cli.js');
  if (readJson(join(piPackage, 'package.json')).version !== PI_VERSION) throw new Error('installed pi is not the pinned version');

  log(`Claude Code ${CLAUDE_CODE_VERSION}: the pinned binary, from the extension's own verified download`);
  const claude = await pinnedBinary();

  const projects: Result['projects'] = [];
  const cells: Plan['cells'] = [];
  const diagnose: Plan['cells'] = [];
  const readonly = [root, piDir, dirname(claude)];

  // The hosts every cell runs in: pi as installed above, and Gentle Shell (`gentle-pi`, the version the contract tests pin), installed like the projects.
  const hostEntries: Result['hosts'] = [];
  let gentleShell: string | undefined;
  for (const id of hosts) {
    if (id === 'pi') { hostEntries.push({ id, name: 'pi', version: PI_VERSION, how: HOST_NOTES.pi }); continue; }
    const entry: Result['hosts'][number] = { id, name: 'Gentle Shell', how: HOST_NOTES[id] };
    hostEntries.push(entry);
    if (!sandbox && !unsandboxed) { entry.skipped = 'no sandbox on this machine (bubblewrap), and third-party code is not run without one; BENCH_UNSANDBOXED=1 overrides'; continue; }
    const version: string = readJson(join(root, '.github', 'gentle-shell-version.json'))['gentle-pi'];
    log(`installing gentle-pi@${version} (Gentle Shell)`);
    try {
      const installed = installNpm('gentle-pi', version);
      const launcher = join(installed.packageDir, 'bin', 'gentle-shell.mjs');
      if (!existsSync(launcher)) throw new Error('the package has no bin/gentle-shell.mjs');
      accessSync(piCli, constants.X_OK); // `GENTLE_SHELL_PI` runs the file itself, not through node
      entry.version = `gentle-pi ${installed.notes.version}`;
      gentleShell = launcher;
      readonly.push(installed.dir);
    } catch (error) {
      entry.skipped = `install failed: ${scrubPaths(String((error as Error).message)).slice(0, 300)}`;
    }
  }
  for (const project of selected) {
    const entry: Result['projects'][number] = { id: project.id, name: project.name, homepage: project.homepage, source: project.source, notMeasured: project.notMeasured, variants: project.variants.map(({ id, setting, isDefault, context }) => ({ id, setting, isDefault, context })) };
    projects.push(entry);
    if (project.source.kind !== 'local' && !sandbox && !unsandboxed) { entry.skipped = 'no sandbox on this machine (bubblewrap), and third-party code is not run without one; BENCH_UNSANDBOXED=1 overrides'; continue; }
    log(`installing ${project.name} (${project.source.kind === 'npm' ? `${project.source.name}@${project.source.version}` : project.source.kind === 'git' ? project.source.commit.slice(0, 12) : 'this checkout'})`);
    try {
      const installed = install(project);
      entry.installed = installed.notes;
      if (installed.dir !== root) readonly.push(installed.dir);
      const extension = entryOf(installed.packageDir);
      for (const variant of project.variants) cells.push({ project: project.id, variant: variant.id, extension });
      if (project.diagnosis) diagnose.push({ project: project.id, variant: project.diagnosis.id, extension });
    } catch (error) {
      entry.skipped = `install failed: ${scrubPaths(String((error as Error).message)).slice(0, 300)}`;
    }
  }

  const scratch = fresh('run');
  const planFile = join(scratch, 'plan.json');
  const outDir = join(scratch, 'out');
  mkdirSync(outDir);
  const running = hostEntries.filter((h) => !h.skipped).map((h) => h.id);
  const plan: Plan = { out: join(outDir, 'runs.json'), node: process.execPath, piCli, gentleShell, claude, repeats, sizes, hosts: running, scenarios, cells };
  writeFileSync(planFile, JSON.stringify(plan));
  const measuring = await execute([process.execPath, join(bench, 'measure.ts'), planFile], sandbox, [...readonly, planFile], [outDir], scratch);
  if (measuring !== 0) throw new Error(`measure.ts exited ${measuring}`);
  const output: Output = existsSync(plan.out) ? readJson(plan.out) : { runs: [], scenarios: [] };

  if (diagnose.length) {
    const probePlan = join(scratch, 'probe-plan.json');
    writeFileSync(probePlan, JSON.stringify({ ...plan, out: join(outDir, 'diagnosis.json'), cells: diagnose }));
    await execute([process.execPath, join(bench, 'probe.ts'), probePlan], sandbox, [...readonly, probePlan], [outDir], scratch);
    const findings: Diagnosis[] = existsSync(join(outDir, 'diagnosis.json')) ? readJson(join(outDir, 'diagnosis.json')) : [];
    for (const entry of projects) entry.diagnosis = findings.find((f) => f.project === entry.id);
  }

  const date = new Date().toISOString().slice(0, 10);
  // A run with fewer repeats, one size, some projects, one host or some scenarios is a look, not a result: it does not take the place of the full run's files.
  const stem = isPartial(options, only) ? `${date}-partial` : date;
  const git = (...args: string[]) => run('git', args, root).trim();
  const result: Result = {
    schema: 2, date, settings: { repeats, sizes, hosts, scenarios, sandbox: sandbox ? 'bubblewrap: no network but loopback, no real home' : unsandboxed ? 'none (BENCH_UNSANDBOXED=1)' : 'none' },
    environment: {
      os: `${platform()} ${release().split('-')[0]} ${arch()}`, cpu: `${cpus()[0]?.model.trim() ?? 'unknown'} x${cpus().length}`, node: process.version,
      pi: PI_VERSION, ...(hostEntries.find((h) => h.id === 'gentle-shell')?.version ? { 'gentle-pi': hostEntries.find((h) => h.id === 'gentle-shell')!.version!.replace('gentle-pi ', '') } : {}), claudeCode: CLAUDE_CODE_VERSION, 'pi-provider-claude': `${readJson(join(root, 'package.json')).version} at ${git('rev-parse', '--short', 'HEAD')}${git('status', '--porcelain', '--', 'src') ? ' (src modified)' : ''}`,
    },
    hosts: hostEntries, projects, runs: output.runs, scenarios: output.scenarios,
  };
  const text = JSON.stringify(result, null, 1);
  const leaked = findPath(text);
  if (leaked) throw new Error(`the raw numbers hold an absolute path (${leaked}); not written`);
  const dir = join(bench, 'results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${stem}.json`), `${text}\n`);
  const markdown = render(result);
  const leakedMd = findPath(markdown);
  if (leakedMd) throw new Error(`the report holds an absolute path (${leakedMd}); not written`);
  writeFileSync(join(dir, `${stem}.md`), markdown);
  log(`wrote bench/results/${stem}.md and .json`);
}

try {
  await main();
} finally {
  if (process.env.BENCH_KEEP === '1') log(`kept: ${created.join(' ')}`);
  else for (const dir of created) rmSync(dir, { recursive: true, force: true });
}
