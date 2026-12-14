// What the model reads when a web tool call fails (`claude_web_search`, `claude_web_fetch`): the run's error kind said as
// whether it is permanent for the session, waits for a time, or may pass, and what to do. Without it a model (or a subagent
// or codemode script) cannot tell "never" from "later" and retries what will not work, and every retry is a request on the
// owner's plan or Extra Usage.
import { ClaudeRunError } from './run.ts';

const CONTINUE = 'continue without web results or tell the user.';
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * The error the model sees for a failed web call: a run error with its kind's advice added to its message (it stays a
 * `ClaudeRunError` of the same kind). A cancelled call and other errors (bad input) pass through, as nothing is to be said
 * about retrying them.
 */
export function forModel(error: unknown, signal?: AbortSignal): unknown {
  if (!(error instanceof ClaudeRunError) || signal?.aborted) return error;
  const text = sentence(error.message);
  switch (error.kind) {
    case 'billing':
    case 'unavailable':
      return new ClaudeRunError(error.kind, `${text} Permanent for this session. Do not retry this tool; ${CONTINUE}`);
    case 'limit': {
      if (/resets at/.test(error.message)) return new ClaudeRunError('limit', `${text} Temporary: wait until it resets. Do not retry this tool before then; ${CONTINUE}`);
      const said = /limit/i.test(error.message) ? text : `Claude Code hit a usage or rate limit (${error.message}).`;
      return new ClaudeRunError('limit', `${said} Temporary, but when it clears is not known. Do not retry this tool now; ${CONTINUE}`);
    }
    default:
      return new ClaudeRunError('failed', `${text} Temporary: this may work if retried once. If it fails again, do not retry this tool; ${CONTINUE}`);
  }
}
