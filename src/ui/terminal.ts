import type { MonitorSession } from '../core/session.js';
import { type CommandResult, completeInput, parseCommand, runCommand } from './commands.js';
import { createPalette, type Palette, sanitize } from './format.js';
import { type Frame, type FrameNotice, renderFrame } from './frame.js';

export { type Frame, type FrameNotice, type FrameView, renderFrame } from './frame.js';

// --- Interactive controller ---------------------------------------------------------------------

export interface TtyInput {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  setEncoding?: (encoding: BufferEncoding) => unknown;
  resume: () => unknown;
  pause: () => unknown;
  on: (event: 'data', listener: (chunk: string | Buffer) => void) => unknown;
  off: (event: 'data', listener: (chunk: string | Buffer) => void) => unknown;
}

export interface TtyOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write: (data: string) => unknown;
  on: (event: 'resize', listener: () => void) => unknown;
  off: (event: 'resize', listener: () => void) => unknown;
}

export interface TerminalUIOptions {
  session: MonitorSession;
  stdin: TtyInput;
  stdout: TtyOutput;
  version: string;
  dashboardUrl?: string | null;
  demo?: boolean;
  color?: boolean;
  truecolor?: boolean;
  /** Called once when the user asks to quit (exit command, Ctrl+C, Ctrl+D). */
  onExit: (reason: 'command' | 'ctrl-c' | 'ctrl-d') => void;
}

const ESC = '\u001b';
const ENTER_SCREEN = `${ESC}[?1049h${ESC}[?7l${ESC}[2J${ESC}[H`;
const LEAVE_SCREEN = `${ESC}[?7h${ESC}[?25h${ESC}[?1049l`;
const RENDER_INTERVAL_MS = 40;

/**
 * Full-screen live view of strayps with a command line at the bottom.
 * Shows what the web dashboard shows, from the same session, and is where its actions are.
 */
export class TerminalUI {
  private readonly session: MonitorSession;
  private readonly stdin: TtyInput;
  private readonly stdout: TtyOutput;
  private readonly palette: Palette;
  private readonly options: TerminalUIOptions;

  private active = false;
  private exitRequested = false;
  private input = '';
  private notice: FrameNotice | null = null;
  private confirm: NonNullable<CommandResult['confirm']> | null = null;
  private overlay: 'help' | 'processes' | null = null;
  private history: string[] = [];
  private historyIndex = -1;
  private renderTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;

  private readonly onData = (chunk: string | Buffer) => this.handleInput(chunk.toString());
  private readonly onResize = () => this.renderNow();
  private readonly onUpdate = () => this.requestRender();

  constructor(options: TerminalUIOptions) {
    this.options = options;
    this.session = options.session;
    this.stdin = options.stdin;
    this.stdout = options.stdout;
    this.palette = createPalette(options.color ?? true, options.truecolor ?? false);
  }

  public isActive(): boolean {
    return this.active;
  }

  public start(): void {
    if (this.active) return;
    this.active = true;
    this.stdin.setRawMode?.(true);
    this.stdin.setEncoding?.('utf8');
    this.stdin.resume();
    this.stdin.on('data', this.onData);
    this.stdout.on('resize', this.onResize);
    this.session.on('update', this.onUpdate);
    this.session.on('event', this.onUpdate);
    this.stdout.write(ENTER_SCREEN);
    this.tickTimer = setInterval(() => this.requestRender(), 1000);
    this.tickTimer.unref();
    this.renderNow();
  }

  /** Restores the terminal. Safe to call more than once and from exit handlers. */
  public stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.renderTimer = null;
    this.tickTimer = null;
    this.session.off('update', this.onUpdate);
    this.session.off('event', this.onUpdate);
    this.stdout.off('resize', this.onResize);
    this.stdin.off('data', this.onData);
    try {
      this.stdin.setRawMode?.(false);
    } catch {
      // The terminal may already be gone
    }
    this.stdin.pause();
    this.stdout.write(LEAVE_SCREEN);
  }

  private requestRender(): void {
    if (!this.active || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.renderNow();
    }, RENDER_INTERVAL_MS);
    this.renderTimer.unref();
  }

  public renderNow(): void {
    if (!this.active) return;
    const frame = this.currentFrame();
    // One write per frame; synchronized-output markers avoid tearing where supported.
    this.stdout.write(
      `${ESC}[?2026h${ESC}[?25l${ESC}[H${frame.lines.join(`${ESC}[K\r\n`)}${ESC}[K${ESC}[${frame.cursor.row};${frame.cursor.col}H${ESC}[?25h${ESC}[?2026l`,
    );
  }

  private currentFrame(): Frame {
    return renderFrame({
      snapshot: this.session.getSnapshot(),
      cols: this.stdout.columns ?? 80,
      rows: this.stdout.rows ?? 24,
      version: this.options.version,
      dashboardUrl: this.options.dashboardUrl ?? null,
      demo: this.options.demo ?? false,
      input: this.input,
      notice: this.notice,
      confirmPrompt: this.confirm?.prompt ?? null,
      confirmDetails: this.confirm?.details ?? null,
      confirmEffect: this.confirm?.effect ?? 'end',
      overlay: this.overlay,
      palette: this.palette,
      now: Date.now(),
    });
  }

  /** Feeds raw terminal input (keys, pasted text, escape sequences) into the UI. */
  public handleInput(chunk: string): void {
    if (!this.active) return;
    let i = 0;
    while (i < chunk.length && this.active) {
      const ch = chunk[i];
      if (ch === ESC) {
        const next = chunk[i + 1];
        if (next === '[' || next === 'O') {
          let j = i + 2;
          while (j < chunk.length) {
            const code = chunk.charCodeAt(j);
            if (code >= 0x40 && code <= 0x7e) break;
            j++;
          }
          this.handleEscapeSequence(chunk.slice(i, j + 1));
          i = j + 1;
          continue;
        }
        this.handleKey('escape');
        i += 1;
        continue;
      }
      // Surrogate pairs (emoji etc.) arrive as two UTF-16 code units
      const codePoint = chunk.codePointAt(i) ?? 0;
      const char = String.fromCodePoint(codePoint);
      this.handleChar(char, codePoint);
      i += char.length;
    }
    this.requestRender();
  }

  private handleEscapeSequence(sequence: string): void {
    if (this.dismissOverlay()) return;
    if (this.confirm) {
      this.cancelConfirm();
      return;
    }
    if (sequence === `${ESC}[A` || sequence === `${ESC}OA`) {
      if (this.history.length === 0) return;
      this.historyIndex = Math.min(this.history.length - 1, this.historyIndex + 1);
      this.input = this.history[this.historyIndex];
    } else if (sequence === `${ESC}[B` || sequence === `${ESC}OB`) {
      this.historyIndex = Math.max(-1, this.historyIndex - 1);
      this.input = this.historyIndex === -1 ? '' : this.history[this.historyIndex];
    }
    // Everything else (cursor keys, function keys, mouse reports) is ignored
  }

  private handleKey(key: 'escape'): void {
    if (this.dismissOverlay()) return;
    if (this.confirm) {
      this.cancelConfirm();
      return;
    }
    if (key === 'escape') {
      this.input = '';
      this.notice = null;
    }
  }

  private handleChar(char: string, code: number): void {
    // Ctrl+C always quits, whatever state the UI is in
    if (code === 0x03) {
      this.requestExit('ctrl-c');
      return;
    }
    if (this.dismissOverlay()) return;

    if (this.confirm) {
      // Everything that ends must have been on the screen: with lines cut off, yes is not taken
      const hidden = char === 'y' || char === 'Y' ? this.currentFrame().hiddenConfirmDetails : 0;
      const pending = this.confirm;
      this.confirm = null;
      if (hidden > 0) {
        this.notice = {
          text: `Nothing was ${pending.effect === 'hold' ? 'paused' : 'ended'}: ${hidden} of the processes did not fit on the screen. Make the terminal taller and ask again.`,
          level: 'warn',
        };
      } else if (char === 'y' || char === 'Y') {
        this.applyResult(pending.run());
      } else {
        this.notice = { text: 'Cancelled — nothing was changed', level: 'info' };
      }
      return;
    }

    if (code === 0x04) {
      // Ctrl+D on an empty line quits, like a shell
      if (this.input.length === 0) this.requestExit('ctrl-d');
      return;
    }
    if (code === 0x0d || code === 0x0a) {
      this.submit();
      return;
    }
    if (code === 0x7f || code === 0x08) {
      this.input = Array.from(this.input).slice(0, -1).join('');
      return;
    }
    if (code === 0x15) {
      this.input = '';
      return;
    }
    if (code === 0x17) {
      this.input = this.input.replace(/\S*\s*$/, '');
      return;
    }
    if (code === 0x0c) {
      this.stdout.write(`${ESC}[2J`);
      return;
    }
    if (code === 0x09) {
      const completion = completeInput(this.session, this.input);
      this.input = completion.input;
      this.notice =
        completion.candidates.length > 0
          ? { text: completion.candidates.map(sanitize).join('   '), level: 'info' }
          : null;
      return;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return; // other control characters
    }
    if (Array.from(this.input).length < 512) {
      this.input += char;
    }
  }

  private dismissOverlay(): boolean {
    if (!this.overlay) return false;
    this.overlay = null;
    return true;
  }

  private cancelConfirm(): void {
    this.confirm = null;
    this.notice = { text: 'Cancelled — nothing was changed', level: 'info' };
  }

  private submit(): void {
    const line = this.input.trim();
    this.input = '';
    this.historyIndex = -1;
    if (!line) {
      this.notice = null;
      return;
    }
    if (this.history[0] !== line) {
      this.history.unshift(line);
      if (this.history.length > 50) this.history.length = 50;
    }
    this.applyResult(runCommand(this.session, parseCommand(line)));
  }

  private applyResult(result: ReturnType<typeof runCommand>): void {
    if (result.exit) {
      this.requestExit('command');
      return;
    }
    if (result.confirm) {
      this.confirm = result.confirm;
      this.notice = null;
      return;
    }
    if (result.showHelp) {
      this.overlay = 'help';
      this.notice = null;
      return;
    }
    if (result.showStatus) {
      this.overlay = 'processes';
      this.notice = null;
      return;
    }
    this.notice = result.message ? { text: result.message, level: result.level } : null;
  }

  private requestExit(reason: 'command' | 'ctrl-c' | 'ctrl-d'): void {
    if (this.exitRequested) return;
    this.exitRequested = true;
    this.notice = { text: 'Shutting down…', level: 'info' };
    this.options.onExit(reason);
  }
}
