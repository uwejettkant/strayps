// A stand-in for `ps` in a temporary directory, for the timeouts of strayps' helper programs. It
// reaches no process: it prints the table written next to it, or sleeps. Started through strayps'
// helper runner, it is that runner's own child, and only the runner ends it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { makeTmpDir } from './harness.js';

/**
 * What the stand-in does when it is called:
 * - `answers`: prints the table given to `setTable`, as `ps` does.
 * - `hangs`: sleeps, as `ps` does reading the command line of a process stuck in the kernel.
 * - `ignores-sigterm`: sleeps and ignores SIGTERM, as a stopped process does until it runs again.
 * - `leaves-pipe-open`: sleeps, and a process it started keeps its output open for 3 s after it ends.
 */
export type FakePsMode = 'answers' | 'hangs' | 'ignores-sigterm' | 'leaves-pipe-open';

export interface FakePs {
  /** Absolute path of the stand-in. */
  bin: string;
  /** What the next calls do; forgets the PIDs of the calls before. */
  setMode: (mode: FakePsMode) => void;
  /** What `answers` prints: `main` for `ps -A -ww -o pid,ppid,...`, `comm` for `ps -A -ww -o pid,comm`. */
  setTable: (main: string, comm: string) => void;
  /** PIDs of the calls since the last `setMode`, as the stand-in wrote them itself once it was ready. */
  pids: () => number[];
}

export function makeFakePs(): FakePs {
  const dir = makeTmpDir('strayps-fake-ps-');
  const bin = path.join(dir, 'ps');
  const pidFile = path.join(dir, 'pids');
  fs.writeFileSync(
    bin,
    [
      '#!/bin/sh',
      'dir=$(dirname "$0")',
      'mode=$(cat "$dir/mode")',
      // before the PID is written: a SIGTERM after that is ignored for sure
      "[ \"$mode\" = ignores-sigterm ] && trap '' TERM",
      'echo $$ >> "$dir/pids"',
      'case "$mode" in',
      '  hangs|ignores-sigterm) exec sleep 10 ;;',
      '  leaves-pipe-open) sleep 3 & exec sleep 10 ;;',
      'esac',
      'case "$4" in',
      '  pid,comm) cat "$dir/comm.txt" ;;',
      '  *) cat "$dir/main.txt" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const setMode = (mode: FakePsMode): void => {
    fs.writeFileSync(path.join(dir, 'mode'), mode);
    fs.rmSync(pidFile, { force: true });
  };
  const setTable = (main: string, comm: string): void => {
    fs.writeFileSync(path.join(dir, 'main.txt'), main);
    fs.writeFileSync(path.join(dir, 'comm.txt'), comm);
  };
  setTable('', '');
  setMode('answers');
  // The first start of a new program file can take long on macOS (it is checked once): longer than
  // the short timeouts of the tests, which then never saw the stand-in run
  execFileSync(bin, [], { stdio: 'ignore' });
  setMode('answers');
  const pids = (): number[] =>
    fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf-8').trim().split('\n').filter(Boolean).map(Number) : [];
  return { bin, setMode, setTable, pids };
}

/** True once no process has this PID any more (signal 0 only checks; the kill guard lets it pass). */
export async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const until = performance.now() + ms;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
    }
    if (performance.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
