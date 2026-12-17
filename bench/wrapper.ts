// The `claude` wrapper every project is pointed at: it logs each start, then runs the one real binary against the scripted API.

export function wrapperScript(binary: string, apiUrl: string, log: string): string {
  // The line is put together in a variable and appended with one printf: a single write, so concurrent starts cannot interleave.
  // It holds the time and the flag names only (never their values).
  return [
    '#!/bin/sh',
    `flags=''`,
    `case "$1" in -*) ;; *) flags="$1 " ;; esac`,
    `for a in "$@"; do case "$a" in -*) flags="$flags\${a%%=*} " ;; esac; done`,
    `printf '%s\\t%s\\n' "$(date +%s%N)" "$flags" >> '${log}'`,
    `export ANTHROPIC_BASE_URL='${apiUrl}'`,
    `exec '${binary}' "$@"`,
    '',
  ].join('\n');
}
