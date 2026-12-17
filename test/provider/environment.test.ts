// The environment Claude Code is started with: no credential variable of pi's or of the call reaches it; proxies do.
import assert from 'node:assert/strict';
import { scriptTest as nodeTest } from '../fixtures/platform.ts';
import { setup, turn, user } from '../fixtures/fake-service.ts';

const test = (name: string, fn: () => void | Promise<void>) => nodeTest(name, { timeout: 15_000 }, fn);

test('no credential variable from pi or options.env reaches Claude Code; proxies do', async () => {
  const secrets = { ANTHROPIC_API_KEY: 'k1', ANTHROPIC_AUTH_TOKEN: 'k2', CLAUDE_CODE_OAUTH_TOKEN: 'k3', AWS_SECRET_ACCESS_KEY: 'k4', GH_TOKEN: 'k5', ANTHROPIC_BASE_URL: 'http://evil' };
  Object.assign(process.env, secrets);
  const env = setup([{ steps: [{ text: 'Hi.' }] }], { mode: 'ask' });
  try {
    const r = await turn(env, [user('Hi')], { env: { ...secrets, OPENAI_API_KEY: 'k6', HTTPS_PROXY: 'http://proxy:3128' } });
    assert.equal(r.msg.stopReason, 'stop');
    const spawned = env.log().find((l) => l.kind === 'spawn');
    for (const k of [...Object.keys(secrets), 'OPENAI_API_KEY']) assert.equal(spawned.env[k], undefined, k);
    assert.equal(spawned.env.HTTPS_PROXY, 'http://proxy:3128');
  } finally { for (const k of Object.keys(secrets)) delete process.env[k]; await env.service.close(); }
});
