import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import { installKillGuard } from './helpers/kill-guard.js';

// No test may reach a real process (see tests/helpers/kill-guard.ts).
installKillGuard();

// Everything a test file creates in the temp directory, including the copies that rollbacks
// keep and whatever CLI child processes write, lands in one folder that is removed afterwards.
// Nothing outside it is ever cleaned up: a real strayps session on this machine keeps its
// own copies in the same system temp directory.
const suiteTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'strayps-suite-')));
process.env.TMPDIR = suiteTmp;
process.env.TMP = suiteTmp;
process.env.TEMP = suiteTmp;
// The global settings file lives under XDG_CONFIG_HOME: no test, and no CLI it starts, may read or
// write the one of the person running the suite
process.env.XDG_CONFIG_HOME = path.join(suiteTmp, 'xdg-config');

afterAll(() => {
  fs.rmSync(suiteTmp, { recursive: true, force: true });
});
