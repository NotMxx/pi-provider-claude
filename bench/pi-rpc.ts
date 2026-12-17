// A real pi in RPC mode, driven over stdin and stdout (pi's docs/rpc.md): one JSON record per line.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export interface PiRecord { type: string; [key: string]: any }

export class PiProcess {
  readonly events: PiRecord[] = [];
  stderr = '';
  exit: Promise<number | null>;
  /** Set before the waiters are woken by the exit, so that they (and any waiter registered later) see it. */
  private exited = false;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiters = new Set<() => void>();
  private pending = '';
  private counter = 0;

  constructor(command: string, args: string[], options: { env: Record<string, string>; cwd: string }) {
    this.child = spawn(command, args, { env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      this.pending += chunk;
      for (let nl = this.pending.indexOf('\n'); nl >= 0; nl = this.pending.indexOf('\n')) {
        const line = this.pending.slice(0, nl).replace(/\r$/, '');
        this.pending = this.pending.slice(nl + 1);
        try { this.events.push(JSON.parse(line)); } catch { /* a stray line is not a record */ }
      }
      for (const wake of [...this.waiters]) wake();
    });
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-20_000); });
    this.child.stdin.on('error', () => { /* the process is gone: `exit` says so */ });
    this.exit = new Promise((resolve) => this.child.on('close', (code) => { this.exited = true; resolve(code); for (const wake of [...this.waiters]) wake(); }));
  }

  /** Resolves with the first record from index `from` on that satisfies `test`, or rejects after `ms` or when pi exits. */
  waitFor(test: (record: PiRecord) => boolean, ms: number, from = 0, what = 'a record'): Promise<PiRecord> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
      const check = () => {
        const found = this.events.slice(from).find(test);
        if (found) finish(undefined, found);
        else if (this.exited) finish(new Error(`pi exited while waiting for ${what}: ${this.stderr.trim().split('\n').slice(-3).join(' | ')}`));
      };
      const finish = (error?: Error, record?: PiRecord) => { clearTimeout(timer); this.waiters.delete(check); if (error) reject(error); else resolve(record!); };
      this.waiters.add(check);
      check();
    });
  }

  /** Sends a command and resolves with its response record. */
  async command(command: { type: string; [key: string]: unknown }, ms = 30_000): Promise<PiRecord> {
    const id = `bench-${++this.counter}`;
    const from = this.events.length;
    this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    const response = await this.waitFor((r) => r.type === 'response' && r.id === id, ms, from, `the ${command.type} response`);
    if (!response.success) throw new Error(`${command.type} failed: ${response.error}`);
    return response;
  }

  /** Closes stdin, as pi's docs ask for an orderly shutdown, and waits for it to exit (killed after `ms`). */
  async close(ms = 20_000): Promise<number | null> {
    this.child.stdin.end();
    const timer = setTimeout(() => this.child.kill('SIGTERM'), ms);
    const killer = setTimeout(() => this.child.kill('SIGKILL'), ms + 5000);
    try { return await this.exit; } finally { clearTimeout(timer); clearTimeout(killer); }
  }
}
