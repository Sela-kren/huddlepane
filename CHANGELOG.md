# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Draw on a picture: open it, press Draw, mark it with a pen, arrows, boxes, circles or text, write what should change and send it back. The bot that made the picture is asked, unless you pick another one. A drawing that is not sent yet is kept until HuddlePane closes.
- The lines of the bots at work fold into one row with a sign and a name for each bot. HuddlePane remembers it.
- Each bot of a chat has its own moving sign while it works, and the lines say what it does in different words.
- A shorter task list: finished tasks fold into one line ("20 done · 3 waiting for your OK") that opens on a click, and long tasks show three lines until you click them.
- Above the message box each bot at work has its own line, like in Claude Code: what it does right now, how long it has been at it and how full its memory is. A click shows its message, and each can be stopped there.
- Bots show how full their memory is, such as 132k/400k. All of it goes along with every reply, so a full one uses more of your limit.
- A menu for each bot in the Team panel, behind the settings button: compact or clear its memory, change its model or effort, its role, permissions and tools, open it in Claude Code or Codex, or stop it. Compact, clear, model and effort also work while other bots are busy.
- Auto command: a tick box in Edit Bot that lets a Claude bot run its commands and open web pages without asking, so it can keep working while you are away.
- Clearing a whole chat also moves its pictures and the files its bots made to the trash.
- Bots share the open Blender step by step: when a bot has made no call there for 15 seconds, the next one may go on, and calls that only look (summaries, screenshots, docs, background Blender) go between the steps of others.
- Talk to a bot directly: each card in the Team panel has a terminal button. It opens Claude Code or Codex below the chat, with the bot's account, folder, role, model and effort, going on from a copy of what the bot remembers, so the chat is not changed. A second click shows the same terminal, and closing its tab stops it to free memory. A settings button next to it opens Edit Bot.
- Use the logins you already have: on first start HuddlePane offers the Claude Code, Codex and Gemini CLI logins found on the computer. They are used where they are, so login, history and settings are kept and nothing is copied. Also under Accounts, Use Existing Accounts.
- Agent chat: make bots from your Claude Code accounts and let them talk, one to one or in a group. In a group, `@Name` or `@all` picks who answers and bots can hand work to each other. Bots remember the conversation, can read the chat's project folder but not change files (unless you allow it) or run commands, and pause after 10 replies in a row. Stop and Continue at any time.
- Remote sessions: add a machine under Settings, then start an agent or shell on it over SSH. Sessions run in remote tmux, reconnect after sleep or a network change, and are still listed after a restart. Your accounts are not sent to the machine.
- A new look for chats: replies appear while they are written, with the files a bot reads and changes; headings, lists, tables and code with a copy button; buttons to pick who answers; and a layout that fits narrow panes.
- Every chat shows its project folder. Pick or change the folder at any time, or open a terminal there.
- Your MCP servers and skills work in every account: sessions start with the MCP servers and skills of your own Claude login. Can be turned off in Settings.
- Chat bots can use MCP servers and skills, such as Blender. You pick which ones for each bot.
- Codex accounts can be chat bots. They can read files, but not change them.
- Pictures that bots make, such as Blender renders, are shown in the chat.
- Bots in a group work at the same time, and a panel beside the chat shows what each one is doing. Each can be stopped on its own.
- Task list in groups: the bots split the work, hand it on when a step is done, and you approve the result or ask for changes.
- A task whose bot stopped without marking it done says so, with Mark Done and Ask Again buttons. Bots are reminded each turn how to close their task, and the first bot of a group can close the tasks of others.
- Send pictures to bots: paste, drop or attach them.
- Chat bots can search the web, and run commands that you allow one by one. Both are off by default.
- Bots that share a program, such as Blender, take turns in it.
- Bots with Blender run long work, such as builds and renders, in a Blender of their own in the background and wait for it there, so the Blender you have open no longer freezes. At most 3 run at once, and two never work on the same file.
- Pick a model and effort for each bot (for Claude: Fable, Opus, Sonnet or Haiku; for Codex: the models your Codex offers). They show next to the bot's name. Make a Copy of a bot to try the same bot with another model.
- A chat can delete its pictures and bot files after a number of days. Deleting a chat now also removes its bot files, and deleted chats leave the trash after 30 days.
- Commands in chats: type `/` for `/compact`, `/clear`, `/stop`, `/continue` and more.
- Unread counts on chats and on the Chats icon.
- Chat bots can be allowed to change files in the chat's project folder. Off by default, and they still cannot run commands.
- Desktop notifications when a session or a chat needs you, and, if you turn it on in Settings, when it finishes.
- Filter the Sessions view, and Search All Terminals (Ctrl/Cmd+Shift+F).
- New themes: Midnight, Ember, Paper and High Contrast.

### Fixed

- A large picture closed by itself when the bot that made it finished.
- A bot that had left a command running in the background failed with "Claude sent an empty reply" the next time it was asked.
- An error of a bot has a Try Again button, in the chat and in the Team panel. Before, there was no way to continue that bot while others were working.
- A bot without tools such as Blender was stopped after 10 quiet minutes, even in the middle of a long build. While a command runs it now has 30.
- When one bot of a group fails, the others keep working. Only the one that failed waits for Try Again, and you get a notification.
- Builds and other long commands of bots are no longer cut off at the end of a reply: bots wait for them, for up to 25 minutes.
- Terminals on Windows wrap their text again when a pane changes its size, instead of leaving lines cut off or broken.
- The last line and column of a terminal could be cut off.
- Emoji such as ✅ moved the rest of a terminal line out of place.
- Text that was hard to read in the dark and light themes.
- Codex and Gemini CLI installed with npm did not start on Windows.

### Changed

- Text in chats is larger and easier to read, and terminals have more room between the lines and a lighter font.
- Who answers is picked with one button in the message box, which opens a list, instead of a button for each bot. It stays small however many bots a chat has.
- In a narrow chat, or with more than four bots, the bots at the top show as badges, so that all of them fit.
- Bots that wait for the same thing share one line above the message box, below those at work.
- The cards in the Team panel are smaller, with the newest picture next to the steps instead of below them.
- Steps of bots are easier to read: a command shows without the folder it starts in, a long path shows its end, and the whole text is in the tooltip.
- The app is now called HuddlePane (it was AgentDeck). The `agentdeck` program, the `~/.agentdeck` data folder and the bundle identifier keep their names, so accounts stay logged in.

## [0.1.0] - 2026-12-11

First release. Milestone 1: the local workspace.

### Added

- VS Code style workspace: activity bar, Sessions, Accounts and Settings views, tabs, split right and down, drag tabs between groups and to edges, maximize, command palette, status bar, dark and light themes.
- Drag a session from the Sessions view onto a tab strip, into a pane or onto a pane edge; a stopped session starts when dropped.
- Terminals on xterm.js with WebGL rendering, find, copy and paste (Ctrl+C copies a selection and interrupts otherwise), clickable links and correct resizing.
- Accounts (profiles) for Claude Code, Codex, Gemini CLI, Aider or a custom command, each with its own folder. Claude Code sessions get `CLAUDE_CONFIG_DIR` set to the account folder.
- Sessions that keep running when the window closes: a built-in background host on every OS (`agentdeck --host`, loopback only, token protected, 256 KB replay per session) and tmux on macOS and Linux. Reopening HuddlePane restores the layout and reattaches.
- Live session status (working, waiting for input, idle, stopped) from Claude Code hooks (`agentdeck hook <event>`), written into each account's `settings.json`. Other sessions get a status from their output; the built-in host ignores the repaint right after a session starts, a window attaches or a terminal is resized.
- Optional git worktree per session (`../<repo>-<name>` on branch `agentdeck/<name>`).
- New Shell opens in the active session's folder, or your home folder, without a dialog.
- Friendly errors for a missing agent, a clashing session name, a missing or relative folder and a folder outside a git repository.
- Keyboard shortcuts for every main action, including Ctrl/Cmd+Shift+A for Add Account.
- A second launch focuses the running window and never starts a second host.
- Windows installer (NSIS): per-user, no admin rights, Start Menu shortcut, uninstaller, WebView2 bootstrapper. Setup stops the session host before an upgrade or uninstall (this ends running sessions; it honours `AGENTDECK_HOME` when that is set) and never touches `~/.agentdeck`. Bundle identifier `dev.agentdeck.desktop`.
- `agentdeck --host-running` and `agentdeck --stop-host` for installers and scripts.
- Original app icon.
- Open source files: dual MIT / Apache-2.0 license, contributing guide, code of conduct, security policy.
- CI for Windows, macOS and Linux, and a release workflow producing NSIS, DMG, AppImage and deb bundles.

### Known issues

- Builds are not code signed.
- Reattaching at a different terminal size can lose scrollback that ConPTY had already scrolled off (Windows); the visible screen is redrawn correctly.
- On the tmux backend (macOS and Linux) a resize repaint can still mark a session without hooks as "working" for a moment.
- macOS and Linux builds have not been tested on real machines yet.
