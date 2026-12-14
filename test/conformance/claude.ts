// The real Claude Code for the conformance run: the pinned binary, downloaded once with the extension's own verified
// download into a cache folder (`PI_PROVIDER_CLAUDE_CONFORMANCE_CACHE`, default ~/.cache/pi-provider-claude-conformance),
// and run against the mock API with a made-up subscription sign-in. Every other request is sent to a proxy that does not
// exist, so a run never reaches Anthropic.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureBinary } from '../../src/binary.ts';
import { dataPaths, type DataPaths } from '../../src/env.ts';

const cache = process.env.PI_PROVIDER_CLAUDE_CONFORMANCE_CACHE ?? join(homedir(), '.cache', 'pi-provider-claude-conformance');

/** The pinned binary, downloaded and checked against its pin when it is not in the cache yet. */
export function pinnedBinary(): Promise<string> {
  return ensureBinary(dataPaths(cache), { say: (text) => process.stderr.write(`${text}\n`) });
}

/** Sends everything but the mock (on 127.0.0.1) to a closed port. Set after the download, which needs the network. */
export function sealNetwork(): void {
  process.env.HTTPS_PROXY = process.env.HTTP_PROXY = process.env.https_proxy = process.env.http_proxy = 'http://127.0.0.1:9';
  process.env.NO_PROXY = '127.0.0.1';
}

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const ORG = '00000000-0000-4000-8000-000000000002';

/**
 * A data folder signed in with a made-up subscription (the files Claude Code reads a sign-in from), and the binary to
 * give the service: a script that points the real binary at the mock, since the extension passes no `ANTHROPIC_*`
 * variable through.
 */
/** The made-up sign-in's account email, which Claude Code puts in front of the conversation unless the extension hides it. */
export const EMAIL = 'conformance@example.invalid';

export function fakeInstall(binary: string, apiUrl: string): { paths: DataPaths; binary: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'ppc-conformance-'));
  const paths = dataPaths(join(root, 'data'));
  mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  const expires = Date.now() + 365 * 86_400_000;
  writeFileSync(join(paths.configDir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-conformance-not-real', refreshToken: 'sk-ant-ort01-conformance-not-real', expiresAt: expires,
      refreshTokenExpiresAt: expires, scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'], subscriptionType: 'max',
      rateLimitTier: 'default_claude_max_20x', accountUuid: ACCOUNT, organizationUuid: ORG,
    },
  }), { mode: 0o600 });
  writeFileSync(join(paths.configDir, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: ACCOUNT, organizationUuid: ORG, emailAddress: EMAIL, billingType: 'stripe_subscription', organizationRole: 'admin', hasExtraUsageEnabled: true },
    userID: '0'.repeat(64),
  }), { mode: 0o600 });
  const wrapper = join(root, 'claude');
  writeFileSync(wrapper, `#!/bin/sh\nexport ANTHROPIC_BASE_URL='${apiUrl}'\nexec '${binary}' "$@"\n`);
  chmodSync(wrapper, 0o700);
  return { paths, binary: wrapper, root };
}
