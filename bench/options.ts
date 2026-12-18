// The run's settings from the environment, checked before anything is installed or run. A value that is not understood is an
// error, never a default: a bad repeat count must not end in an empty result written under the full run's file name.
import { HOSTS, type Host } from './hosts.ts';
import { SIZES, type Size } from './scenario.ts';
import { SCENARIOS, type ScenarioId } from './scenarios.ts';

const DEFAULT_REPEATS = 5;

/** BENCH_REPEATS: a positive whole number (5 when unset). */
export function parseRepeats(value: string | undefined): number {
  if (value === undefined) return DEFAULT_REPEATS;
  const text = value.trim();
  const repeats = /^[1-9]\d*$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(repeats)) throw new Error(`BENCH_REPEATS must be a positive whole number, not ${JSON.stringify(value)}`);
  return repeats;
}

/** BENCH_SIZES: a comma-separated list of known sizes (all of them when unset), each once, in the order given. */
export function parseSizes(value: string | undefined): Size[] {
  if (value === undefined) return [...SIZES];
  const names = value.split(',').map((name) => name.trim());
  if (!names.every((name) => (SIZES as readonly string[]).includes(name))) throw new Error(`BENCH_SIZES must list sizes from: ${SIZES.join(', ')}; not ${JSON.stringify(value)}`);
  return [...new Set(names as Size[])];
}

/** BENCH_HOSTS: a comma-separated list of known hosts (both when unset), each once, in the order given. */
export function parseHosts(value: string | undefined): Host[] {
  if (value === undefined) return [...HOSTS];
  const names = value.split(',').map((name) => name.trim());
  if (!names.every((name) => (HOSTS as readonly string[]).includes(name))) throw new Error(`BENCH_HOSTS must list hosts from: ${HOSTS.join(', ')}; not ${JSON.stringify(value)}`);
  return [...new Set(names as Host[])];
}

/** BENCH_SCENARIOS: a comma-separated list of known scenarios (all of them when unset), each once, in the order given. */
export function parseScenarios(value: string | undefined): ScenarioId[] {
  if (value === undefined) return [...SCENARIOS];
  const names = value.split(',').map((name) => name.trim());
  if (!names.every((name) => (SCENARIOS as readonly string[]).includes(name))) throw new Error(`BENCH_SCENARIOS must list scenarios from: ${SCENARIOS.join(', ')}; not ${JSON.stringify(value)}`);
  return [...new Set(names as ScenarioId[])];
}

export interface Options { repeats: number; sizes: Size[]; hosts: Host[]; scenarios: ScenarioId[] }

export function readOptions(env: Record<string, string | undefined>): Options {
  return { repeats: parseRepeats(env.BENCH_REPEATS), sizes: parseSizes(env.BENCH_SIZES), hosts: parseHosts(env.BENCH_HOSTS), scenarios: parseScenarios(env.BENCH_SCENARIOS) };
}

/**
 * Whether a run is only a look, not a result: fewer than 5 repeats, one size, one host, some scenarios or some projects (`only`: BENCH_ONLY).
 * Its files are written as `<date>-partial.*`, so that they do not take the place of a full run's.
 */
export function isPartial(options: Options, only?: string[]): boolean {
  return options.repeats < DEFAULT_REPEATS || Boolean(only) || options.sizes.length < SIZES.length || options.hosts.length < HOSTS.length || options.scenarios.length < SCENARIOS.length;
}
