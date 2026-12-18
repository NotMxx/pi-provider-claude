// The `claude` wrapper every project is pointed at: it logs each start and each exit, and runs the one real binary against the scripted API.

/**
 * The script. It does not `exec` the binary: it starts it, logs the start with the binary's own pid, waits for it, and logs the exit with its code, so the
 * log says which processes began and ended, and the benchmark can look each pid up to see whether it still runs. The binary keeps the wrapper's stdin
 * (a background command would otherwise get /dev/null), its stdout and stderr; a terminate, interrupt or hangup signal sent to the wrapper is passed on
 * to it; and the wrapper exits with its code (128 plus the signal number when a signal ended it, as a shell reports it).
 *
 * Each line is put together and appended with one printf: a single write, so concurrent runs cannot interleave. A line holds the time, the kind,
 * the pid and the flag names (never their values) or the exit code:
 *
 *   <ns>\tstart\t<pid>\t<flags>
 *   <ns>\texit\t<pid>\t<code>
 */
export function wrapperScript(binary: string, apiUrl: string, log: string): string {
  return [
    '#!/bin/sh',
    `flags=''`,
    `case "$1" in -*) ;; *) flags="$1 " ;; esac`,
    `for a in "$@"; do case "$a" in -*) flags="$flags\${a%%=*} " ;; esac; done`,
    `export ANTHROPIC_BASE_URL='${apiUrl}'`,
    `child=''`,
    `trap 'kill -TERM "$child" 2>/dev/null' TERM INT HUP`,
    'exec 3<&0',
    `'${binary}' "$@" <&3 3<&- &`,
    'child=$!',
    'exec 3<&-',
    `printf '%s\\tstart\\t%s\\t%s\\n' "$(date +%s%N)" "$child" "$flags" >> '${log}'`,
    'wait "$child"',
    'code=$?',
    '# A signal the wrapper caught ends the first wait at once: wait on, for the binary itself.',
    'while kill -0 "$child" 2>/dev/null; do wait "$child"; code=$?; done',
    `printf '%s\\texit\\t%s\\t%s\\n' "$(date +%s%N)" "$child" "$code" >> '${log}'`,
    'exit "$code"',
    '',
  ].join('\n');
}
