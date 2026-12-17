// A throwaway gpg signing key for the tests of the pin scripts: gpg runs for real, in a scratch home that is removed when the file's tests end.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratch } from './scratch.ts';

/** A new key with no passphrase, its public key file, its fingerprint, and a maker of detached signatures. */
export function signer() {
  const home = scratch('ppc-gpg-');
  const env = { ...process.env, GNUPGHOME: home };
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Pin Test <pin@example.invalid>', 'ed25519', 'sign', 'never'], { env, stdio: 'ignore' });
  const fingerprint = execFileSync('gpg', ['--batch', '--with-colons', '--list-keys'], { env, encoding: 'utf8' }).split('\n').find((l) => l.startsWith('fpr:'))!.split(':')[9]!;
  const keyFile = join(home, 'key.asc');
  writeFileSync(keyFile, execFileSync('gpg', ['--batch', '--armor', '--export', fingerprint], { env }));
  const sign = (data: Buffer) => {
    writeFileSync(join(home, 'data'), data);
    execFileSync('gpg', ['--batch', '--yes', '--detach-sign', '--output', join(home, 'data.sig'), join(home, 'data')], { env, stdio: 'ignore' });
    return readFileSync(join(home, 'data.sig'));
  };
  return { fingerprint, keyFile, sign };
}
