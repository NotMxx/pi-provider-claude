// The `claude` wrapper every project is pointed at: it logs each start, and runs the one real binary against the scripted API.

/**
 * The script. It logs the start and then `exec`s the binary, so the binary runs as the very process the project started: the same pid, the same stdin,
 * stdout and stderr, and every signal the project sends (SIGKILL included) reaches it unchanged, as when the project runs the binary directly.
 * Nothing is left to log an exit, so exits are not logged: whether a process is still running is looked up by its pid.
 *
 * The line is put together and appended with one printf: a single write, so concurrent starts cannot interleave. It holds the time, the pid (`$$`, which
 * the binary keeps after the `exec`) and the flag names (never their values):
 *
 *   <ns>\tstart\t<pid>\t<flags>
 */
export function wrapperScript(binary: string, apiUrl: string, log: string): string {
  return [
    '#!/bin/sh',
    `flags=''`,
    `case "$1" in -*) ;; *) flags="$1 " ;; esac`,
    `for a in "$@"; do case "$a" in -*) flags="$flags\${a%%=*} " ;; esac; done`,
    `printf '%s\\tstart\\t%s\\t%s\\n' "$(date +%s%N)" "$$" "$flags" >> '${log}'`,
    `export ANTHROPIC_BASE_URL='${apiUrl}'`,
    `exec '${binary}' "$@"`,
    '',
  ].join('\n');
}
