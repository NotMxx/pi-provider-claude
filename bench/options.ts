// The run's settings from the environment, checked before anything is installed or run. A value that is not understood is an
// error, never a default: a bad repeat count must not end in an empty result written under the full run's file name.
import { SIZES, type Size } from './scenario.ts';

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

export function readOptions(env: Record<string, string | undefined>): { repeats: number; sizes: Size[] } {
  return { repeats: parseRepeats(env.BENCH_REPEATS), sizes: parseSizes(env.BENCH_SIZES) };
}
