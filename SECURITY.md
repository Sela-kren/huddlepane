# Security policy

## Supported versions

HuddlePane is in early development. Only the latest release receives security fixes.

## Credential policy

HuddlePane runs coding agents that are logged in to your accounts. It is designed so that it never handles those credentials:

- HuddlePane **only sets environment variables** that tell an agent where its config directory is (for example `CLAUDE_CONFIG_DIR=~/.agentdeck/profiles/<name>/`). The agent itself performs login and stores its own credentials there.
- HuddlePane **never reads, copies, uploads or logs** credential files or any other file the agent writes inside a profile directory. Its own metadata lives in a separate file (`agentdeck-profile.toml`).
- A login you already had (for example in `~/.claude`) is used only if you say yes. HuddlePane checks which files exist to find it, but does not open, copy, move or change your login. The only things it reads there are your MCP servers and skills (see below).
- HuddlePane has no telemetry and makes no network requests of its own, except to the local native host described below and, if you add a remote machine, through your system's `ssh` program to that machine. It stores no SSH passwords or keys, does not change host key checking, and never sends your accounts or their environment variables to the machine.
- Status files written by the `agentdeck hook` handler contain only a status, the hook event name and a timestamp, never prompts, transcripts or tokens.
- Deleting a profile in HuddlePane does not touch credentials unless you explicitly choose to remove the profile directory.

Terminal output is shown in the app and, for the built-in host, kept in memory (last 256 KB per session) so it can be replayed on reattach. It is never written to disk by HuddlePane.

## MCP servers and skills

- HuddlePane reads the MCP servers in `~/.claude.json` and the skills in `~/.claude/skills`, and by default gives them to the sessions of your other accounts. Turn this off in Settings.
- The servers given to Claude are written to `~/.agentdeck/tools/`, and for a chat bot's turn to `~/.agentdeck/chats/prompts/`. These files contain the keys in your MCP setup, if any. They are never shown in the app or logged.
- A chat bot gets only the servers and skills ticked for it, and uses them without asking. A server can do whatever its program can, including running code.

## Chat bots

- By default a bot can only read the files of the chat's project folder. Changing files, running commands, searching the web, and each MCP server and skill are off until you turn them on for that bot.
- Commands: Claude Code runs commands that only look around in the project folder at once. Any other waits until you press Allow, in HuddlePane. "Always allow" covers exactly that command, for that bot and chat, until HuddlePane closes. A command you allow runs with your rights, so read it first: a bot that may also change files could have changed what `npm test` does.
- Web: searches are sent without asking. Claude bots ask before they open a page, once for each site if you choose "Always allow"; Claude Code itself allows some well-known documentation sites. Codex bots get saved copies of pages. What a bot reads on the web can try to mislead it, so do not combine the web with rights it does not need.
- Pictures in chats are kept in `~/.agentdeck/chats/images/`.

## Native host model

On Windows (and on macOS/Linux without tmux), sessions are owned by a background copy of HuddlePane, `agentdeck --host`:

- It listens on **loopback only** (`127.0.0.1`), on a random port.
- Every connection must first present a **random token** (UUID v4, 122 bits of randomness) generated when the host starts.
- Port, token and pid are stored in `~/.agentdeck/host.json`, readable only by your user (file mode `0600` on macOS/Linux; inside your user profile on Windows).
- Anyone who can read files in your home directory, or run code as your user, can therefore control your sessions. This is the same trust boundary as your shell and tmux socket. HuddlePane does not defend against malware already running as your user.

With the tmux backend, sessions are protected by tmux's own per-user socket permissions.

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

- Use GitHub's private vulnerability reporting: the **Security** tab of the repository, then **Report a vulnerability**.
- Include the affected version, your OS, reproduction steps and the impact you expect.

We aim to acknowledge reports within 7 days and to ship a fix or mitigation within 90 days. We are happy to credit reporters in the release notes unless you prefer to stay anonymous.
