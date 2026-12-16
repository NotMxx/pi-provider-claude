// CI's check that the tests ran: `npm test | node test/fixtures/require-tests.mjs` passes the runner's output through and fails unless
// its summary says tests ran and passed. A runner that finds no test file exits 0 with `tests 0` (this is what a quoted glob that
// the system's shell does not unquote did on Windows), and a run that died before its summary has none: both fail here, whatever
// the shell does with the exit code of the first command of a pipe.
// Node 22 prints the summary as TAP (`# tests 847`) when its output is not a terminal, and Node 24 as the spec reporter (`ℹ tests 847`).
import { fileURLToPath } from 'node:url';

const FIELDS = ['tests', 'pass', 'fail', 'cancelled'];

/** What is wrong with a run whose output is `text`, or undefined when tests ran and none of them failed. */
export function problem(text) {
  const counts = {};
  // The mark before the name is `#` or `ℹ` (read as other characters by a console with another encoding): up to three non-blank ones.
  for (const [, name, value] of text.matchAll(/^\S{1,3} (tests|pass|fail|cancelled) (\d+)\s*$/gm)) counts[name] = Number(value);
  const missing = FIELDS.filter((name) => counts[name] === undefined);
  if (missing.length) return `the test runner printed no summary of ${missing.join(', ')}: the run did not finish`;
  if (counts.tests === 0) return 'no test ran (the runner found no test file)';
  if (counts.pass === 0) return 'no test passed';
  if (counts.fail > 0 || counts.cancelled > 0) return `${counts.fail} failed and ${counts.cancelled} were cancelled`;
  return undefined;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { text += chunk; process.stdout.write(chunk); });
  process.stdin.on('end', () => {
    const wrong = problem(text);
    if (wrong) {
      process.stderr.write(`\nrequire-tests: ${wrong}\n`);
      process.exitCode = 1;
    }
  });
}
