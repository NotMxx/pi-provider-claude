// Plays the scenarios that follow the conversation (`scenarios.ts` has their scripted answers and counts) in one host, for one project variant, once.
// What a run counts is a measurement, not a verdict: a run is `ok` when the scenario was played to its end (pi started, the prompts reached the
// scripted API, pi settled), whatever the counts say. A run that could not be played is not ok and says why.
import { EMAIL } from '../test/conformance/claude.ts';
import type { MockApi } from '../test/conformance/mock-api.ts';
import type { Host } from './hosts.ts';
import type { Plan } from './measure.ts';
import { countProcesses, scrubPaths } from './metrics.ts';
import type { PiProcess } from './pi-rpc.ts';
import type { Project, Variant } from './projects.ts';
import { checkScenario, prompts, replyFor } from './scenario.ts';
import {
  ABORT_PROMPT, AFTER_ABORT_PROMPT, AFTER_ABORT_REPLY, emailCounts, FINAL_ROUNDS_REPLY, MARK, QUIT_WAIT_MS, replyForAbort, replyForRounds, ROUNDS_PROMPT, roundsOutcome,
  type AbortRecord, type EmailRecord, type ExtraScenario, type QuitRecord, type RoundsRecord, type ScenarioRecord,
} from './scenarios.ts';
import { now, Session, sleep } from './session.ts';

/** How long pi is given to show the first words of the held answer before the abort is sent. */
const FIRST_WORDS_MS = 2000;

/** How long after the abort has settled the processes are counted: Claude Code needs a moment to end the turn it was in. */
const AFTER_ABORT_MS = 1000;

/** The text of the last assistant message of pi's events from `from` on, and how that message ended. */
function lastAnswer(pi: PiProcess, from: number): { text: string; stopReason: string } {
  const ended = pi.events.slice(from).filter((r) => r.type === 'message_end' && r.message?.role === 'assistant').at(-1);
  if (!ended) return { text: '', stopReason: 'none' };
  const content = ended.message.content;
  const text = typeof content === 'string' ? content : (content ?? []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
  return { text, stopReason: String(ended.message.stopReason ?? 'none') };
}

/** Whether the API has received a request that holds `needle`: waits up to `ms` for it. */
async function apiSaw(session: Session, needle: string, ms: number): Promise<boolean> {
  for (const end = now() + ms; now() < end; await sleep(20)) if (session.captured.some((c) => JSON.stringify(c.body).includes(needle))) return true;
  return false;
}

type Played = Pick<ScenarioRecord, 'ok' | 'error'> & { counts: any };

/** The first two prompts of the conversation, then pi closed; the scripted API's requests and the `claude` processes are counted by `count`. */
async function twoPrompts(session: Session, close: boolean): Promise<{ piExit: number | null; closedAt: number }> {
  session.answerWith((request) => replyFor('short', request));
  const [first, second] = prompts('short');
  const pi = session.start();
  let piExit: number | null = null;
  try {
    await session.ready(pi, 'pi', now());
    await session.ask(pi, 'first', first);
    await session.ask(pi, 'follow-up', second);
  } finally {
    if (close) piExit = await pi.close();
  }
  const problem = checkScenario(session.captured, ['first', 'first', 'follow-up']);
  if (problem) throw new Error(problem);
  return { piExit, closedAt: now() };
}

async function playEmail(session: Session, api: MockApi): Promise<EmailRecord['counts']> {
  await twoPrompts(session, true);
  return emailCounts(api.requests.map((r) => r.body), EMAIL);
}

async function playQuit(session: Session): Promise<QuitRecord['counts']> {
  const { piExit } = await twoPrompts(session, true);
  const runningAtExit = session.running();
  await sleep(QUIT_WAIT_MS);
  const log = session.claudeLog();
  return { started: log.starts.length, exitsLogged: log.exits.length, runningAtExit, runningAfter5s: session.running(), piExit };
}

async function playAbort(session: Session): Promise<AbortRecord['counts']> {
  session.answerWith(replyForAbort);
  const pi = session.start();
  let textShown = false;
  let abortSettled = false;
  let nextCompleted = false;
  let nextStopReason = 'none';
  let runningAfterAbort = 0;
  let runningAfterNext = 0;
  try {
    await session.ready(pi, 'pi', now());
    session.turn = 'abort';
    const from = pi.events.length;
    await pi.command({ type: 'prompt', message: ABORT_PROMPT });
    if (!(await apiSaw(session, MARK.abort, 30_000))) throw new Error('the first prompt never reached the scripted API');
    // The API's answer is open and has streamed its first words. Give pi a moment to show them, then abort: Claude Code may hand pi nothing until the answer is whole.
    textShown = await pi.waitFor((r) => r.type === 'message_update' && r.message?.role === 'assistant', FIRST_WORDS_MS, from, 'the first words of the answer').then(() => true, () => false);
    try {
      await pi.command({ type: 'abort' }, 30_000);
      await pi.waitFor((r) => r.type === 'agent_settled', 30_000, from, 'the end of the aborted turn');
      abortSettled = true;
    } catch { /* the abort did not settle: it is the measurement, and the next prompt shows what that left */ }
    await sleep(AFTER_ABORT_MS);
    runningAfterAbort = session.running();

    session.turn = 'after-abort';
    const next = pi.events.length;
    try {
      await pi.command({ type: 'prompt', message: AFTER_ABORT_PROMPT });
      await pi.waitFor((r) => r.type === 'agent_settled', 60_000, next, 'the end of the prompt after the abort');
      const answer = lastAnswer(pi, next);
      nextStopReason = answer.stopReason;
      nextCompleted = answer.stopReason === 'stop' && answer.text.includes(AFTER_ABORT_REPLY);
    } catch (error) {
      nextStopReason = /timed out/.test(String((error as Error).message)) ? 'timeout' : 'rejected';
    }
    runningAfterNext = session.running();
  } finally {
    await pi.close();
  }
  await sleep(QUIT_WAIT_MS);
  return { textShown, abortSettled, nextCompleted, nextStopReason, sessionsStarted: countProcesses(session.claudeLog().starts.map((s) => s.flags)).sessions, runningAfterAbort, runningAfterNext, runningAfterExit5s: session.running() };
}

async function playRounds(session: Session, api: MockApi): Promise<RoundsRecord['counts']> {
  session.answerWith(replyForRounds);
  const pi = session.start();
  try {
    await session.ready(pi, 'pi', now());
    const sentAt = now();
    const from = await session.send(pi, 'rounds', ROUNDS_PROMPT);
    const settledAt = now();
    const answer = lastAnswer(pi, from);
    const during = session.claudeLog().starts.filter((s) => s.at >= sentAt && s.at <= settledAt);
    const processes = countProcesses(during.map((s) => s.flags));
    return {
      ...roundsOutcome(api.requests.map((r) => r.body)), answered: answer.text.includes(FINAL_ROUNDS_REPLY), ended: answer.stopReason,
      sessionsDuringTurn: processes.sessions, probesDuringTurn: processes.probes,
    };
  } finally {
    await pi.close();
  }
}

/** Plays `scenario` once and returns its record. Never throws: a run that could not be played comes back not ok, with the reason. */
export async function runExtraScenario(plan: Plan, scenario: ExtraScenario, host: Host, project: Project, variant: Variant, extension: string, repeat: number, api: MockApi): Promise<ScenarioRecord> {
  const session = new Session(plan, host, variant, extension, api, 'short');
  const base = { host, project: project.id, variant: variant.id, repeat, starts: [] as string[] };
  let played: Played;
  try {
    const counts = scenario === 'email' ? await playEmail(session, api) : scenario === 'quit' ? await playQuit(session) : scenario === 'abort' ? await playAbort(session) : await playRounds(session, api);
    played = { ok: true, counts };
  } catch (error) {
    played = { ok: false, error: scrubPaths(String((error as Error).message ?? error)).slice(0, 400), counts: {} };
  }
  base.starts = session.claudeLog().starts.map((s) => s.flags);
  await session.destroy();
  return { scenario, ...base, ...played } as ScenarioRecord;
}
