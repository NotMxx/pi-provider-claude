// Claude Code puts the signed-in account's email in front of the first message of every conversation (a system
// reminder, for commit authorship). It reads the email from its config folder's `.claude.json`
// (`oauthAccount.emailAddress`), written when the owner signs in; without it, no email is sent. pi has its own git
// identity and does not need it.
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Removes the account email from Claude Code's config in `configDir`, keeping everything else. The file is written
 * only when it holds the email (after a sign-in), replaced whole so Claude Code never reads half of it. A missing,
 * linked, unreadable or unwritable file is left as it is: then the email is sent, and the turn still runs.
 */
export function hideAccountEmail(configDir: string) {
  const file = join(configDir, '.claude.json');
  let config: any;
  try {
    if (!lstatSync(file).isFile()) return;
    config = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  const account = config?.oauthAccount;
  if (!account || typeof account !== 'object' || !Object.hasOwn(account, 'emailAddress')) return;
  delete account.emailAddress;
  const next = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(next, JSON.stringify(config, null, 2), { mode: 0o600 });
    renameSync(next, file);
  } catch {
    rmSync(next, { force: true });
  }
}
