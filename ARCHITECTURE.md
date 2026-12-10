# AgentDeck architecture

This document is the contract between the Rust backend (`src-tauri/`) and the React frontend (`src/`). The Rust types in `src-tauri/src/core/` and the TypeScript types in `src/ipc/types.ts` encode it; when they disagree with this file, this file wins and the code is a bug.

## 1. Overview

AgentDeck is a Tauri v2 desktop app. Its workspace is a VS Code-style grid of tabbed and split terminals. Each terminal shows a **session**: a long-lived process (a coding agent such as Claude Code, or a plain shell) that is owned by a **persistence backend**, not by the window. Closing the window detaches from sessions; it never stops them.

```
+------------------------- AgentDeck GUI process ---------------------------+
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

| Invocation               | Role                                          | Window |
| ------------------------ | --------------------------------------------- | ------ |
| `agentdeck`              | GUI                                           | yes    |
| `agentdeck --host`       | Native session host daemon (started detached) | no     |
| `agentdeck hook <event>` | Claude Code hook handler, reads JSON on stdin | no     |

Release builds use the Windows GUI subsystem, so `--host` and `hook` have no console. Piped stdin still works for `hook` because the parent passes the pipe handles.

## 2. Module map

```
src-tauri/src/
  main.rs            argv dispatch: --host | hook | GUI
  lib.rs             Tauri builder, plugin init, command registration, TauriEvents (EventSink)
  commands/          thin #[tauri::command] wrappers, no logic
    profile.rs       profiles_list, profile_add, profile_rename, profile_delete
    session.rs       sessions_list, session_create, session_stop, session_restart, session_rename, session_remove
    pty.rs           pty_attach, pty_write, pty_resize, pty_detach
    layout.rs        layout_load, layout_save, settings_get, settings_set
    system.rs        env_check, git_info, open_folder, pick_folder
  core/              NO `tauri` imports anywhere in this tree
    mod.rs           Core service (one instance, managed state), EnvInfo, EventSink, DataSink
    error.rs         AppError { code, message }, ErrorCode, AppResult
    config.rs        AppPaths (~/.agentdeck layout), Settings, Theme, BackendPreference
    profile.rs       AgentKind, Profile, validate_name, ProfileStore
    session.rs       Session, SessionStatus, BackendKind, events, SessionRegistry
    pty.rs           PtySize, trait PtyBackend, trait PtyHandle, PortablePtyBackend
    tmux.rs          trait Tmux, CliTmux, NewSessionSpec
    backend.rs       trait SessionBackend, trait SessionStream, select_backend, TmuxBackend, NativeHostBackend
    host.rs          native host: HostInfo, framing, ClientMsg/HostMsg, run_host
    worktree.rs      GitInfo, WorktreeInfo, git_info, create_worktree
    status.rs        StatusFile, StatusWatcher (notify)
    hook.rs          HookEvent, run_hook, SESSION_ENV
    runner.rs        trait CommandRunner, SystemRunner, MockRunner (for tests)

src/
  main.tsx, App.tsx, index.css
  ipc/types.ts       contract types (mirror of core)
  ipc/api.ts         the ONLY module that calls invoke/listen/Channel
  components/        chrome: ActivityBar, Sidebar, StatusBar, dialogs
  panes/             workspace: split tree, tab groups
  terminal/          xterm.js wrapper, themes, addons
  palette/           command palette and keybindings
  stores/            zustand stores
```

Rules:

- `core/` never imports `tauri`. Tauri specifics (AppHandle, Channel, State) stay in `commands/` and `lib.rs`. Outbound events go through the `EventSink` trait; PTY output goes through `DataSink` (a boxed `Fn(Vec<u8>) -> bool`).
- Short-lived external commands (git, tmux management, `--version`) go through `CommandRunner` so tests can mock them. Interactive processes go through `PtyBackend`.
- Every command is `async` (so it never blocks the main thread) and returns `Result<T, AppError>`.

## 3. Data on disk

```
~/.agentdeck/                     (override with AGENTDECK_HOME)
  config.toml                     Settings
  layout.json                     opaque layout blob from the frontend
  sessions.json                   session metadata
  host.json                       { port, token, pid } of the native host
  profiles/<name>/                agent config dir (CLAUDE_CONFIG_DIR / CODEX_HOME)
  profiles/<name>/agentdeck-profile.toml   AgentDeck's own profile metadata
  status/<session-id>.json        written by `agentdeck hook`
  logs/
```

AgentDeck never reads, copies or logs files that the agent writes inside a profile dir. It only creates the dir and sets an env var.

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

Launch env per kind: `claude` sets `CLAUDE_CONFIG_DIR=<configDir>`; `codex` sets `CODEX_HOME=<configDir>`; others set nothing. Every session also gets `AGENTDECK_SESSION=<session id>`.

### Profile

```ts
interface Profile {
  name: string; // [a-zA-Z0-9_-]{1,32}, unique, also the dir name
  agent: AgentKind;
  color: string; // CSS color
  configDir: string; // absolute path of ~/.agentdeck/profiles/<name>/
}
```

### SessionStatus, BackendKind

```ts
type SessionStatus = 'working' | 'idle' | 'waiting' | 'stopped';
type BackendKind = 'tmux' | 'native';
```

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
  backend: 'tmux' | 'native';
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
}
```

### Settings

```ts
interface Settings {
  theme: 'dark' | 'light';
  backend: 'auto' | 'tmux' | 'native'; // default 'auto'
  fontSize: number;
  fontFamily: string;
  scrollback: number; // xterm.js scrollback lines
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

| Code                 | Meaning                                                |
| -------------------- | ------------------------------------------------------ |
| `tmux_not_installed` | tmux backend requested but tmux is not on PATH         |
| `agent_not_on_path`  | the profile's agent binary was not found               |
| `session_name_clash` | a session with that name already exists                |
| `not_a_git_repo`     | worktree requested but cwd is not inside a git repo    |
| `profile_exists`     | profile name already taken                             |
| `profile_not_found`  | no profile with that name                              |
| `session_not_found`  | no session with that id, or the attachment is gone     |
| `invalid_name`       | name fails validation                                  |
| `host_unavailable`   | the native host could not be started or reached        |
| `io`                 | filesystem or process failure                          |
| `internal`           | anything else                                          |
| `not_implemented`    | scaffold placeholder, removed once everything is built |

The frontend must treat unknown codes as `internal`.

## 5. Commands

Command names are snake_case; arguments are passed as a camelCase object (Tauri maps `newName` to the Rust parameter `new_name`). Optional arguments may be `null` or omitted. Unit results resolve to `null` (typed as `void` in `api.ts`).

| Command           | Arguments                                                 | Result              |
| ----------------- | --------------------------------------------------------- | ------------------- |
| `profiles_list`   | none                                                      | `Profile[]`         |
| `profile_add`     | `{ name, agent: AgentKind, color }`                       | `Profile`           |
| `profile_rename`  | `{ name, newName }`                                       | `Profile`           |
| `profile_delete`  | `{ name }`                                                | `void`              |
| `sessions_list`   | none                                                      | `Session[]`         |
| `session_create`  | `{ name?, profile?, cwd, command?, worktree: boolean }`   | `Session`           |
| `session_stop`    | `{ id }`                                                  | `void`              |
| `session_restart` | `{ id }`                                                  | `Session`           |
| `session_rename`  | `{ id, name }`                                            | `Session`           |
| `session_remove`  | `{ id }`                                                  | `void`              |
| `pty_attach`      | `{ sessionId, cols, rows, onData: Channel<ArrayBuffer> }` | `string` (attachId) |
| `pty_write`       | `{ attachId, data: string }`                              | `void`              |
| `pty_resize`      | `{ attachId, cols, rows }`                                | `void`              |
| `pty_detach`      | `{ attachId }`                                            | `void`              |
| `layout_load`     | none                                                      | `unknown \| null`   |
| `layout_save`     | `{ layout: unknown }`                                     | `void`              |
| `settings_get`    | none                                                      | `Settings`          |
| `settings_set`    | `{ settings: Settings }`                                  | `void`              |
| `env_check`       | none                                                      | `EnvInfo`           |
| `git_info`        | `{ path }`                                                | `GitInfo`           |
| `open_folder`     | `{ path }`                                                | `void`              |
| `pick_folder`     | none                                                      | `string \| null`    |

Semantics:

- `sessions_list` returns known sessions **and** discovers sessions still running in the backend (tmux sessions named `agentdeck-*`, or sessions the native host reports) that are missing from `sessions.json`, re-adopting them. Sessions whose process is gone get `status: "stopped"`.
- `session_create`: `profile` omitted = plain shell in the default shell. `command` overrides the program. `worktree: true` creates a git worktree from `cwd` and runs the session in it (`not_a_git_repo` otherwise). `name` omitted = generated. Before spawning, the agent binary is resolved on PATH (`agent_not_on_path`).
- `session_stop` kills the process but keeps the session entry (status `stopped`); `session_restart` respawns it with the same id, cwd and profile; `session_remove` stops it if needed and deletes the entry (worktrees are kept on disk).
- `session_rename` changes the display name only; `backendName` is stable.
- `pty_*`: see section 7. `pty_write.data` is the string from xterm's `onData`, encoded as UTF-8 by the backend.
- `pick_folder` uses `tauri-plugin-dialog`; `open_folder` uses `tauri-plugin-opener`. Both are called from Rust, so the webview capability only needs `core:default`.

## 6. Events

Emitted globally by the backend (`AppHandle::emit`):

| Event              | Payload                                 | When                                          |
| ------------------ | --------------------------------------- | --------------------------------------------- |
| `session-status`   | `{ id: string, status: SessionStatus }` | a status file changed or a process exited     |
| `sessions-changed` | none                                    | any session was added, removed or renamed     |
| `pty-exit`         | `{ attachId: string }`                  | an attachment's stream ended (exit or detach) |

On `sessions-changed` the frontend calls `sessions_list` again.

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
   |                       |<-- event pty-exit {attachId} (EOF or detach) ---------|                       |
```

Binary output: the command takes `on_data: tauri::ipc::Channel<InvokeResponseBody>` and sends `InvokeResponseBody::Raw(Vec<u8>)`. Tauri delivers raw bodies to JS as an `ArrayBuffer` (small payloads inline, large ones via its internal fetch path). A `Channel<Vec<u8>>` must NOT be used: `Vec<u8>` is `Serialize`, so it would arrive as a JSON array of numbers. This was verified against `tauri-2.13.0/src/ipc/channel.rs`.

The reader thread reads up to 64 KiB per chunk and stops when the channel send fails (webview gone). Each attachment has its own `attachId`; several panes may attach to the same session. Detaching (tab closed, window closed) never stops the session.

## 8. Persistence backends

Selection (`core::backend::select_backend`): `native` always; `tmux` requires tmux on PATH and a non-Windows OS (`tmux_not_installed` otherwise); `auto` picks tmux when available on macOS/Linux, native otherwise.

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

- Each session is a tmux session named `agentdeck-<...>`.
- Attaching spawns, in a local PTY (`PtyBackend`), `tmux new-session -A -s <name> -c <cwd> -e KEY=VAL ... -- <program> <args>`. `-A` creates the session the first time and attaches afterwards, so create and attach share one code path. `-e` requires tmux 3.0 or newer.
- `list`, `has_session`, `kill`, `rename` run through `CommandRunner` (`tmux list-sessions -F ...`, `has-session -t =name`, `kill-session`, `rename-session`).
- Detach = kill the local tmux client process; the tmux server keeps the session.

### 8.2 Native host backend

The app's own executable, started detached as `agentdeck --host`:

- Owns one PTY per session via `portable-pty` (ConPTY on Windows).
- Keeps a 256 KiB scrollback ring buffer per session and replays it to each new attachment.
- Binds `127.0.0.1:0` only, generates a random token (UUID v4), writes `~/.agentdeck/host.json` = `{ port, token, pid }` (0600 on Unix).
- The GUI reads `host.json`, checks the pid, connects, sends `hello`. If anything fails it spawns `agentdeck --host` detached (Windows: `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW`; Unix: `setsid`) and retries for a few seconds, then fails with `host_unavailable`.
- Exits when asked via `shutdown` once it has no live sessions.

Wire protocol (version 1): every frame is `u32 BE length | u8 kind | payload`, length includes the kind byte, max 1 MiB. Kind `1` = control JSON, kind `2` = raw terminal bytes.

Control messages are internally tagged on `op`, camelCase:

```
client -> host                                   host -> client
{op:"hello", token, protocol}                    {op:"helloOk", pid, protocol, version}
{op:"create", reqId, spec:{name, program, args,  {op:"ok", reqId}
   env:[[k,v]...], cwd, cols, rows}}
{op:"list", reqId}                               {op:"sessions", reqId, sessions:[{name, alive, pid, created, exitCode}]}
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

A connection that sends `attach` becomes an attach connection for its lifetime; others are control connections. A wrong token gets `error` and the socket is closed.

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

The hook handler exits 0 even on errors (never interrupting the agent) and does nothing when `AGENTDECK_SESSION` is unset. It never writes prompt or transcript content. Hooks are registered in the profile's Claude `settings.json` by AgentDeck as `"<exe path>" hook <event>`; no shell scripts are involved, so the same mechanism works on Windows.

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

- Rust: unit tests next to each module; `MockRunner` substitutes git/tmux. JSON shape tests pin the wire format of every contract type.
- Frontend: vitest for pure logic (stores, layout reducers, keybindings). `src/ipc/api.ts` is the seam to mock.
