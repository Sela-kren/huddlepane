# HuddlePane architecture

This document is the contract between the Rust backend (`src-tauri/`) and the React frontend (`src/`). The Rust types in `src-tauri/src/core/` and the TypeScript types in `src/ipc/types.ts` encode it; when they disagree with this file, this file wins and the code is a bug.

## 1. Overview

HuddlePane is a Tauri v2 desktop app. Its workspace is a VS Code-style grid of tabbed and split terminals. Each terminal shows a **session**: a long-lived process (a coding agent such as Claude Code, or a plain shell) that is owned by a **persistence backend**, not by the window. Closing the window detaches from sessions; it never stops them.

```
+------------------------- HuddlePane GUI process --------------------------+
|  WebView (React)                       Rust (Tauri)                       |
|  src/ipc/api.ts  --invoke/Channel-->   commands/*  -->  core::Core        |
|                  <--events---------                      |                |
+----------------------------------------------------------|----------------+
                                                           |
                       +-----------------------------------+------------------+
                       | SessionBackend                                       |
                       |  TmuxBackend        (macOS/Linux with tmux)          |
                       |  NativeHostBackend  (Windows; Unix fallback)         |
                       +--------------------+---------------------------------+
                                            |
       tmux server (agentdeck-* sessions)   |   agentdeck --host (loopback TCP)
                                            v
                                  agent / shell processes in PTYs
                                            |
                         agentdeck hook <event>  -->  ~/.agentdeck/status/*.json
```

### Process roles of the single executable

`main.rs` dispatches on the first argument **before** Tauri starts:

| Invocation                 | Role                                                                                        | Window |
| -------------------------- | ------------------------------------------------------------------------------------------- | ------ |
| `agentdeck`                | GUI                                                                                         | yes    |
| `agentdeck --host`         | Native session host daemon (started detached)                                               | no     |
| `agentdeck hook <event>`   | Claude Code hook handler, reads JSON on stdin                                               | no     |
| `agentdeck --host-running` | Exit 0 if a host answers, 1 if not                                                          | no     |
| `agentdeck --stop-host`    | Stop the host and every session (installer hooks); exit 0 stopped, 1 none running, 2 failed | no     |

Release builds use the Windows GUI subsystem, so `--host` and `hook` have no console. Piped stdin still works for `hook` because the parent passes the pipe handles. (PowerShell does not wait for a GUI-subsystem program it runs directly; pipe its output, e.g. `| Out-Null`, to wait and to get `$LASTEXITCODE`. Claude Code and other programs that spawn the hook do wait.)

The Windows installer runs `--host-running` and `--stop-host` of the installed exe before an upgrade or uninstall (`src-tauri/windows/installer-hooks.nsh`), because a running host keeps the exe locked.

## 2. Module map

```
src-tauri/src/
  main.rs            argv dispatch: --host | hook | GUI
  lib.rs             Tauri builder, plugin init, command registration, TauriEvents (EventSink)
  commands/          thin #[tauri::command] wrappers, no logic
    profile.rs       profiles_list, profile_add, agents_detect, profile_link, profile_rename,
                     profile_delete
    session.rs       sessions_list, session_create, session_stop, session_restart, session_rename, session_remove
    pty.rs           pty_attach, pty_write, pty_resize, pty_detach
    remote.rs        machines_list, machine_save, machine_delete, machine_test, machine_reconnect, remote_session_create
    layout.rs        layout_load, layout_save, settings_get, settings_set
    system.rs        env_check, git_info, open_folder, open_url, pick_folder
    notify.rs        notify_show, window_focused (desktop notifications)
  core/              NO `tauri` imports anywhere in this tree
    mod.rs           Core service (cheap Clone, managed state), CoreConfig, EnvInfo, EventSink, DataSink
    tests.rs         Core tests with an in-memory backend
    error.rs         AppError { code, message }, ErrorCode, AppResult
    config.rs        AppPaths (~/.agentdeck layout), Settings, Theme, BackendPreference
    fsutil.rs        atomic writes (temp + rename), private files, JSON helpers
    profile.rs       AgentKind, Profile, validate_name, ProfileStore (profiles.json)
    session.rs       Session, SessionStatus, BackendKind, events, SessionRegistry, names/slugs, reconcile
    launch.rs        what a session runs: agent / command / default shell resolution, Windows .cmd handling
    pty.rs           PtySize, PtySpawn, trait PtyBackend, trait PtyHandle, PortablePtyBackend, MockPtyBackend
    tmux.rs          trait Tmux, CliTmux, NewSessionSpec, argv builders
    backend.rs       trait SessionBackend, trait SessionStream, select_backend, TmuxBackend
    host.rs          native host daemon: HostInfo, framing, ClientMsg/HostMsg, ring buffer, run_host, HostThread
    host_client.rs   NativeHostBackend (GUI side of the host protocol), spawn_detached_host
    remote.rs        Machine (machines.json), remote sessions, connection state and retries
    ssh.rs           ssh argv, remote scripts and their quoting, parsing of the answers (no I/O)
    worktree.rs      GitInfo, WorktreeInfo, git_info, create_worktree
    status.rs        StatusFile, StatusWatcher (notify), effective_status heuristics
    hook.rs          HookEvent, run_hook, Claude settings.json hook merge
    runner.rs        trait CommandRunner, SystemRunner, MockRunner (for tests)
    testutil.rs      TempDir (tests only)
src-tauri/tests/host_integration.rs   real host + ConPTY/openpty end-to-end test
src-tauri/examples/hostctl.rs         dev tool: drive the host without the GUI

src/
  main.tsx, App.tsx, index.css
  ipc/types.ts       contract types (mirror of core)
  ipc/api.ts         the ONLY module that calls invoke/listen/Channel
  components/        chrome: ActivityBar, Sidebar, StatusBar, dialogs
  panes/             workspace: split tree, tab groups
  terminal/          xterm.js wrapper, themes, addons
  palette/           command palette and keybindings
  stores/            zustand stores
  themes/            built-in color themes
  app/notifications.ts, app/notifyRules.ts   desktop notifications
```

Rules:

- `core/` never imports `tauri`. Tauri specifics (AppHandle, Channel, State) stay in `commands/` and `lib.rs`. Outbound events go through the `EventSink` trait; PTY output goes through `DataSink` (a boxed `Fn(Vec<u8>) -> bool`).
- Short-lived external commands (git, tmux management, `--version`) go through `CommandRunner` so tests can mock them. Interactive processes go through `PtyBackend`.
- Every command is `async` and runs its (blocking) core call on Tauri's blocking pool (`commands::blocking`), and returns `Result<T, AppError>`.

## 3. Data on disk

```
~/.agentdeck/                     (override with AGENTDECK_HOME)
  config.toml                     Settings
  layout.json                     opaque layout blob from the frontend
  sessions.json                   { version: 1, sessions: Session[] }
  profiles.json                   { version: 1, profiles: [{ name, agent, color, linked? }] }
  claude-hooks.json               status hooks for linked Claude profiles (section 9)
  machines.json                   { version: 1, machines: [{ id, name, destination, port }] }
  host.json                       { port, token, pid } of the native host (0600 on Unix)
  host.lock                       locked by the running host (single instance)
  profiles/<name>/                agent config dir (CLAUDE_CONFIG_DIR / CODEX_HOME)
  status/<session-id>.json        written by `agentdeck hook`
  trash/profile-<name>-<time>/    config dirs of deleted profiles
  logs/host.log                   native host log (truncated past 5 MB)
```

All writes are atomic (temp file in the same dir, then rename). A corrupt `sessions.json`, `profiles.json` or `machines.json` is moved aside as `*.corrupt-<time>` and startup continues.

HuddlePane never reads, copies or logs files that the agent writes inside a profile dir. It creates the dir, sets an env var and, for Claude profiles only, merges its status hooks into `<dir>/settings.json` (section 9). `settings.json` is the only file it ever opens there.

A **linked** profile uses the login the agent already had on this computer (`~/.claude`, `~/.codex`, `~/.gemini`). It has no folder under `profiles/` and sets no env var. HuddlePane never writes to, moves or deletes the agent's own folder: renaming or deleting a linked profile only changes `profiles.json`, and Claude gets its status hooks with `--settings ~/.agentdeck/claude-hooks.json`. `agents_detect` finds these logins by checking which files exist, without opening them.

**MCP servers and skills** (`core/tools.rs`). A profile's agent does not see what the user added to `~/.claude`, so with `shareTools` (on by default) sessions get it as start arguments: for Claude `--plugin-dir` for each skill and `--mcp-config ~/.agentdeck/tools/<set>.json`, for Codex `-c mcp_servers...` for servers that need no key. Servers come from `~/.claude.json`: those of the user, and those of the project folder the session runs in. The file can hold keys, so it is private to the user, and `tools_list` returns names, programs and hosts only.

## 4. Types

All payload structs use serde `rename_all = "camelCase"`. Optional values are `null` on the wire (never omitted) unless noted.

### AgentKind

Internally tagged on `type`:

```ts
type AgentKind =
  | { type: 'claude' }
  | { type: 'codex' }
  | { type: 'gemini' }
  | { type: 'aider' }
  | { type: 'custom'; command: string };
```

Launch env per kind: `claude` sets `CLAUDE_CONFIG_DIR=<configDir>`; `codex` sets `CODEX_HOME=<configDir>`; others set nothing. Every session also gets `AGENTDECK_SESSION=<session id>`, `AGENTDECK_NAME=<display name at creation>`, `AGENTDECK_PROFILE=<profile>` (when set), `AGENTDECK_HOME=<data root>` (so the hook writes where the GUI watches), `COLORTERM=truecolor`, and on Unix `TERM=xterm-256color`. The `AGENTDECK_*` vars let discovery re-adopt a session missing from `sessions.json`.

### Profile

```ts
interface Profile {
  name: string; // [a-zA-Z0-9_-]{1,32}, unique, also the dir name
  agent: AgentKind;
  color: string; // CSS color
  configDir: string; // absolute path of ~/.agentdeck/profiles/<name>/, or the agent's own folder
  linked: boolean; // uses the login the agent already had on this computer
}

interface DetectedAgent {
  agent: AgentKind;
  configDir: string;
  installed: boolean; // the program is on PATH
}
```

### SessionStatus, BackendKind

```ts
type SessionStatus = 'working' | 'idle' | 'waiting' | 'stopped' | 'disconnected';
type BackendKind = 'tmux' | 'native' | 'remote';
```

`disconnected` and `remote` belong to sessions on other machines (section 8.3).

### WorktreeInfo, GitInfo

```ts
interface WorktreeInfo {
  path: string;
  branch: string;
  repoRoot: string;
}
interface GitInfo {
  isRepo: boolean;
  branch: string | null;
  root: string | null;
}
```

### Session

```ts
interface Session {
  id: string; // UUID v4
  name: string; // display name, unique
  profile: string | null; // null = plain shell
  cwd: string;
  worktree: WorktreeInfo | null;
  command: string | null; // override; null = profile agent or default shell
  backend: BackendKind;
  machine: string | null; // id of the machine of a remote session; null = this computer
  backendName: string; // 'agentdeck-<...>' (tmux) or host session name
  status: SessionStatus;
  gitBranch: string | null;
  createdAt: string; // RFC 3339
}
```

### EnvInfo

```ts
interface EnvInfo {
  backend: 'tmux' | 'native'; // backend in effect for new sessions
  tmuxVersion: string | null;
  agents: Record<string, boolean>; // keys: claude, codex, gemini, aider
  platform: string; // Rust std::env::consts::OS: 'windows' | 'macos' | 'linux'
  defaultShell: string;
  homeDir: string; // the user's home folder, where New Shell opens when no session is active
}
```

### Settings

```ts
interface Settings {
  theme: 'dark' | 'light' | 'midnight' | 'ember' | 'paper' | 'high-contrast';
  backend: 'auto' | 'tmux' | 'native'; // default 'auto'
  fontSize: number;
  fontFamily: string;
  scrollback: number; // xterm.js scrollback lines
  notifyInput: boolean; // desktop notification when a session needs input, default true
  notifyFinished: boolean; // ... and when it finishes work, default false
}
```

### Machine, MachineCheck

```ts
interface Machine {
  id: string;
  name: string; // unique
  destination: string; // [user@]host or a name from the user's ssh config
  port: number | null;
  link: 'unknown' | 'checking' | 'connected' | 'retrying' | 'offline';
  message: string | null; // why it cannot be reached
}
interface MachineCheck {
  reachable: boolean;
  message: string | null; // why not
  signIn: boolean; // ssh wants to ask something first
  tmux: string | null; // version; null = not found
  agents: Record<string, boolean>; // claude, codex, gemini, aider
}
```

### AppError

```ts
interface AppError {
  code: ErrorCode;
  message: string;
}
```

Every command rejects with this shape. `message` is a friendly, actionable sentence suitable for a toast. Codes:

| Code                  | Meaning                                              |
| --------------------- | ---------------------------------------------------- |
| `tmux_not_installed`  | tmux backend requested but tmux is not on PATH       |
| `agent_not_on_path`   | the profile's agent binary was not found             |
| `session_name_clash`  | a session with that name already exists              |
| `not_a_git_repo`      | worktree requested but cwd is not inside a git repo  |
| `profile_exists`      | profile name already taken                           |
| `profile_not_found`   | no profile with that name                            |
| `profile_in_use`      | profile rename/delete refused while its sessions run |
| `session_not_found`   | no session with that id, or the attachment is gone   |
| `invalid_name`        | name fails validation                                |
| `host_unavailable`    | the native host could not be started or reached      |
| `chat_not_found`      | no chat with that id                                 |
| `bot_not_found`       | no bot with that id                                  |
| `chat_busy`           | a bot is writing in the chat                         |
| `bot_in_use`          | bot delete refused while it is in a chat             |
| `machine_not_found`   | no remote machine with that id                       |
| `machine_unreachable` | a remote machine could not be reached over SSH       |
| `machine_in_use`      | machine delete refused while it has sessions         |
| `io`                  | filesystem or process failure                        |
| `internal`            | anything else                                        |

The frontend must treat unknown codes as `internal`.

## 5. Commands

Command names are snake_case; arguments are passed as a camelCase object (Tauri maps `newName` to the Rust parameter `new_name`). Optional arguments may be `null` or omitted. Unit results resolve to `null` (typed as `void` in `api.ts`).

| Command                 | Arguments                                                         | Result                              |
| ----------------------- | ----------------------------------------------------------------- | ----------------------------------- |
| `profiles_list`         | none                                                              | `Profile[]`                         |
| `profile_add`           | `{ name, agent: AgentKind, color }`                               | `Profile`                           |
| `agents_detect`         | none                                                              | `DetectedAgent[]`                   |
| `profile_link`          | `{ name, agent, color }`                                          | `Profile`                           |
| `profile_rename`        | `{ name, newName }`                                               | `Profile`                           |
| `profile_delete`        | `{ name }`                                                        | `void`                              |
| `sessions_list`         | none                                                              | `Session[]`                         |
| `session_create`        | `{ name?, profile?, cwd, command?, worktree: boolean }`           | `Session`                           |
| `session_stop`          | `{ id }`                                                          | `void`                              |
| `session_restart`       | `{ id }`                                                          | `Session`                           |
| `session_rename`        | `{ id, name }`                                                    | `Session`                           |
| `session_remove`        | `{ id }`                                                          | `void`                              |
| `pty_attach`            | `{ sessionId, cols, rows, onData: Channel<ArrayBuffer> }`         | `string` (attachId)                 |
| `pty_write`             | `{ attachId, data: string }`                                      | `void`                              |
| `pty_resize`            | `{ attachId, cols, rows }`                                        | `void`                              |
| `pty_detach`            | `{ attachId }`                                                    | `void`                              |
| `layout_load`           | none                                                              | `unknown \| null`                   |
| `layout_save`           | `{ layout: unknown }`                                             | `void`                              |
| `settings_get`          | none                                                              | `Settings`                          |
| `settings_set`          | `{ settings: Settings }`                                          | `void`                              |
| `env_check`             | none                                                              | `EnvInfo`                           |
| `tools_list`            | none                                                              | `ToolInfo[]`                        |
| `git_info`              | `{ path }`                                                        | `GitInfo`                           |
| `open_folder`           | `{ path }`                                                        | `void`                              |
| `open_url`              | `{ url }`                                                         | `void`                              |
| `pick_folder`           | none                                                              | `string \| null`                    |
| `notify_show`           | `{ title, body, target? }`                                        | `void`                              |
| `window_focused`        | none                                                              | `boolean`                           |
| `bots_list`             | none                                                              | `Bot[]`                             |
| `bot_save`              | `{ id?, name, role, profile, canEdit, canRun, canSearch, tools }` | `Bot`                               |
| `bot_delete`            | `{ id }`                                                          | `void`                              |
| `chats_list`            | none                                                              | `ChatSummary[]`                     |
| `chat_get`              | `{ id }`                                                          | `ChatDetail`                        |
| `chat_create`           | `{ kind, name?, cwd?, botIds }`                                   | `ChatDetail`                        |
| `chat_update`           | `{ id, name, botIds }`                                            | `ChatDetail`                        |
| `chat_delete`           | `{ id }`                                                          | `void`                              |
| `chat_send`             | `{ id, text, images }`                                            | `ChatDetail`                        |
| `chat_image_add`        | `{ id, data }` (base64)                                           | the picture's name                  |
| `chat_task`             | `{ id, change }`                                                  | `ChatDetail`                        |
| `chat_answer`           | `{ id, askId, allow, always }`                                    | `void`                              |
| `chat_stop`             | `{ id, botId? }`                                                  | `void`                              |
| `chat_clear`            | `{ id, botId? }`                                                  | `ChatDetail`                        |
| `chat_compact`          | `{ id, botId? }`                                                  | `ChatDetail`                        |
| `chat_image`            | `{ id, name }`                                                    | bytes                               |
| `chat_continue`         | `{ id, botId? }`                                                  | `void`                              |
| `machines_list`         | none                                                              | `Machine[]`                         |
| `machine_save`          | `{ id?, name, destination, port? }`                               | `Machine` without `link`, `message` |
| `machine_delete`        | `{ id }`                                                          | `void`                              |
| `machine_test`          | `{ destination, port? }`                                          | `MachineCheck`                      |
| `machine_reconnect`     | `{ id }`                                                          | `void`                              |
| `remote_session_create` | `{ machine, name?, cwd, command? }`                               | `Session`                           |

Semantics:

- `sessions_list` returns known sessions **and** discovers sessions still running in the backend (tmux sessions named `agentdeck-*`, or sessions the native host reports) that are missing from `sessions.json`, re-adopting them. Sessions whose process is gone get `status: "stopped"`.
- `session_create`: `profile` omitted = plain shell in the default shell. `command` overrides the program. `worktree: true` creates a git worktree from `cwd` and runs the session in it (`not_a_git_repo` otherwise). `name` omitted = generated (`<profile> N`, `shell N`). Names are trimmed, 1 to 64 characters without control characters (`invalid_name`), unique case-insensitively (`session_name_clash`). `cwd` must be an existing absolute folder (`~` is expanded; `io` otherwise). Before spawning, the program is resolved on PATH (`agent_not_on_path`, with an install hint per agent kind).
- The backend name is `agentdeck-<slug>`, the slug being the lowercase ASCII form of the name (`[a-z0-9-]`, at most 40 chars, `-2`, `-3`... on clashes with stored or running sessions). Worktrees use the same slug: folder `<repo parent>/<repo>-<slug>`, branch `agentdeck/<slug>` (with a `-N` suffix when either exists).
- `session_stop` kills the process tree but keeps the session entry (status `stopped`); `session_restart` respawns it with the same id, name, cwd, profile and command; `session_remove` stops it if needed and deletes the entry. Worktrees are never deleted: the path stays in `worktree.path` until removal and is logged on removal.
- `profile_rename` moves the config dir and updates stopped sessions of the profile; `profile_rename` and `profile_delete` fail with `profile_in_use` while a session of the profile is running (its env points at the dir). `profile_delete` moves the config dir to `~/.agentdeck/trash/` instead of deleting it (the agent's login and history survive a misclick); stopped sessions of a deleted profile stay listed and `session_restart` reports `profile_not_found`.
- `settings_set` with a new `backend` applies to new sessions; existing sessions stay on the backend that owns them.
- Closing a window detaches all its attachments (`WindowEvent::Destroyed`); sessions keep running.
- `session_rename` changes the display name only; `backendName` is stable.
- `pty_*`: see section 7. `pty_write.data` is the string from xterm's `onData`, encoded as UTF-8 by the backend.
- `open_url` opens an `http`/`https` URL (anything else is `io`) in the default browser; terminal links use it, since `window.open` does nothing in the webview.
- `pick_folder` uses `tauri-plugin-dialog`; `open_folder` and `open_url` use `tauri-plugin-opener`, `notify_show` uses `tauri-plugin-notification`. They are called from Rust, so the webview capability only needs `core:default`.

## 6. Events

Emitted globally by the backend (`AppHandle::emit`):

| Event                | Payload                                                  | When                                                 |
| -------------------- | -------------------------------------------------------- | ---------------------------------------------------- |
| `session-status`     | `{ id: string, status: SessionStatus }`                  | a status file changed or a process exited            |
| `sessions-changed`   | none                                                     | any session was added, removed or renamed            |
| `pty-exit`           | `{ attachId: string }`                                   | an attachment's stream ended by itself               |
| `chat-changed`       | `{ id: string \| null }`                                 | a chat changed, or (`null`) the bot list             |
| `chat-live`          | `{ id, botId, text, steps, images, startedAt, waiting }` | a bot wrote more of the reply it is working on       |
| `notification-click` | `{ target: string }`                                     | a desktop notification was clicked                   |
| `machines-changed`   | none                                                     | the machines, or whether one can be reached, changed |

On `sessions-changed` the frontend calls `sessions_list` again.

`pty-exit` fires only when the stream ended on its own: the session's process exited (the native host sends the exit notice first), the backend connection was lost, or the webview stopped receiving. It never fires for `pty_detach` or a window close, so the frontend can treat it as "this terminal is no longer live" and refresh the session list to learn whether the process is gone.

## 6.1 Agent chat

A bot is a name, a role and a Claude or Codex profile. A chat is `direct` (one or two bots) or a `group`. The types are in `core/chat.rs` and `src/ipc/types.ts`.

- Engine (`core/chat.rs`): each turn runs in its own thread, taken from the chat's `pending` queue: one at a time in a direct chat, up to four at once in a group, never two of the same bot. A bot leaves the queue when its turn starts; on disk the running ones still count as due. In a direct chat two bots alternate until one ends its message with `[END]`. In a group the bots @mentioned in a message go into the queue; a user message without a mention goes to the first bot.
- A chat pauses after 10 bot replies without a user message, on `chat_stop` and after an app restart. `chat_continue` resumes it, starting with the bot that was interrupted. A bot whose turn failed stays in the queue and waits for the user, while the others go on; `chat_continue` with `botId` (Try Again), a message to it, or `chat_continue` without one lets it answer again.
- A turn counts as stuck after 10 minutes without any output (30 with MCP servers), or 30 while a step runs, since a build or a render prints nothing until it is done.
- A user message to a paused chat drops the queue and starts over.
- A turn (`core/chat_claude.rs`) is one `claude -p` process: prompt on stdin, JSON on stdout, `CLAUDE_CONFIG_DIR` of the bot's profile. Each bot keeps its own Claude conversation per chat (`--session-id`, then `--resume`) and receives only the messages it has not seen. Editing a chat or a bot starts new conversations with the history replayed.
- Bots are read-only: `--restricted --tools Read,Glob,Grep --permission-prompts none --strict-mcp-config`. They run in the chat's folder, or in an empty `chats/rooms/<id>/`.
- A bot with `canEdit` (off by default) may change files in chats that have a folder. It gets `--tools Read,Glob,Grep,Edit,Write --permission-mode acceptEdits --settings <rules>` on top of the flags above.
  - `--restricted` confines the file tools to the chat's folder, also through `..`, symlinks and junctions. `acceptEdits` does not cover the paths Claude Code protects (`.git`, `.claude`, `.mcp.json`, `.vscode`, shell and package manager config): it asks, and `--permission-prompts none` turns that into no.
  - The rules file (`edit_rules` in `core/chat_claude.rs`) denies edits to the `LOCKED` paths, which adds `.github`, `.githooks`, `.codex`, `.gemini`, `.cursor`, `CLAUDE.md` and `AGENTS.md`.
  - The engine refuses the turn when the folder is, or contains, the home folder or HuddlePane's data, or lies inside that data.
  - Not prevented: ordinary project files that run later (`package.json` scripts, build files, source code), hard links, and other chats or sessions that edit the same folder at the same time.
- Asking: a bot with `canRun` (in a chat with a folder) also gets `Bash,PowerShell`, one with `canSearch` gets `WebSearch,WebFetch`. Those turns run with `--permission-prompts host --permission-prompt-tool stdio --input-format stream-json`: Claude prints a `control_request` for what its own rules do not allow, and `TurnHost::decide` answers on stdin. Commands, protected files and web pages become a `ChatAsk` in `ChatSummary.asks` until `chat_answer`; everything else is denied. With `canRun`, `canEdit` uses `--allowedTools "Edit(**)"` instead of `acceptEdits`, which would also approve `rm` and `mv`. The turn's time limit stands still while it waits.
- Taking turns: local (stdio) MCP servers are not approved in advance but also go through `decide`. The first bot to use one keeps it until its turn ends (`Desks`); others wait, shown as `waiting` in `chat-live`. Codex cannot be held back inside a turn, so it waits before it starts.
- Tasks (`core/chat_tasks.rs`): bots of a group plan and report in a `<tasks>` block at the end of a reply (`add 2 @Name after 1: what`, `done 1`, `open 1`, `drop 1`), which is taken out of the message. A task whose `after` tasks are done gives its bot a turn. A bot with MCP servers has to show a picture before its task counts as done; it is told once.
- Pictures from the user are kept like those of bots. The prompt names their files, whose folder is added with `--add-dir`; Codex gets them with `--image`.
- A Codex turn (`core/chat_codex.rs`) is one `codex exec --json` process. Codex reads files by running commands, so they run in its read-only sandbox (no changes, no network; on Windows it cannot stop reads outside the folder). Without a chat folder commands are off. The user's Codex settings are not loaded. Codex picks the conversation id, which comes back in `Reply`.
- How full a bot's memory is (`BotContext`: tokens used, and the most that fit) is kept per member of a chat. Claude reports it in its stream; for Codex, and for conversations from before it was counted, `core/chat_context.rs` reads it from the end of the agent's own conversation file.
- A bot's `tools` are ids of MCP servers and skills (`mcp:blender`, `skill:blender-3d`) from `core/tools.rs`, none by default. Only those are given to the agent, and approved in advance (local servers: see Taking turns). What an MCP server does is outside the limits above. A bot may read its skills and not change them. A bot with MCP servers can also open files in `chats/rooms/<id>/`, where it has them save renders and other files.
- Pictures (`core/chat_pictures.rs`): images that MCP tools return, image files saved in the bot's `chats/rooms/<chat>/<bot>/` during the turn, and image files in the chat's folder or Temp that the answer names are copied to `chats/images/<chat>/<hash>.<type>`. Messages hold the names; `chat_image` returns the bytes.
- `chat_clear` starts a chat over: a copy of it goes to `trash/`. `chat_compact` has the bots write a summary of their conversation; the next turn starts a new conversation with that summary and the messages not seen yet.
- Files: `chats/bots.json`, `chats/<id>.json` (messages and queue), `chats/prompts/` (each bot's instructions and edit rules). Deleting a chat moves its file to `trash/`.
- In the frontend a chat is a workspace tab whose id is `chat:<chat id>`.
- Unread badges (`src/stores/unread.ts`): `ChatSummary.replyCount` counts the messages that are not from the user. How many of them were seen is kept per chat in localStorage (`agentdeck.chats.read`); a chat is seen while its tab is on screen and the window is not hidden. A chat without a mark counts as read.

## 6.2 Desktop notifications

- `src/app/notifyRules.ts` decides (pure, unit tested): a session that starts waiting, or that goes from working to idle after at least 5 s of work, when the user is not looking at it. Looking = the window is in front and the session's tab is visible.
- No floods: nothing in the first 5 s after app start or after a terminal attaches, once per wait, and finished work once until the user looks. Using the app (focus, key, click, tab change) counts as looking at what it shows.
- `src/app/notifications.ts` watches the session store and has `sendNotification({ title, body, tabId? })` and `isLookingAt(tabId)` for other features. Never put terminal or chat content in a notification.
- `notify_show` shows it. The plugin reports a click on Windows only while the notification is on screen, not from the notification center. A click brings the window forward and emits `notification-click` with the `target` tab id.
- `window_focused` asks Windows for the foreground window: in WebView2 neither `document.hasFocus()` nor the blur event notices a minimized window, and tao's `is_focused` is false while the webview has the keyboard.

## 6.3 Search and themes

- The Sessions view is filtered in the frontend (`components/views/sessionFilter.ts`). "Search All Terminals" (`terminal/searchBuffers.ts`) reads only the xterm.js buffers of terminals that were shown since the app started. Neither reads any file of an agent.
- `src/themes/themes.ts` lists the themes. App colors are CSS variables selected by `<html data-theme>` (`themes/themes.css`; Dark and Light Modern in `index.css`), terminal colors are in `terminal/theme.ts`. `<html>` also has the class `dark` or `light`. `themes.test.ts` checks every theme: 4.5 to 1 for text (7 to 1 in High Contrast), 3 to 1 for icons.

## 7. PTY streaming flow

```
xterm.js                api.ts                      commands/pty.rs              core::Core            SessionBackend
   |  ptyAttach(id,c,r,cb) |                              |                          |                       |
   |---------------------->| new Channel<ArrayBuffer>     |                          |                       |
   |                       |-- invoke pty_attach -------->| Channel<InvokeResponseBody>                      |
   |                       |                              |-- pty_attach(DataSink) ->|-- attach(name,size) ->|
   |                       |<-- attachId -----------------|<-------------------------|<-- SessionStream -----|
   |                       |                              |      reader thread: read() -> DataSink           |
   |<-- Uint8Array --------|<== InvokeResponseBody::Raw(bytes) => ArrayBuffer ======|                       |
   |  onData(str) -------->|-- pty_write {attachId,data} ------------------------->| stream.write          |
   |  onResize ----------->|-- pty_resize ---------------------------------------->| stream.resize         |
   |                       |<-- event pty-exit {attachId} (stream ended, not detach)                      |
```

Binary output: the command takes `on_data: tauri::ipc::Channel<InvokeResponseBody>` and sends `InvokeResponseBody::Raw(Vec<u8>)`. Tauri delivers raw bodies to JS as an `ArrayBuffer` (small payloads inline, large ones via its internal fetch path). A `Channel<Vec<u8>>` must NOT be used: `Vec<u8>` is `Serialize`, so it would arrive as a JSON array of numbers. This was verified against `tauri-2.13.0/src/ipc/channel.rs`.

The reader thread reads up to 64 KiB per chunk and stops when the channel send fails (webview gone). Each attachment has its own `attachId`; several panes may attach to the same session. Detaching (tab closed, window closed) never stops the session.

## 8. Persistence backends

Selection (`core::backend::select_backend`): `native` always; `tmux` requires tmux on PATH and a non-Windows OS (`tmux_not_installed` otherwise); `auto` picks tmux when available on macOS/Linux, native otherwise. On macOS/Linux the GUI imports the login shell's PATH at startup (`$SHELL -l -c`), because apps started from the Dock or a launcher do not inherit it.

### 8.0 What a session runs (`core::launch`)

The agent (or shell) is the session's process: when it exits the session becomes `stopped` and the terminal shows `[agentdeck] Process exited with code N` (native) or tmux's own `[exited]`. Programs are resolved to absolute paths before spawning.

- Plain shell: Windows `pwsh -NoLogo`, else `powershell -NoLogo`, else `%ComSpec%`; Unix `$SHELL -l` (or `/bin/sh -l`).
- Agent: `claude` / `codex` / `gemini` / `aider` on PATH; `custom` and `command` overrides are split into words (double quotes group; on Unix also single quotes and backslashes).
- Windows: resolution honours PATHEXT. `.cmd` / `.bat` (npm shims such as `claude.cmd`) run as `%ComSpec% /d /c <path> <args>`; when both the path and an argument need quoting, the 8.3 short path is used. `.ps1` runs as `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <path>`. `.exe` (such as the native `claude.exe`) runs directly.

```rust
pub trait SessionBackend: Send + Sync {
    fn kind(&self) -> BackendKind;
    fn create(&self, spec: &BackendSpawn) -> AppResult<()>;
    fn list(&self) -> AppResult<Vec<BackendSession>>;
    fn exists(&self, backend_name: &str) -> AppResult<bool>;
    fn kill(&self, backend_name: &str) -> AppResult<()>;
    fn rename(&self, backend_name: &str, new_backend_name: &str) -> AppResult<()>;
    fn attach(&self, backend_name: &str, size: PtySize) -> AppResult<Box<dyn SessionStream>>;
}
pub trait SessionStream: Send {
    fn take_reader(&mut self) -> Option<Box<dyn Read + Send>>;
    fn write(&mut self, data: &[u8]) -> AppResult<()>;
    fn resize(&mut self, size: PtySize) -> AppResult<()>;
    fn detach(&mut self) -> AppResult<()>;
}
```

### 8.1 tmux backend

- Each session is a tmux session named `agentdeck-<slug>`.
- Create: `tmux new-session -d -s <name> -x <cols> -y <rows> -c <cwd> -e KEY=VAL ... 'exec <quoted program> <quoted args>'` through `CommandRunner` (a single sh-quoted command with `exec`, so paths with spaces survive tmux's `sh -c` and the program replaces the shell). `-e` requires tmux 3.0 or newer.
- Attach: spawn `tmux attach-session -t =<name>` in a local PTY (`PtyBackend`), with `TMUX`/`TMUX_PANE` removed from its env so a GUI started inside tmux is not refused as nested.
- `list` (`list-sessions -F '#{session_name}\t#{session_created}\t#{session_attached}\t#{session_activity}\t#{session_path}'`; "no server running" = empty), `has-session -t =name`, `kill-session -t =name`, `rename-session -t =old new`, `show-environment -t =name` (re-adoption) and `capture-pane -p -t =name:` (waiting heuristic) run through `CommandRunner`.
- A tmux session ends with its process, so a listed session is alive and an absent one is `stopped`.
- Detach = kill the local tmux client process; the tmux server keeps the session.

### 8.2 Native host backend

The app's own executable, started detached as `agentdeck --host`:

- Owns one PTY per session via `portable-pty` (ConPTY on Windows). Each Windows session is put in its own Job object, so `kill` terminates the whole process tree (node, git, ... started by the agent); on Unix the session's process group gets SIGHUP, then SIGKILL after 1.5 s.
- Keeps a 256 KiB scrollback ring buffer per session and replays it to each new attachment (starting after the first newline once old data has been dropped). Any number of attachments per session; the last resize wins.
- Terminal queries (cursor position / device attribute requests, DECRQM, XTVERSION, color queries, window reports) are removed from the replay and from every attachment but the oldest, so each query is answered exactly once. While nobody is attached the host answers ConPTY's startup cursor position request itself.
- A process that exits stays listed (`alive: false`, `exitCode`, replay plus an exit notice) until `kill`, or until `create` with the same name replaces it. `kill` stops the tree and forgets the session.
- Single instance: the host holds an exclusive lock on `host.lock` for its lifetime; a second `--host` exits immediately.
- Binds `127.0.0.1:0` only, generates a random token (UUID v4, compared in constant time), writes `~/.agentdeck/host.json` = `{ port, token, pid }` atomically (0600 on Unix; on Windows the file inherits the user-only ACL of the profile folder).
- The GUI reads `host.json`, connects and sends `hello` (a dead pid simply fails to connect). If that fails it spawns `agentdeck --host` detached and polls for up to 10 s, then fails with `host_unavailable`. Detached spawn: Windows `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB` (retried without breakaway if the parent job forbids it, in which case the host only lives as long as that job, e.g. under `cargo run`); Unix `setsid`. stdio is null, the cwd is the data root, and `AGENTDECK_HOME` is passed through.
- `helloOk.version` carries the host's app version; a host speaking another `protocol` answers `hello` with `error` (`host_unavailable`).
- Exits by itself after 10 minutes (`AGENTDECK_HOST_IDLE_SECS`) with no live session and no connection, and never otherwise except on `shutdown` (`force: false` is refused while sessions run). On exit it removes `host.json` if it still holds its own token. Logs go to `~/.agentdeck/logs/host.log`.

Wire protocol (version 1): every frame is `u32 BE length | u8 kind | payload`, length includes the kind byte, max 1 MiB. Kind `1` = control JSON, kind `2` = raw terminal bytes.

Control messages are internally tagged on `op`, camelCase:

```
client -> host                                   host -> client
{op:"hello", token, protocol}                    {op:"helloOk", pid, protocol, version}
{op:"create", reqId, spec:{name, program, args,  {op:"ok", reqId}
   env:[[k,v]...], cwd, cols, rows}}
{op:"list", reqId}                               {op:"sessions", reqId, sessions:[{name, alive, pid, created, exitCode,
                                                    spec?, lastOutputMs?, tail?}]}
{op:"exists", reqId, name}                       {op:"exists", reqId, exists}
{op:"kill", reqId, name}                         {op:"ok", reqId}
{op:"rename", reqId, name, newName}              {op:"ok", reqId}
{op:"shutdown", reqId, force}                    {op:"ok", reqId}
                                                 {op:"error", reqId|null, error:{code, message}}
{op:"attach", name, cols, rows}                  {op:"attached", name}  then Data frames (replay, then live)
{op:"resize", cols, rows}                        {op:"exited", name, code}
{op:"detach"}
Data frames = keyboard input                     Data frames = terminal output
```

A connection that sends `attach` becomes an attach connection for its lifetime; others are control connections. A wrong token gets `error` and the socket is closed. Attaching to an unknown session gets `error` (`session_not_found`). When the process exits, attachments receive a final Data frame with the exit notice, then `exited`, then the socket closes.

`spec` (the create request: cwd and HuddlePane env vars, for re-adoption), `lastOutputMs` (last output that was not input echo, for the activity heuristic) and `tail` (last ~1.5 KB of output as text, for the waiting heuristic) are additive v1 fields; clients treat them as optional.

### 8.3 Remote sessions (`core::remote`, `core::ssh`)

A remote session is a tmux session on another machine, reached with the system's `ssh`. It is not a `SessionBackend`: `Core` hands sessions with `backend: "remote"` to `core::remote`, so the reconcile and adopt logic of the local backends never sees them.

- **Terminal**: each tab runs `ssh -tt -e none <options> [-p <port>] -- <destination> "sh -c '... exec tmux -u attach-session -t =<name>'"` in a local PTY of the GUI process. ssh may ask its questions there. Detach = kill that ssh.
- **Background** (create, list, stop, test): `ssh -T -n -o BatchMode=yes <options> [-p <port>] -- <destination> "sh -c '<script>'"`, with a hard time limit (25 or 45 s), no console window, and never while holding `Core`'s `ops` lock. BatchMode cannot ask for a password, so the user needs a key, an agent or Tailscale SSH.
- **Options**: `-a -x`, `ConnectTimeout=10`, `ServerAliveInterval=10`, `ServerAliveCountMax=3`, `ClearAllForwardings=yes`, `ControlMaster=no`, `ControlPath=none` (Windows has none, and a shared connection that died in a sleep hangs everything on it), `PermitLocalCommand=no`, `RemoteCommand=none`. Host key checking stays as the user's ssh sets it up.
- **Quoting**: the remote login shell may be any shell, so the command is always `sh -c '<fixed script>'` and every value from the user is written in it as `"$(printf %b "<octal escapes>")"`. Destinations have a strict character set and come after `--`. The folder goes through `cd`, not `tmux new-session -c`, which would expand `#(...)`.
- **Names**: `agentdeck-<slug>-<8 characters of the session id>`. The tmux session carries `AGENTDECK_SESSION=<id>`, and stopping it requires that value to match. Remote sessions are never adopted.
- **Accounts**: `profile` is `null`. Agents use the login on that machine; the app takes its own and the agents' variables out of ssh's environment, so that no `SendEnv` can send them.
- **Status**: from memory only, never from a call. A connected terminal = output heuristics (section 9.2, rule 3; hooks do not run there). No terminal = `idle` while the machine answers, else `disconnected`. `stopped` only when a listing that the machine answered does not have the session, or the user stopped it; an ssh exit code or an unclear answer never means that.
- **Reconnecting**: when a terminal's ssh ends, the machine is listed again after 0, 2, 4, 8, 15, 30, then every 60 s, at most 20 times, then it is `offline` until the user presses Reconnect. A needed password or a changed host key stops the retries at once. A gap of 30 s between two ticks means the computer slept and starts over. When a listing works, `session-status` goes from `disconnected` to `idle` and the frontend attaches again. Machines with running sessions and no terminal are listed every 2 minutes, and once at startup.
- Removing a `disconnected` session only forgets it.

## 9. Hook and status flow

```
Claude Code (in a session, env AGENTDECK_SESSION=<id>)
   -> runs "<agentdeck exe>" hook <event>   with hook JSON on stdin
      -> HookEvent::parse(event) -> SessionStatus
      -> writes ~/.agentdeck/status/<id>.json atomically (temp + rename)
GUI StatusWatcher (notify on status/) -> parse -> update Session.status -> emit session-status
```

Event to status mapping:

| Hook event (CLI name)                                                  | Status    |
| ---------------------------------------------------------------------- | --------- |
| `user-prompt-submit`, `pre-tool-use`, `post-tool-use`, `subagent-stop` | `working` |
| `notification`                                                         | `waiting` |
| `stop`, `session-start`                                                | `idle`    |
| `session-end`                                                          | `stopped` |

`notification` is refined by the hook input's `notification_type`: `idle_prompt` = `idle`; `auth_*`, `quota_*`, `*_complete`, `agent_completed`, `elicitation_response`, `plugin_notification` are ignored (no write); anything else (`permission_prompt`, `elicitation_dialog`, `agent_needs_input`, or no type) = `waiting`.

Status file:

```json
{
  "sessionId": "...",
  "status": "idle",
  "event": "stop",
  "updatedAt": "2026-01-01T00:00:00Z",
  "message": "optional"
}
```

The hook handler always exits 0 (exit 2 would block the action in Claude Code), never prints to stdout (Claude adds the stdout of `UserPromptSubmit` and `SessionStart` hooks to the model context), and does nothing when `AGENTDECK_SESSION` is unset or not a valid id. It never writes prompt or transcript content; `message` is Claude's own notification text, truncated to 200 characters.

### 9.1 Registration in the profile's `settings.json`

On every Claude session create/restart, HuddlePane merges its hooks into `<configDir>/settings.json` (format per https://code.claude.com/docs/en/hooks). Events: `SessionStart`, `UserPromptSubmit`, `PreToolUse` (matcher `"*"`), `Notification`, `Stop`, `SessionEnd`. With Claude Code 2.1.139 or newer (detected with `claude --version`, cached per binary) the exec form is used, which spawns the program without a shell, so Windows paths with spaces need no quoting:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "C:\\Users\\me\\AppData\\Local\\HuddlePane\\agentdeck.exe",
            "args": ["hook", "stop"],
            "timeout": 10
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "...agentdeck.exe",
            "args": ["hook", "pre-tool-use"],
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

Older or unknown versions get the shell form, `"command": "<exe> hook <event>"`: on Windows the path uses forward slashes and its 8.3 short name if it has spaces, so it runs unquoted in Git Bash and PowerShell; a path that still needs quoting is double-quoted (bash, sh, cmd).

The merge is idempotent and preserves everything else (key order included): previous HuddlePane handlers (any `agentdeck` executable invoked with `hook <event>`, exec or shell form) are removed, matcher groups that become empty are dropped, then one group per event is appended. User hooks on the same events are kept. A `settings.json` that is not valid JSON is never overwritten (hooks are skipped with a warning).

### 9.2 Effective status

`core::status::effective_status`, evaluated on every 1 s tick and on every status file change:

1. Process gone (backend reports dead or missing) = `stopped`.
2. A hook status written during the current run of the process (not older than the backend's start time) wins. `working` with no output for 20 s decays to `idle` (Claude sends no `Stop` when a turn is interrupted); `stopped` from `session-end` while the process lives (e.g. `/clear`) = `idle`.
3. Otherwise output heuristics: a known approval prompt in the last lines of output after 0.7 s of quiet = `waiting`; output in the last 2 s (input echo excluded by the native host) = `working`; else `idle`.

Changes are emitted as `session-status`.

## 10. Layout model

The layout is owned by the frontend and stored by the backend as an opaque JSON blob (`layout_load` / `layout_save` to `~/.agentdeck/layout.json`). The backend never interprets it. Recommended shape (frontend-internal, versioned):

```ts
interface LayoutV1 {
  version: 1;
  root: PaneNode;
  focusedGroupId: string | null;
  sidebar: { visible: boolean; view: 'sessions' | 'profiles' | 'settings'; width: number };
}
type PaneNode =
  | {
      kind: 'split';
      id: string;
      direction: 'row' | 'column';
      sizes: number[];
      children: PaneNode[];
    }
  | { kind: 'group'; id: string; tabs: { sessionId: string }[]; activeIndex: number };
```

Tabs reference sessions by id only. On load, tabs whose session no longer exists are dropped. The frontend saves the layout debounced (about 500 ms) on change and on window close.

## 11. Testing

- Rust: unit tests next to each module; `MockRunner` substitutes git/tmux (exact argv asserted), `MockPtyBackend` substitutes PTYs, `core/tests.rs` drives `Core` against an in-memory backend. `core/remote_tests.rs` runs remote sessions against a fake ssh that gives the remote command to a real `sh` with a fake tmux. JSON shape tests pin the wire format of every contract type. `tests/host_integration.rs` runs a real host in-process on a random port with real PTYs. Tests never touch `~/.agentdeck` (they pass explicit temp roots).
- Manual: `AGENTDECK_HOME=<tmp> cargo run --example hostctl -- <path to agentdeck exe> ensure|create|list|attach|kill|shutdown`.
- Frontend: vitest for pure logic (stores, layout reducers, keybindings). `src/ipc/api.ts` is the seam to mock.
