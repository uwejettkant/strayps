<div align="center">

<img src="https://raw.githubusercontent.com/uwejettkant/strayps/main/assets/banner.svg" alt="strayps — every AI coding agent and MCP server on your machine, in view" width="100%" />

<br />

**See every AI coding agent and MCP server running on your machine, find the ones left behind, and end them one session at a time. Local only: no account, no telemetry.**

[![npm](https://img.shields.io/npm/v/strayps?style=flat-square&color=5BE49B&labelColor=0D120F&logo=npm)](https://www.npmjs.com/package/strayps)
![package size](https://img.shields.io/badge/package-125.1%20kB-5BE49B?style=flat-square&labelColor=0D120F)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-5BE49B?style=flat-square&logo=typescript&labelColor=0D120F)](https://github.com/uwejettkant/strayps/blob/main/tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20%20LTS-5BE49B?style=flat-square&logo=node.js&labelColor=0D120F)](https://github.com/uwejettkant/strayps/blob/main/package.json)
[![Local](https://img.shields.io/badge/privacy-local%20only%20%C2%B7%20no%20account%20%C2%B7%20no%20telemetry-5BE49B?style=flat-square&labelColor=0D120F)](#security-model)
[![License: MIT](https://img.shields.io/badge/license-MIT-5BE49B?style=flat-square&labelColor=0D120F)](https://github.com/uwejettkant/strayps/blob/main/LICENSE)

```bash
npx strayps
```

</div>

---

## Why `strayps`?

Coding agents run for hours, in several repositories at once, and each one starts its own MCP servers. Close the editor window or lose the terminal tab, and those processes often keep running: days later they still hold hundreds of megabytes, and nothing tells you which ones are still in use.

`strayps` lists them for the whole machine, says what each one is attached to and how long it has been quiet, and lets you end the one you pick, together with the MCP servers it started. It ends nothing on its own: every action asks first, and names each process it will end.

What it does not do: it does not watch your files (use git, or the checkpoints of your agent, such as `/rewind` in Claude Code), and it does not show token costs, context or tool calls of a session (tools like [agtop](https://github.com/ldegio/agtop) do).

---

## Quickstart

strayps runs on macOS and Linux with Node 20 or newer. No account, no API keys, no config file. Try a simulation without installing it, or run it directly with `npx`:

```bash
npx strayps --demo   # try a simulation first: ends and pauses nothing real
npx strayps          # live view in this terminal, read-only dashboard on http://localhost:4321
```

strayps is a global tool: install it once, then start it from any terminal:

```bash
npm install -g strayps

strayps              # live view in this terminal, read-only dashboard on http://localhost:4321
strayps status       # print the process table once, read-only
strayps --demo       # try a simulation first: ends and pauses nothing real
```

Stop it by typing `exit` (or `q`, or Ctrl+C).

**Where you start it decides one thing.** The process list is always the whole machine. Both ways are meant to be used:

| Started … | What you get |
| :--- | :--- |
| in the repository you work in (or any folder inside it), or with `strayps watch <dir>` | The agents working in that repository are marked `THIS REPO`. They are never called stale, and `pause` holds them. |
| anywhere else: your home directory, a folder of repositories, `/` | A machine-wide overview. No session is protected: every session is judged by the same rules, and the `WHERE` column shows `—` instead of `ELSEWHERE`. `pause` is off; it says that it needs a repository and holds nothing. |

strayps finds the repository by the nearest folder at or above the start directory that has a `.git` (a folder, or the file of a worktree or submodule). Your home directory and `/` never count, even with a `.git` in them.

**With a Node version manager** (nvm, fnm, volta, asdf …), `npm install -g` installs strayps for the Node version that is active at that moment. In a project whose `.nvmrc` switches to another version, `strayps` is then missing. Either run `npx strayps`, or link the installed binary into a folder on your `PATH` that does not depend on the version manager, for example `~/.local/bin`:

```bash
mkdir -p ~/.local/bin && ln -sf "$(npm root -g)/strayps/dist/cli.js" ~/.local/bin/strayps
```

`~/.local/bin` has to be on your `PATH`, and the binary needs Node 20 or newer on the `PATH` wherever you start it.

---

## Finding Processes Left Behind

Each row shows the process, what kind it is (`agent`, `mcp` or `child`), its working directory, the app or terminal it is attached to (VS Code, Claude Desktop, a terminal …), its age, its memory, and a status. Where a row is too long, the command and the directory are cut before the app is. Piped into a file, `status` is 120 characters wide, or as wide as `COLUMNS` says. Memory is the physical footprint, the value Activity Monitor shows; where it cannot be read (on Linux, or for another user's process) the resident size (RSS) stands in, marked with `~` because it can be far off in both directions:

| Status | What strayps observed |
| :--- | :--- |
| `ACTIVE` | It used CPU time since the last scan |
| `IDLE` | It used none; an agent of the current repository (the one strayps was started in) is only ever `ACTIVE` or `IDLE`. Without a current repository no agent is kept from the rows below |
| `STANDBY` | An MCP server whose parent is alive, waiting for its next tool call. An MCP server of an editor or desktop app that is still running, or of an agent that is still in use, stays `STANDBY`, however long it waits |
| `STALE` | Older than 6 hours, and in ten minutes of watching it started no new process (a working agent runs tools: a shell, `git`, tests) and used less than 8 seconds of CPU time: a session outside the current repository, which is any session when there is none (with its idle MCP servers and child processes), or an MCP server that neither an active agent nor a running app holds |
| `FROZEN` | Its parent is gone (reparented to PID 1, or to `systemd --user` on Linux; an app that macOS launchd or Linux `systemd --user` started itself leads its own process group and does not count), or it was started through a launcher (`npm exec`, `npx`, `uvx`, a shell) whose parent is gone. It used no CPU time since the last scan, strayps has not seen it at work without its parent (in the last ten minutes it started no process and used less than 8 seconds of CPU time), and its parent has been gone for 45 seconds; if strayps did not see the parent go, the process is at least 45 seconds old. Beyond that its age does not matter. The activity log reports it once |

`strayps status` scans once. That is enough to see an idle process whose parent is gone, but not what is `STALE`, which takes the ten minutes of watching: it says for how many processes older than 6 hours this is not known, and `strayps watch` shows the same count during its first ten minutes before telling. On Linux a single scan has only the average CPU use since a process started, so an orphan that worked earlier can show up as `ACTIVE` there; from the second scan on, `strayps watch` measures.

These are observations, not verdicts: nothing is labeled safe to kill, and there is no bulk cleanup. An idle session at an editor window you will come back to tomorrow looks the same as a forgotten one, and without a current repository that includes the session you are working in. You end a process with `kill <pid>` in the terminal, after a confirmation: SIGTERM first, SIGKILL only if it has not exited 3 seconds later. Stopping strayps right after a kill does not cut that short: it waits out the rest of the 3 seconds, and ends as soon as the process is gone.

Ending an agent ends its session: the confirmation lists every monitored process the agent started, one line each, and the RAM they hold together, and they end with it. Otherwise they would stay behind as orphans. When processes run through unlisted launcher wrappers (`npm exec`, `npx`, `uvx`, intermediate shells), their combined memory is shown alongside totals (`+X MB in N wrappers`) and named in `kill` confirmations as `wrapper (not signalled)` — strayps never sends signals to unlisted wrappers, which usually exit with the process they wrap. That includes its MCP servers, what it runs inside its directory (a dev server, a browser), and an agent it started in the same directory, with that agent's servers; an agent it started in any other directory (another repository, a subdirectory, or when both run in your home directory), and a program it started outside its directory, are sessions of their own and keep running. An agent working in your home directory or in `/`, or one whose directory strayps cannot read, says nothing about where its work is: then a program it started ends with it only when that program also works in one of those places, or strayps finds no directory for it (it runs as another user, for example); one in a folder of its own keeps running, with what it runs. When `lsof` gives no answer (it did not end within 1.5 seconds, or one from an earlier scan still runs), a process listed before keeps the directory read last, and a program an agent started since then, other than an MCP server, has none read at all: it keeps running when you end that agent, with what it runs, and the log says once that directories could not be read. Only what the confirmation listed is ended: a server the agent starts while the question is open keeps running, and a PID that meanwhile belongs to another process is not touched; the log says so. If the list does not fit your terminal, the answer is not taken: make the terminal taller and ask again. Other sessions, editors and their MCP servers are never part of it. To end only one MCP server, `kill` its own PID. strayps never ends a process it runs under: when an agent started strayps (as a tool, or in its terminal), `kill` on that agent, or on an agent above it, is refused without a question; end it from a terminal of its own. The app that runs the session (an editor extension, a desktop app) notices that its agent ended and may report an unexpected stop, for example with exit code 143: that is 128 plus SIGTERM (15), the `kill` you confirmed, not a crash.

### Which processes count as agents

strayps keeps no list of AI products, and it does not care which model an agent talks to. A coding agent is recognized in one of three ways:

1. **By the MCP servers it starts.** An agent that uses MCP is the parent of its MCP servers, whatever the agent is called. Editors, desktop apps and terminals that start MCP servers are never taken for agents.
2. **By name**, for the agents that come built in: `claude`, `codex` and `aider`, matched by their exact program name, never as part of another name.
3. **By your list**, for any other agent: `strayps config set agents vibe,opencode`.

Besides agents and MCP servers, the list shows what an agent started and is still running: a dev server, a test watcher, a browser its MCP server opened. These rows are of the kind `child`, and they are found through the process tree, not by name: a dev server or a browser you started yourself is not listed. Short tool calls (a shell, `git`, `rg`) appear only once they run for more than a few seconds.

### What strayps cannot see

- **Containers.** Agents and MCP servers inside Docker or another container runtime are not monitored. On macOS they run inside a virtual machine and do not appear in the list at all.
- **Agents inside apps.** An agent built into an editor (Cursor's agent, Copilot in VS Code) is part of the editor's own processes. The MCP servers such an app starts are listed, attached to the app; the agent itself is not a process of its own, and the app is never taken for one.
- **Processes that left the tree.** A process that outlived the agent that started it, or detached itself (`nohup`, `setsid`, a daemon), no longer shows which session it belongs to, and ending the session does not end it. If it is an MCP server or an agent, it still appears in the list, as a process of its own; anything else, such as a dev server left running, is not listed any more.
- **Agents it does not recognize.** An agent with a name strayps does not know that starts no MCP server is not listed until you add its name to `agents`.
- **Other systems.** Verified on macOS and Ubuntu Linux (24.04 LTS, `procps-ng`). On Linux, memory is always RSS (marked with `~`, since macOS `footprint` does not exist there); working directories come from `/proc/<pid>/cwd`, CPU time is refined from `/proc/<pid>/stat` (centisecond resolution, falling back to `ps -o time` in whole seconds where `/proc` cannot be read), and orphans adopted by PID 1 or `systemd --user` are recognized (orphans adopted by other custom subreapers are not). Windows is not supported, and npm does not install strayps there.

---

## In the Terminal

Started in a terminal, `strayps` shows a full-screen live view: agent sessions, MCP servers, what looks left behind, what is paused, the activity log and the process table. A command line at the bottom acts on them:

| Command | What it does |
| :--- | :--- |
| `exit`, `quit`, `q` | Stop strayps (Ctrl+C and Ctrl+D work too) |
| `kill <pid>` | Terminate one process from the list: SIGTERM first, SIGKILL if it has not exited after 3 seconds. For an agent, the processes it started end with it ([details](#finding-processes-left-behind)) |
| `pause` | Hold the coding agents of the current repository and the processes they started (SIGSTOP); nothing is terminated. Needs a current repository |
| `resume` | Continue what `pause` held |
| `status` | List all monitored processes |
| `help` | Show the commands |

`kill` and `pause` ask `[y/N]` before they act and name the processes first. `resume` needs no confirmation. Started outside every repository, `pause` answers that it needs one and holds nothing. `pause` holds only the agents of the repository strayps was started in and everything they run right now, down to the shell around a tool call that just started: your dev server, your editor and the sessions in other repositories keep running. It holds what the question listed, and what those agents start while you read it: right after holding them it reads the process table again, holds what they started (up to three times, as long as each look finds more) and names it. If the table cannot be read, it holds only what its last scan saw; the process ID of a process that ended since may have passed to another program by then, so when the next scan shows that `pause` stopped such a program, strayps continues it at once and says so in the log; until a scan can read the table again, it stays listed as `PAUSED`, and `resume` or the end of strayps continues it. It never holds the `ps`, `lsof` and `footprint` processes strayps starts itself for its scans, whatever process ID they have. A process the system does not let it hold (one of another user, or one that exited just then) is named in the answer as not held. Below those agents it never holds a process recognized as an agent, an editor or a terminal, nor what runs in them; it names an agent there, and what it found but could not hold any more, as still running, so you can type `pause` again. A new agent that no agent of this repository started shows up with the next scan. A process you just ended with `kill`, and what runs below it (except an agent, which is asked about like every agent, together with what it runs), is not held during the few seconds it has to exit, so that a newly held child cannot keep it from exiting cleanly; when `pause` holds anything, its result names what it left out below that process. What `pause` held before stays held when you then end a process above it: `kill` continues only what it ends, so continue the rest with `resume` or end it too. What it holds stays in the list, marked `PAUSED`, until `resume` continues it, even if the process it hangs under has ended.

Without a terminal (a pipe, a log file, a background job, or `--no-tui`) the same information is printed as one line per event, and the same commands are read from stdin, one per line. The end of the input does not stop strayps; `kill -TERM` does.

```bash
strayps watch ./my-repo --no-dashboard     # terminal only, no web server
strayps watch ./my-repo --no-tui --quiet   # log lines, alerts only
```

## The Dashboard

The dashboard on `http://localhost:4321` shows the same state, live: the process list, what looks left behind and the activity log. Without a current repository it says so at the top. It is a view only. Ending and pausing processes run in the terminal, where they ask first; the server refuses every request that is not a read.

---

## How It Works

```mermaid
flowchart LR
  PS["ps + /proc or lsof\n(every 2 s)"] --> PROC["ProcessMonitor\n(process tree, classification)"]
  CFG[".strayps.json\n(optional, reloaded live)"] --> SESSION
  PROC --> SESSION["MonitorSession\n(one snapshot, one set of actions)"]
  SESSION --> TUI["Terminal view\n(kill, pause, resume)"]
  SESSION --> PLAIN["Plain lines\n(same commands from stdin)"]
  SESSION --> SRV["Local server\n(127.0.0.1:4321, GET + SSE only)"]
  SRV --> DASH["Dashboard\n(read-only)"]
```

Naive watchdogs flag every MCP server at `0% CPU` as frozen, even though stdio MCP servers legitimately sit idle waiting for tool calls. `ProcessMonitor` reads the process tree (`PPID`), the working directory (`/proc/<pid>/cwd` on Linux, `lsof -d cwd` on macOS), the age (`etime`) and the CPU time used between scans (`/proc/<pid>/stat` on Linux, `ps -o time` on macOS, not the `%cpu` average) to tell MCP servers waiting for their agent (`STANDBY`) from old sessions in other repositories (`STALE`) and orphans whose parent is gone (`FROZEN`); a process that is merely quiet is not frozen. The tree also tells which agent started which process, so ending a session and `pause` reach exactly the processes of that agent. Memory comes from macOS `footprint`, read for the listed processes and their launcher wrappers at most every 15 seconds (it only reads, and needs no root for your own processes); on Linux, RSS is shown and marked with `~`.

---

## Configuration

strayps works without any configuration. Settings live in two places, both optional:

- **the global file** `~/.config/strayps/config.json` (or `$XDG_CONFIG_HOME/strayps/config.json`): for every repository, and the only one that applies when strayps runs outside a repository;
- **`.strayps.json` in the root of a repository**: for that repository. A value set there wins over the global one, setting by setting; an `agents` list there replaces the global list.

```bash
strayps config                                     # every setting: value, where it comes from, what it does
strayps config set staleSessionHours 12            # in this repository's .strayps.json (created if needed)
strayps config set --global staleSessionHours 12   # in the global file, for every repository
strayps config unset staleSessionHours             # back to the global value or the default
strayps init                                       # or write a file with every default, to edit by hand
strayps init --global                              # the same for the global file
```

`config set` and `config unset` change one key and leave the rest of the file as it is; `-C <dir>` points them at another repository. Started in a subdirectory, they and `init` work on the `.strayps.json` at the root of its repository. Outside every repository they refuse without `--global`, and say so. Keys work with or without the `limits.` prefix.

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `limits.mcpSilenceTimeoutSec` | `45` | Seconds after which an idle process whose parent is gone counts as frozen: from the scan that saw the parent go, else from its start |
| `limits.staleSessionHours` | `6` | Hours after which a session outside the current repository (any session when there is none) counts as stale, if in ten minutes of watching it also started no new process and used less than 8 s of CPU time |
| `agents` | none | More program names to treat as coding agents, e.g. `vibe`. Not needed for agents that start MCP servers, nor for Claude Code, Codex and Aider ([how agents are recognized](#which-processes-count-as-agents)) |

**Changes apply while strayps runs.** A saved change to either file is picked up within about a second, whether it comes from `config set` or from your editor, and the activity log says which file changed what, for example `.strayps.json reloaded: limits.staleSessionHours 6 → 12`. Reloads are logged as warnings, so they also show with `--quiet`: an agent can write these files as easily as you can. For the same reason `watch` names each file whose values apply when it starts, with those values, for example `Settings from .strayps.json: limits.staleSessionHours = 12`. An edit that is not valid (broken JSON, a limit below 1) is not applied at all, and neither is the other file while one is broken; the previous settings stay and the log says why. At startup, an invalid value falls back to its default with a warning. strayps was called agent-leash before and read `.agentguard.json`; that file is not read any more, and `watch` (except with `--demo`), `config show` and `init` say so when they find one at the root of the repository (they only check that it is there, without opening it). Rename it to `.strayps.json` to keep its values: keys that no longer exist (`protectedFiles`, the file limits) are ignored with a notice.

The process list is always machine-wide. The repository you start strayps in only decides which agents count as `THIS REPO` (never stale, and what `pause` holds) and which sessions count as being in another repository. Outside every repository there is no `THIS REPO`.

<details>
<summary><strong>Every setting in one file</strong> (the values <code>strayps init</code> and <code>strayps init --global</code> write)</summary>

```json
{
  "agents": [],
  "limits": {
    "mcpSilenceTimeoutSec": 45,
    "staleSessionHours": 6
  }
}
```
</details>

---

## Programmatic TypeScript API

`strayps` ships with TypeScript declarations. Importing it never starts the CLI.

```ts
import { ConfigManager, ProcessMonitor, MonitorSession, findRepository, listenDashboardServer } from 'strayps';

// The repository this directory belongs to, or null: then no session is protected and pause is off
const rootDir = findRepository(process.cwd());
const configManager = new ConfigManager(rootDir);
const processMonitor = new ProcessMonitor({ rootDir, mcpSilenceTimeoutSec: 45 });

// One session: every front end reads its snapshot and acts through it
const session = new MonitorSession({ rootDir, configManager, processMonitor });
session.on('event', (event) => console.log(event.severity, event.message));
processMonitor.start();

const dashboard = await listenDashboardServer({ rootDir, configManager, processMonitor, session });
console.log(dashboard.url);

// Stopping: stop() continues what pause holds and sends no SIGKILL. A process ended with kill gets
// its 3 s grace period only if you wait for it; without the wait, no SIGKILL follows.
processMonitor.stop();
await processMonitor.settleTerminations();
```

---

## Security Model

`strayps` can terminate processes, so its own surface is kept small:

- The dashboard server binds to `127.0.0.1`, answers only when addressed as this machine, and changes nothing: every request that is not a read is refused. A web page on another site cannot open its live stream.
- Only processes from the monitored list can be terminated, and only from the terminal: one process, or one agent with the processes it started, exactly as the confirmation listed them. `kill` never ends a process strayps runs under (the agent that started it, or one above it), nor the `ps`, `lsof` and `footprint` processes strayps starts itself for its scans, whatever process ID they have: it sends them neither SIGTERM nor SIGKILL. `pause` holds nothing without a current repository, and in one only the agents of the repository strayps was started in and the processes they started, as the confirmation listed them, each checked to still be the same process (its start time, and its age read again right before it is held, where `ps` can read it), plus what those agents started while the question was open, never a process recognized as an agent, and not, while `kill` is ending a process, that process or what runs below it up to an agent (what was held before stays held); strayps continues them when it exits: by `exit`, Ctrl+C, SIGTERM, SIGHUP, SIGQUIT, or a crash in its own code. Ended by a signal it does not handle (`kill -9`, or a rarely used one such as SIGUSR2 or SIGALRM), or by a fatal error of Node itself (out of memory), it cannot run anything, and the held processes stay stopped: `kill -CONT <pid>` continues them. SIGKILL after `kill` never comes before the 3 seconds are over: stopped in between, strayps waits for the rest; stopped a second time while it waits, it ends at once, sends no SIGKILL and names the processes that may still be running. After a crash of strayps or a signal it does not handle, no SIGKILL follows at all, so a process that ignores SIGTERM keeps running. When a scan cannot read the process table (for example once your user's process limit is reached, or when `ps` does not answer within 5 seconds), or `ps` cannot read a process's age right before a signal, the list from the last good scan stays and pause still works, but `kill` ends nothing until a scan succeeds again, and a grace period that runs out meanwhile sends no SIGKILL at all (the log says so; a process that ignores SIGTERM keeps running and can be ended again later): without `ps`, strayps cannot check that a PID still names the process in the list. When `lsof` gives no answer for the working directories (it did not end within 1.5 seconds, or one from an earlier scan still runs), a process listed before keeps the directory read last, so what counts as this repository, what `pause` holds and what is called stale stay as they were; a process seen first in the meantime has no directory read, which is not the same as none: it is not called stale for lacking one, and when it is a program an agent started, other than an MCP server, it does not end with that agent. The log says so once, and again only after `lsof` has answered in between.
- The only file strayps reads in a repository is `.strayps.json`, and only when it is a plain file (never through a symbolic or hard link). It writes that file only on `init`, `config set` and `config unset`. Of an old `.agentguard.json` it only checks whether it is there, without opening it. To find the repository, it checks whether a `.git` is there in the start directory and the folders above it, up to your home directory or `/`, without opening it or following a link. It also reads the global settings file (`~/.config/strayps/config.json`, or under `$XDG_CONFIG_HOME`) by the same rules, and only when its `strayps` folder is a real folder, not a link to somewhere else. It writes that file only on `init --global`, `config set --global` and `config unset --global`, creating the `strayps` folder for you alone. To read memory on macOS it runs `/usr/bin/footprint`, which writes its result into a private temporary directory that strayps removes right after; `ps`, `lsof` and `footprint` are run by their full paths where standard system paths exist (`/bin/ps`, `/usr/sbin/lsof`, `/usr/bin/footprint` on macOS; `/usr/bin/ps` or `/bin/ps` on Linux, with PATH fallback only on non-standard systems), so a program of the same name in a repository's `node_modules/.bin` is never run instead.
- Command lines, directories and log messages are treated as untrusted text in the dashboard and in the terminal. Values that look like secrets in command lines are shown as `[redacted]`: flags and variables named like a token, key, password, passphrase, cookie, JWT or session (`--token`, `--api-key=…`, `API_KEY=…`, `--db-pass`, `--session`, also as the value of another flag: `--env=API_KEY=…`), the password of `user:password` after `--user` and `--proxy-user`, headers (`Authorization:`, `x-api-key:`, `Cookie:`), query parameters and connection strings (`?token=…`, `;Password=…;`), JSON keys (`{"api_key":"…"}`), whatever stands before the `@` of a URL, keys in the path of a URL (20 or more letters and digits mixed, as in `mcp-remote https://…/s/KEY/sse`, a webhook URL or a UUID; commit hashes and IDs in a URL are hidden with them, names made of words and numbers are not), the password flags of a few programs (`mysql -p…` and the MySQL and MariaDB tools that take it, `docker login -p`, `sshpass -p`, `redis-cli -a`, `sqlcmd -P`, `htpasswd -b`, and curl's `-u`, `-U`, `-E`, `--cert` and `-b`; from the program word to the end of the command line, so the same flag of a later command in that line is hidden too, as in `curl …; ssh -b [redacted]`), and well-known token formats (GitHub, OpenAI and Anthropic `sk-…`, Slack, Google, AWS, npm, GitLab, Hugging Face, JWT).
- Found a vulnerability? Please report it privately, see [`SECURITY.md`](https://github.com/uwejettkant/strayps/blob/main/SECURITY.md).
- Known limits: any local process, another user account included, can read the dashboard: it shows command lines (with secrets redacted) and directories. Secrets are recognized by their name, their place or their format; anything else in a command line is shown, such as a name and its value as two bare words (`aws configure set aws_secret_access_key …`), a value that starts with a dash and looks like a flag (`--token -abc`), a key in a URL that is split by `%`-encoding or has no digit, a password flag behind a program strayps does not know or bundled with other flags and its value in one word (`curl -suadmin:…`), and the later words of a quoted `NAME="a b"` in an `sh -c` line, where the quote may open the whole command. `ps` joins the arguments with spaces, so a secret with spaces in it that was passed as one argument is redacted only up to its first space. The agents you watch can edit `.strayps.json` and the global settings file; a running strayps applies the edit and logs it as a warning. The dashboard loads nothing from another host: its styles are generated when the package is built and served by strayps itself. It needs a current browser (Chrome 111, Safari 16.4, Firefox 128 or newer).

---

## Project Structure

```text
strayps/
├── assets/                    # SVG banner
├── scripts/
│   └── scenarios/             # Sandbox repo, pseudo-terminal driver, package check
├── src/
│   ├── cli.ts                 # Binary entry point
│   ├── index.ts               # Library entry point (importing it starts nothing)
│   ├── program.ts             # CLI entry, watch/status wiring, shutdown orchestration
│   ├── server.ts              # Read-only Hono server: request guards, status, SSE stream
│   ├── cli/
│   │   ├── config-commands.ts # init and config show/set/unset command handlers
│   │   └── demo.ts            # Simulated processes and handlers for --demo
│   ├── core/
│   │   ├── session.ts         # One snapshot and one set of actions for every front end
│   │   ├── events.ts          # What can appear in the activity log
│   │   ├── process-monitor.ts # Process scan coordinator and public EventEmitter API
│   │   ├── processes/         # Tree, recognition, classification, activity, termination, pause, redaction, ps/lsof/footprint
│   │   ├── repository.ts      # Which repository strayps was started in, if any
│   │   ├── config.ts          # Schema, defaults, ConfigManager, live reload
│   │   └── config-file.ts     # Safe settings file I/O (symlink/hardlink guards, read/write helpers)
│   └── ui/
│       ├── frame.ts           # Pure stateless full-screen layout and renderFrame
│       ├── terminal.ts        # Interactive TTY controller (raw mode, alternate screen)
│       ├── plain.ts           # Line output for pipes, logs and background jobs
│       ├── commands.ts        # Command language shared by both terminal front ends
│       ├── format.ts          # Sanitizing, truncation, colors, tables
│       ├── styles/
│       │   └── dashboard.css  # Tailwind input for npm run build:css
│       └── public/
│           ├── index.html     # The dashboard page (no framework)
│           └── dashboard.css  # Its styles, generated from the classes in index.html
└── tests/                     # Vitest: unit, secret redaction, API, dashboard script, CLI end-to-end
```

## Contributing & Local Development

```bash
git clone https://github.com/uwejettkant/strayps.git
cd strayps
npm install

npm run check     # Typecheck, 563 automated tests (Vitest), build — the gate before every commit
npm test          # Tests only
npm run build     # Bundle library, binary and .d.ts types via tsup
npm run demo      # Simulated session, ends and pauses nothing real
npm run dev       # Run strayps on this repository from the sources
```

Development and building from source need Node 22.12 or newer (running the published package needs Node 20 or newer). Rules for coding agents working on this repository are in [`AGENTS.md`](https://github.com/uwejettkant/strayps/blob/main/AGENTS.md). Bugs and feature requests go into GitHub issues; security problems are reported privately, see [`SECURITY.md`](https://github.com/uwejettkant/strayps/blob/main/SECURITY.md).

## License

Released under the [MIT License](https://github.com/uwejettkant/strayps/blob/main/LICENSE). Copyright © 2026 [Uwe Jettkant](https://uwe-jettkant.de).
