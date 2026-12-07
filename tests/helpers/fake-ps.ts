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
 * - `answers-exit-1`: prints it and exits with 1, as `lsof` does when one of its PIDs is gone.
 * - `answers-then-hangs`: prints it, then sleeps, as `lsof` stuck at a process after the first ones.
 * - `hangs`: sleeps, as `ps` does reading the command line of a process stuck in the kernel.
 * - `hangs-briefly`: sleeps for 1 s, then ends without output.
 * - `ignores-sigterm`: sleeps and ignores SIGTERM, as a stopped process does until it runs again.
 * - `leaves-pipe-open`: sleeps, and a process it started keeps its output open for 3 s after it ends.
 * - `floods`: prints 1.1 MB.
 */
export type FakePsMode =
  | 'answers'
  | 'answers-exit-1'
  | 'answers-then-hangs'
  | 'hangs'
  | 'hangs-briefly'
  | 'ignores-sigterm'
  | 'leaves-pipe-open'
  | 'floods';

export interface FakePs {
  /** Absolute path of the stand-in. */
  bin: string;
  /** What the next calls do; forgets the PIDs of the calls before. */
  setMode: (mode: FakePsMode) => void;
  /** What `answers` prints: `main` for `ps -A -ww -o pid,ppid,...`, `comm` for `ps -A -ww -o pid,comm`. */
  setTable: (main: string, comm: string) => void;
  /** PIDs of the calls since the last `setMode`, as the stand-in wrote them itself once it was ready. */
  pids: () => number[];
  /** `LC_NUMERIC|LC_ALL|LC_CTYPE` as the last call saw them, `unset` for one that was not set. */
  lastLocale: () => string;
}

export function makeFakePs(): FakePs {
  const dir = makeTmpDir('strayps-fake-ps-');
  const bin = path.join(dir, 'ps');
  const pidFile = path.join(dir, 'pids');
  // Nothing but shell builtins until it is ready: each fork before that took time from the short
  // timeouts of the tests, under load enough to end it before it ran
  fs.writeFileSync(
    bin,
    [
      '#!/bin/sh',
      'dir=${0%/*}',
      'read -r mode < "$dir/mode"',
      "[ \"$mode\" = ignores-sigterm ] && trap '' TERM",
      'printf \'%s|%s|%s\\n\' "${LC_NUMERIC-unset}" "${LC_ALL-unset}" "${LC_CTYPE-unset}" > "$dir/locale"',
      // last: a SIGTERM after this is ignored for sure
      'echo $$ >> "$dir/pids"',
      'case "$mode" in',
      '  hangs|ignores-sigterm) exec sleep 5 ;;',
      '  hangs-briefly) exec sleep 1 ;;',
      '  leaves-pipe-open) sleep 3 & exec sleep 5 ;;',
      '  floods) exec head -c 1100000 /dev/zero ;;',
      'esac',
      'case "$4" in',
      '  pid,comm) cat "$dir/comm.txt" ;;',
      '  *) cat "$dir/main.txt" ;;',
      'esac',
      '[ "$mode" = answers-then-hangs ] && exec sleep 5',
      '[ "$mode" = answers-exit-1 ] && exit 1',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const setMode = (mode: FakePsMode): void => {
    fs.writeFileSync(path.join(dir, 'mode'), `${mode}\n`);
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
  const lastLocale = (): string => fs.readFileSync(path.join(dir, 'locale'), 'utf-8').trim();
  return { bin, setMode, setTable, pids, lastLocale };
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
