// Waits for a condition instead of sleeping a fixed time: a test that has to see something happen polls for it, so it is as
// fast as the machine allows and does not fail on a slow runner. A test of "nothing happens" still sleeps, on purpose.

/**
 * Polls `check` every 20 ms until it returns something other than `false`, `undefined`, `null`, `0` or `''`, and returns that
 * value. Throws "timed out after N ms waiting for <what>" after `timeoutMs` (15 seconds by default: a passing test never waits for
 * it, a loaded runner may need most of it).
 */
export async function until<T>(check: () => T | false | undefined | null | 0 | '' | Promise<T | false | undefined | null | 0 | ''>, what: string, timeoutMs = 15_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as T;
    if (Date.now() >= end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
