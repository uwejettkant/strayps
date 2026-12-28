import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const htmlPath = path.resolve(__dirname, '../src/ui/public/index.html');
const html = fs.readFileSync(htmlPath, 'utf-8');
const packageVersion = (JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf-8')) as { version: string }).version;

interface FakeElement {
  id: string;
  textContent: string;
  innerHTML: string;
  innerHtmlWrites: number;
  className: string;
  open: boolean;
  returnValue: string;
  content: string;
  listeners: Record<string, Array<(event: unknown) => unknown>>;
  attributes: Record<string, string>;
  /** Set by the script; a stand-in element starts without it (undefined), like a missing attribute. */
  hidden?: boolean;
  style: Record<string, string>;
  contains: (node: unknown) => boolean;
}

interface FakeSelection {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt: (index: number) => { startContainer: unknown; endContainer: unknown };
}

/**
 * Runs the dashboard's own script against a minimal stand-in for the DOM.
 * Enough to call `renderStatus` and read the markup it produces; no browser needed.
 */
function loadDashboard() {
  const script = html.match(/<script nonce="__STRAYPS_NONCE__">([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error('inline dashboard script not found');

  const elements = new Map<string, FakeElement>();
  const requests: Array<{ url: string; init?: { method?: string; headers?: Record<string, string>; body?: string } }> = [];
  const documentListeners: Record<string, Array<(event: unknown) => unknown>> = {};
  let currentSelection: FakeSelection | null = null;

  const makeElement = (id: string): FakeElement & Record<string, unknown> => {
    let rawInnerHtml = '';
    const el: FakeElement & Record<string, unknown> = {
      id,
      textContent: '',
      get innerHTML() {
        return rawInnerHtml;
      },
      set innerHTML(value: string) {
        rawInnerHtml = value;
        el.innerHtmlWrites += 1;
      },
      innerHtmlWrites: 0,
      className: '',
      open: false,
      returnValue: '',
      content: '',
      listeners: {},
      attributes: {},
      contains(node: unknown) {
        return node === el || (Boolean(node) && typeof node === 'object' && (node as { parentId?: string }).parentId === id);
      },
      addEventListener(name: string, fn: (event: unknown) => unknown) {
        (this.listeners[name] ??= []).push(fn);
      },
      getAttribute(name: string) {
        return this.attributes[name] ?? null;
      },
      getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }),
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      classList: { toggle() {}, add() {}, remove() {} },
      style: {},
    };
    return el;
  };

  const getElementById = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id)!;
  };

  const streams: FakeEventSource[] = [];
  class FakeEventSource {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) {
      streams.push(this);
    }
  }

  const context = vm.createContext({
    console,
    setTimeout,
    Element: class {},
    HTMLDialogElement: { prototype: { closedBy: 'any' } },
    HTMLButtonElement: { prototype: {} },
    EventSource: FakeEventSource,
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      requests.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true, status: null, pausedPids: [], resumedPids: [] }) };
    },
    document: {
      getElementById,
      getSelection: () => currentSelection,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener(name: string, fn: (event: unknown) => unknown) {
        (documentListeners[name] ??= []).push(fn);
      },
    },
  });

  vm.runInContext(script, context);
  const api = context as unknown as {
    renderStatus: (state: unknown) => void;
    esc: (value: unknown) => string;
  };
  const setSelection = (selection: FakeSelection | null) => {
    currentSelection = selection;
    for (const fn of documentListeners.selectionchange ?? []) fn({});
  };
  return {
    api,
    context: context as Record<string, unknown>,
    elements,
    getElementById,
    requests,
    documentListeners,
    streams,
    setSelection,
  };
}

const HOSTILE = `<img src=x onerror="fetch('/api/panic',{method:'POST'})">`;

function stateWith(overrides: Record<string, unknown> = {}) {
  return {
    rootDir: '/work/repo',
    config: { agents: [], limits: { mcpSilenceTimeoutSec: 45, staleSessionHours: 6 } },
    events: [],
    processes: [],
    timestamp: 0,
    ...overrides,
  };
}

describe('dashboard page', () => {
  it('contains no inline event handlers and no script without the nonce', () => {
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    const scripts = html.match(/<script\b[^>]*>/gi) ?? [];
    expect(scripts).toEqual(['<script nonce="__STRAYPS_NONCE__">']);
    expect(html.match(/<style\b[^>]*>/gi)).toEqual(['<style nonce="__STRAYPS_NONCE__">']);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    // the version is filled in by the server from package.json, never written into the page
    expect(html).toContain('v__STRAYPS_VERSION__');
    expect(html).not.toContain(`v${packageVersion}`);
  });

  it('is a view only: no token, no buttons, no dialogs, and its script only reads', async () => {
    // the page held the token for the kill route, and any local process could load the page
    expect(html).not.toContain('leash-token');
    expect(html).not.toContain('__STRAYPS_TOKEN__');
    expect(html).not.toMatch(/<(button|dialog|form|input|textarea)\b/i);
    expect(html).not.toContain('data-action');
    expect(html).toContain('use the terminal');

    const { api, requests, documentListeners } = loadDashboard();
    api.renderStatus(
      stateWith({
        processes: [{ pid: 4711, status: 'FROZEN', category: 'agent', cmd: 'claude', memoryMb: 1, cpu: 0, inWatchedRepo: false }],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(documentListeners.click ?? []).toEqual([]);
    expect(requests.map((r) => r.url)).toEqual(['/api/status']);
    expect(requests.every((r) => (r.init?.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('escapes every character that could start markup', () => {
    const { api } = loadDashboard();
    expect(api.esc(`<a href="x" onclick='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;',
    );
    expect(api.esc(undefined)).toBe('');
    expect(api.esc(0)).toBe('0');
  });

  it('renders hostile event messages, types and severities as text', () => {
    const { api, getElementById } = loadDashboard();
    api.renderStatus(
      stateWith({
        events: [
          { id: '1', type: 'process-alert', severity: 'warn', timestamp: 0, message: `PID 7 ${HOSTILE}` },
          { id: '2', type: `x"><script>alert(1)</script>`, severity: `"><b>`, timestamp: 0, message: `'"><svg onload=alert(1)>` },
        ],
      }),
    );

    const markup = getElementById('activity-list').innerHTML;
    expect(markup).not.toContain('<img');
    expect(markup).not.toContain('<script');
    expect(markup).not.toContain('<svg');
    expect(markup).not.toContain('<b>');
    expect(markup).toContain('&lt;img src=x onerror=&quot;fetch(&#39;/api/panic&#39;');
    expect(markup).not.toContain('onclick');
    // every attribute value is still enclosed by its quotes
    for (const value of markup.match(/="[^"]*"/g) ?? []) {
      expect(value).not.toMatch(/[<>]/);
    }
  });

  it('renders hostile process command lines, directories and reasons as text', () => {
    const { api, getElementById } = loadDashboard();
    api.renderStatus(
      stateWith({
        processes: [
          {
            pid: 4711,
            status: `STALE"><img src=x onerror=alert(1)>`,
            category: `<i>mcp</i>`,
            cmd: `node ${HOSTILE}`,
            cwd: `/tmp/${HOSTILE}`,
            reason: HOSTILE,
            host: `<u>VS Code</u>`,
            uptime: `<s>1d</s>`,
            memoryMb: 12.5,
            cpu: `<b>9</b>`,
            inWatchedRepo: false,
          },
          { pid: `1); alert(1); (`, status: 'ACTIVE', category: 'agent', cmd: 'claude', memoryMb: 1, cpu: 0, inWatchedRepo: true },
        ],
      }),
    );

    const markup = getElementById('process-list').innerHTML;
    // a CPU value that is not a number shows as 0, never as markup
    expect(markup).toContain('CPU: 0.0%');
    for (const tag of ['<img', '<i>', '<u>', '<s>', '<b>', '<script']) {
      expect(markup, tag).not.toContain(tag);
    }
    expect(markup).toContain('PID 4711');
    // a PID that is not a number can never become one in the markup
    expect(markup).toContain('PID 0');
    expect(markup).not.toContain('alert(1); (');
    for (const value of markup.match(/="[^"]*"/g) ?? []) {
      expect(value).not.toMatch(/[<>]/);
    }
  });

  it('shows bidirectional controls in command lines as "?", as the terminal does', () => {
    // "‮" turns "evil.exe" around on screen; the terminal neutralized it, the page did not
    // (safety review, 21.11.2026)
    const { api, getElementById } = loadDashboard();
    api.renderStatus(
      stateWith({
        processes: [{ pid: 1, status: 'ACTIVE', category: 'agent', cmd: 'node a‮gnp.exe ⁦x⁩', cwd: '/w‏', memoryMb: 1, cpu: 0 }],
      }),
    );
    const markup = getElementById('process-list').innerHTML;
    expect(markup).not.toMatch(/[؜‎‏‪-‮⁦-⁩]/);
    expect(markup).toContain('a?gnp.exe ?x?');

    // every one of them, the marks and isolates too, as sanitize() does in the terminal
    const every = '؜‎‏‪‫‬‭‮⁦⁧⁨⁩';
    api.renderStatus(
      stateWith({ processes: [{ pid: 2, status: 'ACTIVE', category: 'agent', cmd: `node ${every}`, memoryMb: 1, cpu: 0 }] }),
    );
    const all = getElementById('process-list').innerHTML;
    expect(all).not.toMatch(/[؜‎‏‪-‮⁦-⁩]/);
    expect(all).toContain(`node ${'?'.repeat(12)}`);
  });

  it('shows the repository path and the settings as text, never as markup', () => {
    // .strayps.json can be written by the agent being watched, and the path names a directory
    const { api, getElementById } = loadDashboard();
    api.renderStatus(
      stateWith({
        rootDir: `/work/${HOSTILE}`,
        config: { agents: ['vibe', `<b>x</b>`], limits: { mcpSilenceTimeoutSec: `<i>45</i>`, staleSessionHours: `<u>6</u>` } },
      }),
    );
    for (const [id, text] of [
      ['repo-path', `/work/${HOSTILE}`],
      ['agent-names', 'vibe, <b>x</b>'],
    ] as const) {
      expect(getElementById(id).textContent, id).toBe(text);
      expect(getElementById(id).innerHTML, id).toBe('');
    }
    const limit = getElementById('metric-silence-limit');
    expect(limit.textContent).toContain('orphaned for <i>45</i>s');
    expect(limit.textContent).toContain('older than <u>6</u>h');
    expect(limit.innerHTML).toBe('');
  });

  it('says that there is no current repository, and shows the notice only then', () => {
    // The notice is part of the page, not generated: the script only shows or hides it
    expect(html).toMatch(
      /<p id="repo-note"[^>]*\shidden>\s*No current repository: no session is protected and pause is off\.\s*Start strayps in the repository you work in, or use/,
    );
    const { api, getElementById } = loadDashboard();
    api.renderStatus(stateWith({ rootDir: null }));
    expect(getElementById('repo-note').hidden).toBe(false);
    expect(getElementById('repo-path').textContent).toBe('');

    api.renderStatus(stateWith());
    expect(getElementById('repo-note').hidden).toBe(true);
    expect(getElementById('repo-path').textContent).toBe('/work/repo');
  });

  it('renders what its event stream sends, and never runs a message as code', () => {
    const { api, context, getElementById, streams } = loadDashboard();
    expect(streams.map((s) => s.url)).toEqual(['/api/events']);
    const [stream] = streams;

    stream.onmessage!({
      data: JSON.stringify({
        type: 'status',
        status: stateWith({ processes: [{ pid: 4711, status: 'ACTIVE', category: 'agent', cmd: `claude ${HOSTILE}`, memoryMb: 1, cpu: 0 }] }),
      }),
    });
    const markup = getElementById('process-list').innerHTML;
    expect(markup).toContain('PID 4711');
    expect(markup).not.toContain('<img');

    // a message that is not JSON is dropped, never evaluated, and leaves the view as it was
    stream.onmessage!({ data: '(globalThis.pwned = true, {"status": null})' });
    stream.onmessage!({ data: '{"status": ' });
    expect(context.pwned).toBeUndefined();
    expect(getElementById('process-list').innerHTML).toBe(markup);

    stream.onerror!();
    expect(getElementById('connection-text').textContent).toBe('stream: reconnecting...');
    stream.onopen!();
    expect(getElementById('connection-text').textContent).toBe('stream: connected');
    // the view is still the one the stream sent
    api.renderStatus(null);
    expect(getElementById('process-list').innerHTML).toBe(markup);
  });

  it('labels a process by where it really runs, and never as safe to kill', () => {
    const { api, getElementById } = loadDashboard();
    const proc = { status: 'ACTIVE', category: 'agent', cmd: 'claude', memoryMb: 1, cpu: 1 };
    api.renderStatus(
      stateWith({
        processes: [
          { ...proc, pid: 1, inWatchedRepo: true, pauseTarget: true },
          { ...proc, pid: 2, inWatchedRepo: false, status: 'STALE' },
          { ...proc, pid: 3, inWatchedRepo: false, host: 'detached', status: 'FROZEN', category: 'mcp' },
          { ...proc, pid: 4, inWatchedRepo: true, pauseTarget: true, paused: true },
          // where it works and whether pause holds it are separate facts: a dev server in this repo
          // that no agent started, and a tool an agent of this repo runs somewhere else
          { ...proc, pid: 5, inWatchedRepo: true, pauseTarget: false, category: 'child' },
          { ...proc, pid: 6, inWatchedRepo: false, pauseTarget: true, category: 'child' },
        ],
      }),
    );
    const markup = getElementById('process-list').innerHTML;
    expect(markup.match(/THIS REPO/g)).toHaveLength(3);
    expect(markup.match(/ELSEWHERE/g)).toHaveLength(2);
    expect(markup.match(/DETACHED/g)).toHaveLength(1);
    expect(markup.match(/AGENT TREE/g)).toHaveLength(2);
    expect(markup.match(/PAUSED/g)).toHaveLength(1);
    const row = (pid: number) => markup.split('PID ').find((part) => part.startsWith(`${pid}<`)) ?? '';
    expect(row(5)).toContain('THIS REPO');
    expect(row(5)).not.toContain('AGENT TREE');
    expect(row(6)).toContain('ELSEWHERE');
    expect(row(6)).toContain('AGENT TREE');
    expect(markup).not.toMatch(/safe to kill|kill stale/i);
    expect(getElementById('metric-silence-limit').textContent).not.toMatch(/safe to kill|reclaimable/i);
  });

  it('says nothing about where a process runs without a current repository, but still marks what is detached', () => {
    // ELSEWHERE means "not in the current repository"; without one it would say nothing true
    const { api, getElementById } = loadDashboard();
    const proc = { status: 'ACTIVE', category: 'agent', cmd: 'claude', memoryMb: 1, cpu: 1, inWatchedRepo: false };
    const processes = [
      { ...proc, pid: 1 },
      { ...proc, pid: 2, host: 'detached', category: 'mcp' },
    ];
    api.renderStatus(stateWith({ rootDir: null, processes }));
    const markup = getElementById('process-list').innerHTML;
    expect(markup).not.toContain('ELSEWHERE');
    expect(markup.match(/DETACHED/g)).toHaveLength(1);
    // every session is judged by the same rules then, not only those in another repository
    expect(getElementById('metric-silence-limit').textContent).toBe(
      'frozen: orphaned for 45s and idle · stale: older than 6h and idle for 10m',
    );

    api.renderStatus(stateWith({ processes }));
    expect(getElementById('process-list').innerHTML.match(/ELSEWHERE/g)).toHaveLength(1);
    expect(getElementById('metric-silence-limit').textContent).toBe(
      'frozen: orphaned for 45s and idle · stale: other repo, older than 6h and idle for 10m',
    );
  });

  it('counts agent sessions, MCP servers and what is left behind, with their memory', () => {
    const { api, getElementById } = loadDashboard();
    api.renderStatus(
      stateWith({
        config: { agents: ['vibe'], limits: { mcpSilenceTimeoutSec: 45, staleSessionHours: 9 } },
        processes: [
          { pid: 1, status: 'ACTIVE', category: 'agent', cmd: 'claude', memoryMb: 300, memorySource: 'footprint', cpu: 1, inWatchedRepo: true },
          { pid: 2, status: 'STALE', category: 'agent', cmd: 'claude', memoryMb: 120, memorySource: 'footprint', cpu: 0, inWatchedRepo: false },
          { pid: 3, status: 'STANDBY', category: 'mcp', cmd: 'node mcp-server-git', memoryMb: 25, memorySource: 'footprint', cpu: 0, inWatchedRepo: false },
          // RSS, where the footprint could not be read: only approximate, and so is every sum with it
          { pid: 4, status: 'FROZEN', category: 'mcp', cmd: 'node mcp-server-fetch', memoryMb: 30, memorySource: 'rss', cpu: 0, inWatchedRepo: false },
        ],
      }),
    );
    expect(getElementById('metric-agents').textContent).toBe('2');
    expect(getElementById('metric-agents-mb').textContent).toBe('420 MB');
    expect(getElementById('metric-mcp').textContent).toBe('2');
    expect(getElementById('metric-mcp-mb').textContent).toBe('~55 MB');
    expect(getElementById('metric-procs').textContent).toBe('2');
    expect(getElementById('metric-frozen').textContent).toBe('stale/frozen · ~150 MB');
    const rows = getElementById('process-list').innerHTML;
    expect(rows).toContain('>300.0 MB<');
    expect(rows).toContain('>~30.0 MB<');
    expect(getElementById('metric-silence-limit').textContent).toContain('older than 9h');
    expect(getElementById('agent-names').textContent).toBe('vibe');

    api.renderStatus(stateWith());
    expect(getElementById('metric-frozen').textContent).toBe('none seen · 0 MB monitored');
    expect(getElementById('activity-list').innerHTML).toContain('No activity yet');
  });

  it('says for how many processes stale is not known yet, instead of "none seen" alone', () => {
    // Audit of 28.12.2026: for its first ten minutes strayps watch said "none seen" of
    // sessions that it called STALE right after
    const { api, getElementById } = loadDashboard();
    const old = (pid: number, extra: Record<string, unknown> = {}) => ({
      pid,
      status: 'IDLE',
      category: 'agent',
      cmd: 'claude',
      memoryMb: 100,
      memorySource: 'footprint',
      cpu: 0,
      inWatchedRepo: false,
      ...extra,
    });
    const text = () => getElementById('metric-frozen').textContent;

    api.renderStatus(stateWith({ processes: [old(10, { staleUnknown: true }), old(11, { staleUnknown: true }), old(12)] }));
    expect(getElementById('metric-procs').textContent).toBe('0');
    expect(text()).toBe('none seen · stale not known yet for 2 (takes 10m) · 300 MB monitored');

    // Next to what is known already
    api.renderStatus(stateWith({ processes: [old(10, { staleUnknown: true }), old(11, { status: 'FROZEN' }), old(12)] }));
    expect(getElementById('metric-procs').textContent).toBe('1');
    expect(text()).toBe('stale/frozen · 100 MB · stale not known yet for 1 (takes 10m)');

    // Watched long enough: the note goes; a value that is not `true` never counts
    api.renderStatus(stateWith({ processes: [old(10, { status: 'STALE' }), old(11, { staleUnknown: 'yes' }), old(12)] }));
    expect(text()).toBe('stale/frozen · 100 MB');
    api.renderStatus(stateWith({ processes: [old(12)] }));
    expect(text()).toBe('none seen · 100 MB monitored');
  });

  it('uses valid pill padding classes and singular/plural for the event count badge', () => {
    expect(html).not.toContain('py-0.2');
    const { api, getElementById } = loadDashboard();
    const ev = (id: string) => ({ id, type: 'process-alert', severity: 'warn', timestamp: 0, message: `msg ${id}` });

    api.renderStatus(stateWith({ events: [] }));
    expect(getElementById('event-count-badge').textContent).toBe('0 events');

    api.renderStatus(stateWith({ events: [ev('1')] }));
    expect(getElementById('event-count-badge').textContent).toBe('1 event');

    api.renderStatus(stateWith({ events: [ev('1'), ev('2')] }));
    expect(getElementById('event-count-badge').textContent).toBe('2 events');

    api.renderStatus(
      stateWith({
        processes: [
          { pid: 1, status: 'ACTIVE', category: 'agent', cmd: 'claude', memoryMb: 1, cpu: 0, inWatchedRepo: true, pauseTarget: true, host: 'VS Code' },
        ],
      }),
    );
    expect(getElementById('process-list').innerHTML).not.toContain('py-0.2');
    expect(getElementById('process-list').innerHTML).toContain('py-px');
  });

  it('keeps text selections intact across live updates and skips identical re-renders', () => {
    const { api, getElementById, setSelection } = loadDashboard();
    const initial = stateWith({
      events: [{ id: '1', type: 'process-alert', severity: 'warn', timestamp: 0, message: 'first' }],
      processes: [{ pid: 10, status: 'ACTIVE', category: 'agent', cmd: 'claude', memoryMb: 50, cpu: 1, inWatchedRepo: true }],
    });
    api.renderStatus(initial);
    const procList = getElementById('process-list');
    const actList = getElementById('activity-list');
    expect(procList.innerHtmlWrites).toBe(1);
    expect(actList.innerHtmlWrites).toBe(1);

    // Unchanged state must not rewrite innerHTML (keeps selection and native title tooltips)
    api.renderStatus(initial);
    expect(procList.innerHtmlWrites).toBe(1);
    expect(actList.innerHtmlWrites).toBe(1);

    // Active non-collapsed selection inside process-list defers updates to it without blocking activity-list
    setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: { parentId: 'process-list' }, endContainer: { parentId: 'process-list' } }),
    });
    api.renderStatus(
      stateWith({
        events: [
          { id: '2', type: 'process-alert', severity: 'warn', timestamp: 1000, message: 'second' },
          { id: '1', type: 'process-alert', severity: 'warn', timestamp: 0, message: 'first' },
        ],
        processes: [{ pid: 10, status: 'IDLE', category: 'agent', cmd: 'claude', memoryMb: 55, cpu: 0, inWatchedRepo: true }],
      }),
    );
    expect(actList.innerHtmlWrites).toBe(2);
    expect(actList.innerHTML).toContain('second');
    expect(procList.innerHtmlWrites).toBe(1);
    expect(procList.innerHTML).toContain('ACTIVE');

    // A second update while still selected replaces the deferred snapshot with the latest one
    api.renderStatus(
      stateWith({
        events: [
          { id: '2', type: 'process-alert', severity: 'warn', timestamp: 1000, message: 'second' },
          { id: '1', type: 'process-alert', severity: 'warn', timestamp: 0, message: 'first' },
        ],
        processes: [{ pid: 10, status: 'STALE', category: 'agent', cmd: 'claude', memoryMb: 60, cpu: 0, inWatchedRepo: false }],
      }),
    );
    expect(procList.innerHtmlWrites).toBe(1);

    // Once the user clears the selection, the latest deferred markup is flushed immediately
    setSelection({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: { parentId: 'process-list' }, endContainer: { parentId: 'process-list' } }),
    });
    expect(procList.innerHtmlWrites).toBe(2);
    expect(procList.innerHTML).toContain('STALE');
    expect(procList.innerHTML).toContain('60.0 MB');

    // If state changes and then reverts to the already-rendered markup while selected, clearing the
    // selection must not flush the stale intermediate snapshot
    const currentState = stateWith({
      events: [
        { id: '2', type: 'process-alert', severity: 'warn', timestamp: 1000, message: 'second' },
        { id: '1', type: 'process-alert', severity: 'warn', timestamp: 0, message: 'first' },
      ],
      processes: [{ pid: 10, status: 'STALE', category: 'agent', cmd: 'claude', memoryMb: 60, cpu: 0, inWatchedRepo: false }],
    });
    setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: { parentId: 'process-list' }, endContainer: { parentId: 'process-list' } }),
    });
    api.renderStatus(
      stateWith({
        processes: [{ pid: 10, status: 'FROZEN', category: 'agent', cmd: 'transient', memoryMb: 99, cpu: 0, inWatchedRepo: false }],
      }),
    );
    api.renderStatus(currentState);
    setSelection({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: { parentId: 'process-list' }, endContainer: { parentId: 'process-list' } }),
    });
    expect(procList.innerHtmlWrites).toBe(2);
    expect(procList.innerHTML).not.toContain('transient');

    // Hostile markup queued while selected remains escaped when flushed on selectionchange
    setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: { parentId: 'process-list' }, endContainer: { parentId: 'process-list' } }),
    });
    api.renderStatus(
      stateWith({
        processes: [{ pid: 10, status: 'ACTIVE', category: 'agent', cmd: `node ${HOSTILE}`, memoryMb: 60, cpu: 0, inWatchedRepo: true }],
      }),
    );
    setSelection({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => ({ startContainer: { parentId: 'process-list' }, endContainer: { parentId: 'process-list' } }),
    });
    expect(procList.innerHTML).not.toContain('<img');
    expect(procList.innerHTML).toContain('&lt;img src=x');
  });

  it('says in the heading of a list that it waits while text in it is selected', () => {
    // Audit of 28.12.2026: with text selected the rows stood still without a word, while
    // the numbers above them went on
    // Not "paused" or "held": those are words for processes in this tool. The note lies over the
    // line that says what the list is, so the heading keeps its height
    for (const id of ['process-list', 'activity-list']) {
      expect(html).toMatch(
        new RegExp(
          `<p class="relative [^"]*">\\s*<span id="${id}-about">[^<]+</span>\\s*<span id="${id}-waits" class="absolute inset-0 [^"]*"[^>]*\\shidden>waits while text in it is selected</span>\\s*</p>`,
        ),
      );
    }
    const { api, getElementById, setSelection } = loadDashboard();
    const selectedIn = (id: string, isCollapsed = false) =>
      setSelection({
        isCollapsed,
        rangeCount: 1,
        getRangeAt: () => ({ startContainer: { parentId: id }, endContainer: { parentId: id } }),
      });
    const row = (memoryMb: number) => ({ pid: 10, status: 'ACTIVE', category: 'agent', cmd: 'claude', memoryMb, cpu: 1, inWatchedRepo: true });
    const event = (id: string) => ({ id, type: 'process-alert', severity: 'warn', timestamp: 0, message: `event ${id}` });
    const held = () => [getElementById('process-list-waits').hidden, getElementById('activity-list-waits').hidden];
    const aboutShown = () => ['process-list-about', 'activity-list-about'].map((id) => getElementById(id).style.visibility !== 'hidden');

    api.renderStatus(stateWith({ events: [event('1')], processes: [row(50)] }));
    expect(held()).toEqual([true, true]);

    // Selected, but nothing new to show: nothing waits
    selectedIn('process-list');
    api.renderStatus(stateWith({ events: [event('1')], processes: [row(50)] }));
    expect(held()).toEqual([true, true]);

    // A new row waits for the selection; the other list is written as before
    api.renderStatus(stateWith({ events: [event('2'), event('1')], processes: [row(51)] }));
    expect(held()).toEqual([false, true]);
    expect(aboutShown()).toEqual([false, true]);
    expect(getElementById('process-list').innerHTML).toContain('>~50.0 MB<');
    expect(getElementById('activity-list').innerHTML).toContain('event 2');

    // The state the list shows comes back: nothing waits any more
    api.renderStatus(stateWith({ events: [event('2'), event('1')], processes: [row(50)] }));
    expect(held()).toEqual([true, true]);

    // The selection ends: the waiting rows are written, and the note goes
    api.renderStatus(stateWith({ events: [event('2'), event('1')], processes: [row(52)] }));
    expect(held()).toEqual([false, true]);
    selectedIn('process-list', true);
    expect(held()).toEqual([true, true]);
    expect(getElementById('process-list').innerHTML).toContain('>~52.0 MB<');

    // The same for the activity log
    selectedIn('activity-list');
    api.renderStatus(stateWith({ events: [event('3'), event('2'), event('1')], processes: [row(53)] }));
    expect(held()).toEqual([true, false]);
    expect(getElementById('activity-list').innerHTML).not.toContain('event 3');
    expect(aboutShown()).toEqual([true, false]);
    selectedIn('activity-list', true);
    expect(held()).toEqual([true, true]);
    expect(aboutShown()).toEqual([true, true]);
    expect(getElementById('activity-list').innerHTML).toContain('event 3');
  });

  it('shows deduplicated wrapper memory in metrics and escaped wrapper lines on process cards', () => {
    const { api, getElementById } = loadDashboard();
    const sharedWrapper = { pid: 200, cmd: 'npm exec dataforseo-mcp-server', memoryMb: 45, memorySource: 'footprint' };
    api.renderStatus(
      stateWith({
        processes: [
          {
            pid: 100,
            status: 'ACTIVE',
            category: 'agent',
            cmd: 'claude',
            memoryMb: 100,
            memorySource: 'footprint',
            cpu: 1,
            inWatchedRepo: true,
          },
          {
            pid: 201,
            status: 'STANDBY',
            category: 'mcp',
            cmd: 'node .bin/dataforseo-mcp-server',
            memoryMb: 25,
            memorySource: 'footprint',
            cpu: 0,
            inWatchedRepo: true,
            wrappers: [sharedWrapper],
          },
          {
            pid: 202,
            status: 'STANDBY',
            category: 'mcp',
            cmd: 'node .bin/dataforseo-mcp-worker',
            memoryMb: 10,
            memorySource: 'footprint',
            cpu: 0,
            inWatchedRepo: true,
            wrappers: [sharedWrapper],
          },
          {
            pid: 211,
            status: 'FROZEN',
            category: 'mcp',
            cmd: 'python3 /x/bin/mcp-server-fetch',
            memoryMb: 20,
            memorySource: 'rss',
            cpu: 0,
            inWatchedRepo: false,
            host: 'detached',
            wrappers: [{ pid: 210, cmd: 'uvx mcp-server-fetch', memoryMb: 40, memorySource: 'rss' }],
          },
        ],
      }),
    );

    expect(getElementById('metric-agents-mb').textContent).toBe('100 MB');
    // 200 (45 MB, deduplicated once) + 210 (40 MB, rss -> ~) = ~85 MB in 2 wrappers
    expect(getElementById('metric-mcp-mb').textContent).toBe('~55 MB (+~85 MB in 2 wrappers)');
    expect(getElementById('metric-frozen').textContent).toBe('stale/frozen · ~20 MB (+~40 MB in 1 wrapper)');
    const markup = getElementById('process-list').innerHTML;
    expect(markup).toContain('+ wrapper PID 200 (45.0 MB, not signalled): npm exec dataforseo-mcp-server');
    expect(markup).toContain('+ wrapper PID 210 (~40.0 MB, not signalled): uvx mcp-server-fetch');

    // Hostile wrapper cmd, bidi controls and non-numeric PID/memory are safely escaped/coerced
    api.renderStatus(
      stateWith({
        processes: [
          {
            pid: 301,
            status: 'STANDBY',
            category: 'mcp',
            cmd: 'node mcp-server',
            memoryMb: 15,
            memorySource: 'footprint',
            cpu: 0,
            inWatchedRepo: true,
            wrappers: [
              {
                pid: `1); alert(1); (`,
                cmd: `uvx ${HOSTILE} ‮evil`,
                memoryMb: `<b>99</b>`,
                memorySource: 'footprint',
              },
              {
                pid: Number.POSITIVE_INFINITY,
                cmd: 'uvx inf-wrapper',
                memoryMb: Number.POSITIVE_INFINITY,
                memorySource: 'footprint',
              },
              {
                pid: -5,
                cmd: 'uvx neg-wrapper',
                memoryMb: -10,
                memorySource: 'footprint',
              },
            ],
          },
        ],
      }),
    );
    const hostileMarkup = getElementById('process-list').innerHTML;
    expect(hostileMarkup).not.toContain('<img');
    expect(hostileMarkup).not.toContain('<b>');
    expect(hostileMarkup).not.toContain('alert(1); (');
    expect(hostileMarkup).not.toContain('Infinity');
    expect(hostileMarkup).not.toContain('-10.0 MB');
    expect(hostileMarkup).not.toContain('PID -5');
    expect(hostileMarkup).not.toMatch(/[؜‎‏‪-‮⁦-⁩]/);
    expect(hostileMarkup).toContain('+ wrapper PID 0 (0.0 MB, not signalled): uvx &lt;img src=x');
    expect(hostileMarkup).toContain('?evil');
    // Invalid/non-positive PIDs are excluded from wrapper metric counts
    expect(getElementById('metric-mcp-mb').textContent).toBe('15 MB');
    // When no stale processes exist, monitored wrapper total still appears if wrappers exist
    api.renderStatus(
      stateWith({
        processes: [
          {
            pid: 201,
            status: 'STANDBY',
            category: 'mcp',
            cmd: 'node .bin/dataforseo-mcp-server',
            memoryMb: 25,
            memorySource: 'footprint',
            cpu: 0,
            inWatchedRepo: true,
            wrappers: [sharedWrapper],
          },
        ],
      }),
    );
    expect(getElementById('metric-frozen').textContent).toBe('none seen · 25 MB monitored (+45 MB in 1 wrapper)');
  });
});
