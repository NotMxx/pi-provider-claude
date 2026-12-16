// The one diagnosis of a project that does not run through the scripted API: pi, in print mode, loads the project with its
// documented setup and a `claude` that redirects nothing, and the script reports how many requests the scripted API got and
// what pi said. Run inside the same sandbox as `measure.ts`:
//
//   node bench/probe.ts <plan.json>      (the plan's cells name the projects to probe; its `out` receives the findings)
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fakeInstall, sealNetwork } from '../test/conformance/claude.ts';
import { startMockApi } from '../test/conformance/mock-api.ts';
import type { Plan } from './measure.ts';
import { PROJECTS, type RunDirs } from './projects.ts';
import { scrubPaths } from './metrics.ts';

export interface Diagnosis { project: string; exit: number | null; requestsAtApi: number; said: string }

const plan: Plan = JSON.parse(readFileSync(process.argv[2]!, 'utf8'));
sealNetwork();
const api = await startMockApi();
const findings: Diagnosis[] = [];
for (const cell of plan.cells) {
  const project = PROJECTS.find((p) => p.id === cell.project)!;
  if (!project.diagnosis) continue;
  const made = fakeInstall(plan.claude, api.url);
  const dirs: RunDirs = { home: join(made.root, 'home'), agent: join(made.root, 'agent'), work: join(made.root, 'work'), tmp: join(made.root, 'tmp'), claudeConfig: made.paths.configDir, data: made.paths.data };
  for (const dir of [dirs.home, dirs.agent, dirs.work, dirs.tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const plain = join(made.root, 'claude-plain');
  writeFileSync(plain, `#!/bin/sh\nexec '${plan.claude}' "$@"\n`);
  chmodSync(plain, 0o700);
  const prepared = project.diagnosis.prepare({ dirs, extension: cell.extension, claude: plain });
  const proxy = 'http://127.0.0.1:9';
  const env = {
    PATH: `${dirname(plan.node)}:/usr/bin:/bin`, HOME: dirs.home, TMPDIR: dirs.tmp, LANG: 'C.UTF-8', PI_CODING_AGENT_DIR: dirs.agent,
    PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', PI_TELEMETRY: '0', CLAUDE_CONFIG_DIR: dirs.claudeConfig,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1', ...prepared.env,
  };
  api.requests.length = 0;
  const run = spawnSync(plan.node, [plan.piCli, '-ne', ...prepared.args, '-p', 'hello'], { env, cwd: dirs.work, input: '', timeout: 90_000, encoding: 'utf8' });
  const said = scrubPaths(`${run.stderr}${run.stdout}`.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Warning:')).join(' | ')).slice(0, 300);
  findings.push({ project: project.id, exit: run.status, requestsAtApi: api.requests.length, said });
  rmSync(made.root, { recursive: true, force: true });
}
await api.close();
writeFileSync(plan.out, JSON.stringify(findings));
