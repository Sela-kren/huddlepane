# HuddlePane

**All your AI coding agents in one place, working together.**

HuddlePane is a desktop app for Windows, macOS and Linux that runs several Claude Code accounts and other AI coding agents side by side, in tabbed and split-pane terminals.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshot-light.png">
  <img alt="HuddlePane: two Claude Code accounts and two shells in split panes" src="docs/screenshot-dark.png">
</picture>

> **Status:** early development. Expect breaking changes. HuddlePane was called AgentDeck before, so the program file, its commands and the data folder are still named `agentdeck`.

## What it is

HuddlePane is a desktop app that looks and feels like VS Code, except the workspace is made of terminals. Each terminal tab runs a **session**: Claude Code, Codex, Gemini CLI, Aider, a custom command, or a plain shell. Tabs can be split right or down, dragged between groups and maximized.

The main use case is running several **Claude Code accounts** at the same time. Each account is a **profile** with its own config directory, `~/.agentdeck/profiles/<name>/`. When HuddlePane starts Claude for a profile it sets `CLAUDE_CONFIG_DIR` to that directory, so every account keeps its own login, settings and history.

Highlights:

- Tabs and split panes, command palette, keyboard-first.
- One profile per account, color coded, for Claude Code, Codex, Gemini CLI, Aider or any custom command.
- Sessions keep running when you close the window. Reopen HuddlePane and reattach where you left off.
- Live status per session (working, waiting for you, idle, stopped) from Claude Code hooks.
- Optional git worktree per session, so parallel agents do not step on each other.
- **Agent chat:** let your agents talk to each other, one to one or in a group, like a messenger.
- Works on Windows, macOS and Linux as a normal installed app. Nothing else to install.

## Install

### Prebuilt installers

The first release is not published yet. Until then, [build from source](#build-from-source). Installers will be on the [Releases page](https://github.com/Sela-kren/huddlepane/releases):

| OS      | File                                                                      |
| ------- | ------------------------------------------------------------------------- |
| Windows | `HuddlePane_<version>_x64-setup.exe` (per-user, no admin rights needed)   |
| macOS   | `HuddlePane_<version>_aarch64.dmg` (Apple silicon) or `_x64.dmg` (Intel)  |
| Linux   | `HuddlePane_<version>_amd64.AppImage` or `HuddlePane_<version>_amd64.deb` |

The Windows installer bundles the WebView2 bootstrapper, so it works on a clean machine. Early builds are not code signed yet; your OS may show a warning on first launch.

#### Windows

1. Run `HuddlePane_0.1.0_x64-setup.exe` (the version number changes with each release).
2. The installer is not signed yet, so Microsoft Defender SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**.
3. It installs for your user only, into `%LOCALAPPDATA%\HuddlePane`, without asking for admin rights, and adds HuddlePane to the Start Menu.

Upgrading: Setup has to stop HuddlePane's background session host, because the host keeps the program file in use. **Installing an update (or uninstalling) ends all running sessions**: the shells and agents in them are closed. Setup asks first. Your accounts, layout and settings stay. If you set `AGENTDECK_HOME`, set it for Setup too (a user environment variable does this), so Setup finds the host of that folder.

Uninstall from Settings > Apps > Installed apps. Your data in `%USERPROFILE%\.agentdeck` (accounts, their agent logins, settings, layout) is left in place; delete that folder yourself if you want it gone. The uninstaller's "Delete the application data" option only removes the window's web cache (`%LOCALAPPDATA%\dev.agentdeck.desktop`).

You still need the agents themselves (for example `npm install -g @anthropic-ai/claude-code`). HuddlePane shows which agents it found on your PATH.

### Build from source

Prerequisites on every OS:

- [Node.js](https://nodejs.org/) 20.19+ or 22.12+ with npm
- [Rust](https://rustup.rs/) stable (via rustup)

Per OS:

- **Windows:** Microsoft C++ Build Tools ("Desktop development with C++") and WebView2 (preinstalled on Windows 10/11).
- **macOS:** Xcode Command Line Tools (`xcode-select --install`).
- **Linux (Debian/Ubuntu):**

  ```sh
  sudo apt update
  sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
    libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
  ```

  Other distributions: see the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

Then:

```sh
git clone https://github.com/Sela-kren/huddlepane.git
cd huddlepane
npm install
npm run tauri dev      # run in development
npm run tauri build    # build installers into src-tauri/target/release/bundle
```

## First-time login per account

Already logged in to Claude Code, Codex or Gemini CLI on this computer? On first start HuddlePane asks whether to use that login. It is used where it is and nothing is copied. Later: **Accounts**, then **Use Existing Accounts**. To add another account:

1. Open the Accounts view and add an account (Ctrl/Cmd+Shift+A), for example `work` with agent **Claude Code**.
2. Click **Open a Terminal to Log In**, or start a new session with that account (Ctrl/Cmd+Shift+N).
3. Follow Claude Code's first-run screens, or run `/login` in the Claude Code prompt, and sign in with that account.

Do this once per account. The login is stored by Claude Code inside that profile's directory. HuddlePane itself never reads, copies or logs credential files; it only points the agent at the directory through an environment variable.

## Agent chat

Let your Claude Code and Codex accounts talk to each other and to you.

1. Open **Chats** in the left bar and create a bot: a name, a role (for example Coder or Reviewer) and the account it uses. Several bots can share an account.
2. Start a **direct chat** (two bots take turns by themselves) or a **group**. In a group, write `@Name` or `@all` to pick who answers; with no mention the main bot answers. Bots can `@mention` each other to pass work on.
3. Pick a project folder if the bots should read your files.

Ask the first bot to plan the work, and it makes a task list: each bot starts when the step before is done, and you approve the result or ask for changes. Paste or drop pictures to show the bots what you mean. Edit a bot to let it search the web or run commands; you allow or deny each command and web page.

In a group the bots you mention work at the same time (up to four). The panel beside the chat shows what each one is doing, and pictures they make appear in the chat. Type `/` for commands: `/compact` lets the bots replace a long memory with a short summary, which saves usage, and `/clear` starts the chat over.

Bots can read and search that folder, but they cannot run commands. They cannot change files either, unless you turn on **Can change files** for a bot; it then edits files in that folder without asking. A chat pauses after 10 bot replies in a row, and you can stop it at any time. Every reply counts toward the usage limits of the bot's account. Chats run while HuddlePane is open; their history is kept in `~/.agentdeck/chats/`. Codex bots cannot change files, and they can read files outside the project folder. Claude Code and Codex accounts can be bots for now.

Each bot can have its own **Model** and **Effort**; more effort thinks longer and uses more of the account's limit. Use **Make a Copy** to try the same bot with another model. In a chat's settings, **Delete pictures and bot files after** a number of days keeps a short-lived chat light; messages stay, and your project folder is never touched.

Tick **MCP servers and skills** in a bot to let it use them, for example Blender. It then uses them without asking you, and an MCP server can often run code or change files on your computer, so tick only ones you trust.

## MCP servers and skills

Add them once to your own Claude login (`claude mcp add ...`, or a folder in `~/.claude/skills`). New and restarted sessions of every Claude account in HuddlePane get them too; Codex accounts get the MCP servers that need no key. See the list, or turn this off, under **Settings > MCP Servers and Skills**.

## How persistence works

Sessions run independently of the window. HuddlePane picks one of two backends (Settings, `backend = "auto" | "tmux" | "native"`, default `auto`):

- **tmux** (macOS and Linux, when `tmux` is on your PATH). Every session is a tmux session named `agentdeck-<...>`. You can even attach to it from a regular terminal with `tmux attach -t agentdeck-<...>`.
- **Built-in host** (always on Windows; on macOS/Linux when tmux is missing). HuddlePane starts a small background copy of itself (`agentdeck --host`) that owns the terminals and keeps the last 256 KB of output of each session, replayed when you reattach. It listens only on `127.0.0.1` and requires a random token stored in `~/.agentdeck/host.json`.

Either way, closing HuddlePane only detaches. Stop a session explicitly from its tab or the Sessions view.

## Remote setup

Run sessions on another machine and attach to them from HuddlePane. This is new and has not been tested on many setups yet.

- If the machine is not on your network, put both on a private network with [Tailscale](https://tailscale.com/).
- Make sure you can sign in with an SSH key or Tailscale SSH (`ssh user@remote-host`).
- Install `tmux` and your agents on the remote machine (macOS or Linux).
- In Settings, under Remote Machines, add it (`user@host`) and press Test. Then pick it under "Run on" in New Session. Sessions run in remote tmux and reconnect by themselves. Agents use the login already on that machine.

## Keyboard shortcuts

| Action               | Windows / Linux  | macOS          |
| -------------------- | ---------------- | -------------- |
| New session          | Ctrl+Shift+N     | Cmd+Shift+N    |
| New shell            | Ctrl+Shift+T     | Cmd+Shift+T    |
| Add account          | Ctrl+Shift+A     | Cmd+Shift+A    |
| Split right          | Ctrl+\           | Cmd+\          |
| Split down           | Ctrl+Shift+\     | Cmd+Shift+\    |
| Close tab            | Ctrl+W           | Cmd+W          |
| Next tab             | Ctrl+Tab         | Ctrl+Tab       |
| Previous tab         | Ctrl+Shift+Tab   | Ctrl+Shift+Tab |
| Focus pane           | Alt+Arrow        | Alt+Arrow      |
| Maximize pane        | Ctrl+Shift+M     | Cmd+Shift+M    |
| Command palette      | Ctrl+Shift+P     | Cmd+Shift+P    |
| Search all terminals | Ctrl+Shift+F     | Cmd+Shift+F    |
| Toggle sidebar       | Ctrl+B           | Cmd+B          |
| Focus tab 1 to 9     | Ctrl+1 to Ctrl+9 | Cmd+1 to Cmd+9 |

In a terminal: Ctrl+C copies when text is selected and interrupts the running program otherwise; Ctrl+V pastes (Ctrl+Shift+C and Ctrl+Shift+V work too); Ctrl+F finds in the terminal. On macOS use Cmd+C, Cmd+V and Cmd+F.

## Roadmap

- **M1: Local workspace.** Profiles, tabs and splits, persistent sessions (tmux and built-in host), status from hooks, git worktrees, command palette, installers for Windows, macOS and Linux.
- **Agent chat.** Agents message each other, one to one or in a group. Next: Gemini bots.
- **M2: Remote.** Sessions on remote machines over SSH (Tailscale friendly), remote tmux, reconnect after sleep.
- **M3: Polish and integrations.** Session history, more agent integrations, auto-update, signed builds.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): IPC contract, modules, backends, data flow.
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup and workflow.
- [SECURITY.md](SECURITY.md): credential policy and how to report vulnerabilities.
- [CHANGELOG.md](CHANGELOG.md)

## Disclaimer

HuddlePane is an independent open source project. It is **not affiliated with or endorsed by Anthropic**, OpenAI, Google or any other provider. "Claude" and "Claude Code" are trademarks of Anthropic.

HuddlePane only launches the official command line tools you install yourself. You are responsible for following each provider's terms of service, including any rules about how many accounts you may use and how they may be shared.

## Credits

Icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The HuddlePane app icon is original artwork.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT license ([LICENSE-MIT](LICENSE-MIT))

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in the work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any additional terms or conditions.
