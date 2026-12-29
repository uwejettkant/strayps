// Which processes are agents, MCP servers, or editors, desktop apps and terminals. The lists here
// decide what can be listed, paused and ended: see the skill process-classification before
// changing one.

import {
  baseName,
  claudeMcpServerMode,
  INTERPRETER,
  interpreterScript,
  isClaudeCodeInstall,
  isPackageLauncherProcess,
  mcpIdentityParts,
  parseProcessCommand,
  programIdentity,
  programNames,
} from './program-names.js';
import type { ProcessTree } from './tree.js';
import type { AgentDetection, ProcessCategory, RawProcessInfo } from './types.js';

/**
 * Agents recognized by the name of their program alone. Deliberately short, and it does not grow
 * with every new product: an agent that starts an MCP server is found through that server, and
 * users name any other agent in the `agents` setting.
 */
export const BUILT_IN_AGENT_NAMES: readonly string[] = ['claude', 'codex', 'aider'];

/** Programs that only start another program. Never the agent itself, whatever they launch. */
export const LAUNCHER_NAMES = new Set([
  // login: Terminal.app and Ghostty start the shell through it, and an MCP server run by hand in
  // such a tab made login an agent (review, 20.11.2026)
  'sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'env', 'nohup', 'timeout', 'login',
  'npm', 'npm-cli', 'npx', 'npx-cli', 'pnpm', 'pnpx', 'yarn', 'bunx', 'corepack', 'uv', 'uvx', 'pipx',
]);

/**
 * Matches `mcp` as a token or word suffix (e.g. `mcp-server`, `gsc-mcp`, `fastmcp`, `automcp`) or
 * `modelcontextprotocol`, while rejecting words/paths where `mcp` continues into another word
 * (e.g. `/Users/mcpherson/...`, `mcpp`, `mcproxy`). Tested only against `mcpIdentityParts`.
 */
export const MCP_IDENTITY_PATTERN = /mcp(?:$|[^a-z0-9])|modelcontextprotocol/i;

/** Editors, terminals, multiplexers and service managers by exact program name, where no app bundle says it. */
const APP_PROGRAM_NAMES = new Set([
  'tmux',
  'screen',
  'zellij',
  'sshd',
  'mosh-server',
  // Linux user/system service manager: never an agent, never held by pause, and intentionally not
  // in HOST_PATTERNS so MCP servers under it are not shielded from STALE.
  'systemd',
  'vim',
  'nvim',
  'emacs',
  'hx',
  'kitty',
  'alacritty',
  'xterm',
  'wezterm',
  'wezterm-gui',
  'ghostty',
  'konsole',
  'gnome-terminal',
  'gnome-terminal-server',
  'code',
  'code-insiders',
  'code-server',
  'codium',
  'cursor',
  'windsurf',
  'zed',
  'zed-editor',
  'antigravity',
  'idea',
  'webstorm',
  'pycharm',
  'goland',
  'phpstorm',
  'rubymine',
  'clion',
  'rustrover',
  'datagrip',
  'rider',
  'fleet',
]);

/** Short macOS helper executable names when `name` is not the full bundle path. */
const APP_HELPER_NAME = /^(?:code|cursor|windsurf|antigravity(?: ide)?|claude) helper(?:\s*\([^)]+\))?$/i;

/** Remote editor server installs (VS Code / Cursor / Windsurf / Antigravity over SSH). */
const REMOTE_EDITOR_SERVER = /\/\.(?:vscode|cursor|windsurf|antigravity)-server\//i;

const APP_BUNDLE_BODY =
  '(?:Visual Studio Code(?: - Insiders)?|Code|VSCodium|Cursor|Windsurf|Kiro|Trae|Positron|Void|Zed(?: Preview)?|Antigravity(?: IDE)?|Claude|Xcode|Sublime Text|Nova|BBEdit|TextMate|MacVim|Emacs|Fleet|Android Studio|IntelliJ IDEA[^/]*|WebStorm|PyCharm[^/]*|GoLand|PhpStorm|RubyMine|CLion|RustRover|DataGrip|Rider|Terminal|iTerm2?|Warp|Ghostty|kitty|Alacritty|WezTerm|Hyper|Tabby|Wave|Rio)\\.app\\/Contents\\/(?:MacOS\\/|Frameworks\\/[^/]+\\.app\\/Contents\\/MacOS\\/|Resources\\/|Helpers\\/)';

/**
 * The app bundles of editors, IDEs, desktop apps that run agents, and terminals, by name (a closed
 * list: an app missing here is treated like any other program): their own programs (`Contents/MacOS/`,
 * helper apps under `Contents/Frameworks/`, bundled servers under `Contents/Resources/` and
 * `Contents/Helpers/`). Not `Contents/Developer/` (Xcode build tools), not `Contents/jbr/` (bundled
 * Java a build can run), and not any other app bundle: framework Python runs as
 * `Python.app/Contents/MacOS/Python`, and the Chrome or Electron app an agent drives are apps too
 * (safety review, 22.11.2026).
 */
const APP_BUNDLE_IN_NAME = new RegExp(`\\/${APP_BUNDLE_BODY}`, 'i');
// Anchored to the executable at the start of `cmd`, so a path passed as an argument
// (`vibe --open /Applications/Cursor.app/...`) never matches.
const APP_BUNDLE_IN_CMD = new RegExp(`^(?:\\/[^/\\s]+)*\\/${APP_BUNDLE_BODY}`, 'i');

/**
 * An editor, desktop app or terminal, which is never an agent and which pause never holds, decided
 * by the program file alone: a program of one of APP_BUNDLE_BODY's bundles, a remote editor server,
 * a known helper name, or one of APP_PROGRAM_NAMES. Never by a word anywhere in a path: in
 * ~/WebstormProjects an agent or tool call looked like the IDE (safety review & maintainer
 * decision, 22.11.2026).
 */
export function isAppOrTerminal(raw: Pick<RawProcessInfo, 'name' | 'cmd'>): boolean {
  const rawName = (raw.name ?? '').trim();
  const cmd = (raw.cmd ?? '').trim();
  const { file: nameFile, args } = parseProcessCommand(raw);
  const first = args.at(0) ?? '';

  // Claude Code's native binary lives under .../claude-code/.../claude.app/Contents/MacOS/claude
  // (or .../claude-code-*/.../claude.app/Contents/MacOS/claude in Claude Desktop): that is the
  // coding agent, never Claude Desktop (/Applications/Claude.app).
  const claudeInstall = isClaudeCodeInstall(raw);
  if (nameFile && !claudeInstall && APP_BUNDLE_IN_NAME.test(nameFile)) return true;
  if (!claudeInstall && APP_BUNDLE_IN_CMD.test(cmd)) return true;

  // Anchored with ^...$, so a process title like "npm exec ... /x/Cursor Helper (Renderer)" never matches.
  if (APP_HELPER_NAME.test(nameFile ? baseName(nameFile) : rawName)) return true;
  for (const file of [nameFile, first]) {
    if (!file) continue;
    if (APP_PROGRAM_NAMES.has(baseName(file).replace(/:.*$/, ''))) return true;
    if (REMOTE_EDITOR_SERVER.test(file)) return true;
  }
  if (INTERPRETER.test(baseName(first)) || (nameFile && INTERPRETER.test(baseName(nameFile)))) {
    const script = interpreterScript(args);
    if (script && REMOTE_EDITOR_SERVER.test(script.path)) return true;
  }
  return false;
}

export const IGNORED_SYSTEM_PATTERNS = [
  '/applications/claude.app/contents/macos/claude',
  '/applications/claude.app/contents/frameworks/',
  'claude helper',
  'contents/helpers/disclaimer',
  'cursoruiviewservice',
  'crashpad_handler',
  'gpuservice',
  'com.apple.webkit.',
  '.xpc/',
  'plugin-container.app',
];

/** Applications a process tree can hang off. First match on the nearest ancestor wins. */
export const HOST_PATTERNS: Array<[RegExp, string]> = [
  [
    /visual studio code|code helper|\/code\.app\/|code - insiders|vscode-server|vscodium|(?:^|[\s/])code(?:-insiders|-server)?(?:\s|$)/i,
    'VS Code',
  ],
  [/\/cursor\.app\/|cursor helper|cursor-server|(?:^|[\s/])cursor(?:\s|$)/i, 'Cursor'],
  [/windsurf/i, 'Windsurf'],
  [/antigravity/i, 'Antigravity'],
  [/\/applications\/claude\.app\//i, 'Claude Desktop'],
  [/\/zed\.app\/|(?:^|[\s/])zed(?:-editor)?(?:\s|$)/i, 'Zed'],
  [/jetbrains|intellij|webstorm|pycharm|goland|phpstorm|rubymine/i, 'JetBrains IDE'],
  [/(^|[\s/])tmux(\s|:|$)/i, 'tmux'],
  [/(^|[\s/])screen(\s|:|$)/i, 'screen'],
  [/(^|[\s/])zellij(\s|:|$)/i, 'zellij'],
  [/(^|[\s/])mosh-server(\s|:|$)/i, 'mosh'],
  [/(^|[\s/])sshd(\s|:|$)/i, 'SSH session'],
  [
    /iterm|\/terminal\.app\/|\/warp\.app\/|ghostty|kitty|alacritty|wezterm|\/hyper\.app\/|konsole|gnome-terminal|xterm/i,
    'terminal',
  ],
];

/** Hosts that keep a process running without saying anyone still uses it. */
export const NON_APP_HOSTS = new Set(['detached', 'tmux', 'screen', 'zellij', 'mosh', 'SSH session', 'terminal']);

/**
 * What a process is by its own command line: a coding agent (by a built-in name or a name from the
 * `agents` setting) or an MCP server. Null for everything else: that is listed only when an agent
 * started it, which the process tree decides.
 */
export function recognizeProcess(
  raw: RawProcessInfo,
  agentNames: ReadonlySet<string>,
): { category: ProcessCategory; detectedBy?: AgentDetection } | null {
  const haystack = `${raw.name} ${raw.cmd ?? ''}`.toLowerCase();

  if (IGNORED_SYSTEM_PATTERNS.some((pat) => haystack.includes(pat))) {
    return null;
  }

  if (isClaudeMcpServerMode(raw)) {
    return { category: 'mcp' };
  }

  const detectedBy = agentByName(raw, agentNames);
  if (detectedBy) {
    return { category: 'agent', detectedBy };
  }

  if (mcpIdentityParts(raw).some((part) => MCP_IDENTITY_PATTERN.test(part))) {
    return { category: 'mcp' };
  }
  return null;
}

/**
 * Narrow closed list of MCP-server modes of Claude Code itself (maintainer decision, 27.12.2026).
 * VS Code's Claude Code extension starts `<claude> --claude-in-chrome-mcp`, and `claude mcp serve`
 * runs Claude Code as an MCP server: neither is an interactive agent session. Checked only on the
 * immediate leading argument position of a Claude process so prompts and later flags never match.
 */
function isClaudeMcpServerMode(raw: RawProcessInfo): boolean {
  if (!isClaudeCodeInstall(raw) && !programNames(raw).includes('claude')) return false;
  return claudeMcpServerMode(raw) !== undefined;
}

/** An agent recognized by its program name: a built-in name, or one from the `agents` setting. */
function agentByName(raw: RawProcessInfo, agentNames: ReadonlySet<string>): AgentDetection | null {
  // Claude Code also runs as `node …/claude-code/cli.js` from npm or an editor extension; match
  // only the executable or interpreter script, never file paths passed to vim/tail/less.
  if (isClaudeCodeInstall(raw)) {
    return 'name';
  }
  const names = programNames(raw);
  if (names.some((name) => BUILT_IN_AGENT_NAMES.includes(name))) return 'name';
  if (names.some((name) => agentNames.has(name))) return 'setting';
  return null;
}

/**
 * The client that started an MCP server: its first ancestor that is not a launcher (shell, npm,
 * npx, uvx, ...) and not another MCP process. Undefined when that ancestor is an editor, a
 * desktop app or a terminal (never treated as an agent) or when the chain ends.
 */
export function findMcpClient(
  server: RawProcessInfo,
  tree: ProcessTree,
  categoryOf: (pid: number) => ProcessCategory | undefined,
): number | undefined {
  for (const cur of tree.ancestors(server.pid)) {
    const ancestor = tree.get(cur);
    if (!ancestor) return undefined;
    const text = `${ancestor.name} ${ancestor.cmd ?? ''}`;
    // Editors, desktop apps and terminals are judged by their program file alone, never by a
    // word in another process's path (~/WebstormProjects) (maintainer decision, 22.11.2026)
    if (isAppOrTerminal(ancestor)) {
      return undefined;
    }
    if (IGNORED_SYSTEM_PATTERNS.some((pattern) => text.toLowerCase().includes(pattern))) {
      return undefined;
    }
    // An ancestor already recognized as an agent (e.g. `agents: ['yarn']`) is itself the client
    if (categoryOf(cur) === 'agent') return cur;
    const launcher =
      programNames(ancestor).some((name) => LAUNCHER_NAMES.has(name)) ||
      isPackageLauncherProcess(ancestor);
    if (!launcher && categoryOf(cur) !== 'mcp') return cur;
  }
  return undefined;
}

/**
 * True for Linux's per-user systemd instance (`systemd --user`), which runs as a child subreaper
 * under PID 1 and adopts orphaned processes of user sessions instead of PID 1.
 */
export function isSystemdUser(raw: Pick<RawProcessInfo, 'ppid' | 'name' | 'cmd'>): boolean {
  if (raw.ppid !== undefined && raw.ppid !== 1) return false;
  if (!programNames(raw).includes('systemd')) return false;
  return /\s--user(?:\s|$)/.test(raw.cmd ?? '');
}

/**
 * True when the parent of a process is gone: PID 1 or Linux's `systemd --user` took it over, and it
 * is still in the process group it was started in. PPID 1 alone does not mean that: on macOS
 * launchd is the parent of every app started from the Dock or Finder, and makes each one the leader
 * of its own process group, as `systemd --user` does with the services it starts. In a container
 * PID 1 is often the program itself, and what it starts stays in its group. Without a known group
 * there is no evidence, so nothing is called orphaned; 0 is how Linux shows a group outside the PID
 * namespace (`unshare --pid --fork`).
 */
export function lostItsParent(
  { pid, ppid, pgid }: Pick<RawProcessInfo, 'pid' | 'ppid' | 'pgid'>,
  adoptedBySubreaper: boolean,
): boolean {
  const isGroupKnown = pgid !== undefined && pgid !== 0;
  return (ppid === 1 || adoptedBySubreaper) && isGroupKnown && pgid !== pid && pgid !== ppid;
}

/** The launcher above an orphan that lost its parent (see `orphanedVia`). */
export interface OrphanedVia {
  pid: number;
  /** Its program name (npm, uv, sh, ...). */
  launcher: string;
}

/**
 * The launcher (npm exec, uvx, a shell) above `raw` that lost its parent and leaves `raw` behind
 * with it. An agent that dies takes neither its `npm exec` wrapper along nor the server below it,
 * and only the wrapper moves to PID 1: that server stayed STANDBY, "waiting for tool call", for good
 * (seen on 23.12.2026). Undefined as soon as anything else lies in between, such as an agent, an app
 * or another MCP server (a proxy): that one started it and still runs, whatever became of its own
 * parent (safety review, 24.12.2026).
 */
export function orphanedVia(
  raw: RawProcessInfo,
  tree: ProcessTree,
  categoryOf: (pid: number) => ProcessCategory | undefined,
): OrphanedVia | undefined {
  for (const cur of tree.ancestors(raw.pid)) {
    const above = tree.get(cur);
    // Also one the `agents` setting names like a launcher (yarn): an agent is never passed
    if (!above || categoryOf(cur) === 'agent') return undefined;
    const launcher =
      programNames(above).find((name) => LAUNCHER_NAMES.has(name)) ??
      (isPackageLauncherProcess(above) ? baseName(parseProcessCommand(above).args.at(0) ?? above.name) : undefined);
    if (launcher === undefined) return undefined;
    const parent = above.ppid ? tree.get(above.ppid) : undefined;
    if (lostItsParent(above, Boolean(parent && isSystemdUser(parent)))) return { pid: cur, launcher };
  }
  return undefined;
}

/**
 * The application a process tree hangs off (VS Code, Claude Desktop, a terminal, ...), from the
 * nearest ancestor that is one; 'detached' for a process whose parent is PID 1, or an orphan
 * adopted by Linux `systemd --user` (its process group no longer matches its PID).
 */
export function detectHost(raw: RawProcessInfo, tree: ProcessTree): string | undefined {
  if (!raw.ppid) return undefined;
  if (raw.ppid === 1) return 'detached';
  const parent = tree.get(raw.ppid);
  if (parent && isSystemdUser(parent) && lostItsParent(raw, true)) return 'detached';
  for (const cur of tree.ancestors(raw.pid)) {
    const ancestor = tree.get(cur);
    if (!ancestor) return undefined;
    // Only an actual editor, desktop app or terminal names a host: a script in ~/WebstormProjects
    // must not make its MCP server look attached to JetBrains IDE.
    if (isAppOrTerminal(ancestor)) {
      const identity = programIdentity(ancestor);
      for (const [pattern, label] of HOST_PATTERNS) {
        if (pattern.test(identity)) return label;
      }
    }
  }
  return undefined;
}

/**
 * True when an editor, desktop app or terminal lies between `pid` (itself included) and `agent`:
 * an editor an agent started is never held, nor what runs in it (safety review, 22.11.2026).
 */
export function hostOnTheWay(tree: ProcessTree, pid: number, agent: number | undefined): boolean {
  for (const cur of tree.selfAndAncestors(pid)) {
    if (cur === agent) return false;
    const raw = tree.get(cur);
    if (raw && isAppOrTerminal(raw)) return true;
  }
  return false;
}
