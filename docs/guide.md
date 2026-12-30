# Guide

Everything about running the bot. For what it is and how to install it, see the [README](../README.md).

- [Add a group](#add-a-group)
- [Running bots](#running-bots)
- [Updating](#updating)
- [Linux](#linux)
- [Watching Claude think](#watching-claude-think)
- [Work folder](#work-folder)
- [Reading local files](#reading-local-files)
- [Commands in Telegram](#commands-in-telegram)
- [Fast mode](#fast-mode)
- [Files](#files)
- [Limits](#limits)

## Add a group

Invite the bot, send `/id` there, add the chat ID to the config file and run `bun run restart`:

```toml
[[groups]]
id = -1001234567890
require_mention = true
allowed_users = []  # Empty means every member of the group
```

Groups go at the end of the file, below all other settings.

## Running bots

A bot runs in the background until you stop it, log out or shut down; closing the terminal does not matter. It never starts by itself at login, but the system restarts it if it crashes.

| Command | Effect |
|---|---|
| `bun run console` | See every bot and conversation, start and stop them |
| `bun run web` | The same in the browser, until you press Ctrl+C |
| `bun start [bot]`, `bun run stop [bot]`, `bun run restart [bot]` | The same without the console; without a name, all bots |
| `bun run status` | One line per bot |
| `bun run setup <name>` | Add another bot, with its own token, conversations and memory |
| `bun run foreground [bot]` | Run in the terminal, to look into a problem |
| `bun run purge [bot]` | Delete a bot's conversations, memory, settings and token |

There are two consoles, one in the terminal and one in the browser. They show the same things, including the messages of each conversation, and can be open at the same time; closing them leaves the bots running. Press `w` in the terminal console to open the web one too, or run `bun run web` for the web one alone.

Each running bot shows the processor time and memory that it uses together with everything it has started, and each answer in progress shows its own share, including the commands that Claude runs. 100% is one fully used processor core, so the number can be higher. Memory that several processes share is counted for each of them, so the real total is a little lower. A conversation that is not being answered uses nothing. In a narrow terminal, open the conversation to see its share.

At the top, both consoles show how much of your Claude account's limits is used, as `/usage` does, for all bots together, since they share the account. A bar turns yellow at 75% and red at 90%. A terminal with fewer than 24 lines shows only the numbers. They are looked up every 5 minutes while a console is open, or while the page is visible in the web one. Each lookup starts Claude Code for a few seconds but uses no tokens. With an API key there are no such limits, and nothing is shown.

Conversations are listed by chat. Each chat has at most one current conversation, which its next message continues; without one, the next message starts a new conversation. The terminal console shows what you can do with the selected row, and the web console has a button for each:

| Action | Key | Effect |
|---|---|---|
| 启动 bot, 停止 bot | `s`, `x` | Start or stop a bot. Stopping interrupts its answers but keeps all conversations |
| 查看消息 | Enter | Read what a conversation received and answered, and what Claude thought and did in between. In the web console, click the title instead |
| 停止回答 | `x` | Stop the current answer and drop waiting messages. The conversation stays |
| 结束对话 | `x` | Make the chat's next message start a new conversation. This one can be resumed later |
| 继续这段对话 | `r` | Make a past conversation the current one, as `/resume` does |
| 开启快速模式, 关闭快速模式 | `f` | Turn fast mode on or off for the whole chat, as `/fast` does. In the web console the button is next to the chat's name |
| 永久删除 | `d` | Delete a conversation with its work folder and received files. The chat's memories stay |

The web console listens only on this computer, and works only through the private link that it opens. Whoever has that link can read every conversation and control your bots, so do not share it. The link stops working when you close the console that opened it.

Set `keep_awake = true` in the config file to stop a Mac from sleeping while idle, for as long as that bot runs.

## Updating

In the folder of the repository, get the latest version and restart the bots:

```bash
git pull
bun install
bun run restart
```

Restarting interrupts answers in progress, but keeps conversations, memory and settings. Close an open console and open it again too. Until a bot is restarted, it runs the old version: it does not show how much processor time and memory it uses, for example.

## Linux

Bots run as `systemd` user services. A few things differ from a Mac:

- **Staying online.** A bot may end when you log out. Run `loginctl enable-linger` once to prevent that. After a reboot, start it again with `bun start`.
- **Work folder.** Commands need `bwrap` (the package `bubblewrap`) and `socat`. Without them, Claude does not start in chats that can use the work folder. Commands cannot read `/home`, `/tmp` and other places where people keep files, apart from the work folder and what you opened. If you have Homebrew in your home folder, they can use its programs too. The path of the work folder may have at most 60 bytes.
- **Files.** Three programs convert what is sent to the bot: `pandoc` for Word, RTF and ODT files, `pdftotext` (the package `poppler` or `poppler-utils`) for long PDFs, and `magick` (ImageMagick 7) for HEIC, TIFF and BMP pictures. Without them, the bot still works and passes the files on as they are. Old `.doc` files are not converted.
- **Web console.** `bun run web` prints the link instead of opening it. Over SSH, it also prints the command that makes the link work on your own computer.
- **Several computers.** A token works in only one place at a time. To move a bot, stop it on the old computer first. Conversations and memory do not move with it.

Programs must be in the `PATH` of the shell in which you run `bun start`. After installing one, run `bun run restart`.

## Watching Claude think

When an answer takes more than about three seconds, the bot sends a silent message that shows Claude's thoughts, searches and other steps as they happen. Once the answer is there, in a message of its own, the first one is folded. In a group, everyone sees it. For an answer that takes no thinking or tools, the message comes only after eight seconds, and is deleted once the answer is there.

- This uses no extra tokens. Claude thinks as much as it would anyway, and that is charged in full whether or not it is shown.
- What you see is a summary that Anthropic makes of each thought, free of charge. It is often in English, whatever the language of the chat.
- Opus 5.6 and Sonnet 5.6 hand over a thought only when it is complete. Until then, the message shows the time and about how many tokens Claude has thought. Most other models, such as Opus 5.5 and Haiku 5.5, hand it over while they think.
- Telegram lets a bot send or change only about 20 messages a minute in a group, so the message changes at most every 5 seconds there. In a private chat it is every 1.5 seconds.

To turn it off, set `show_thinking = false` in the config file, above any `[[groups]]`, and run `bun run restart`.

## Work folder

To let Claude create files and run commands, name one folder in the config file, above any `[[groups]]`, and run `bun run restart`:

```toml
work_folder = "/Users/Shared/ClaudeBot"  # On Linux, for example "~/ClaudeBot"
allowed_domains = ["example.org"]  # Optional, see below
```

- This works in private chats with an owner. To open it to a group as well, add `work = true` under that group's `[[groups]]`. Then everyone who may talk to the bot there can have it read, change and delete anything in the work folder, including the files and `conversation.md` of your private chats, and run commands.
- Each conversation works in its own folder, such as `2026-12-24-Tax-letter-1a2b3c4d`, and keeps a readable `conversation.md` there. Claude can read, and if asked change, everything else in the work folder.
- Installed tools and caches go into `.home` inside the work folder and are shared by all conversations. `uv`, `pip` in a virtual environment and `npm` work; `sudo`, `brew install`, `juliaup` and other tools that check certificates through macOS do not.
- Commands run in the sandbox of Claude Code. They cannot write outside the work folder, read `/Users` or `/home` elsewhere, use the keychain, control other apps, or reach sites other than package sites, GitHub and `allowed_domains`. If the sandbox is not available, Claude does not start.
- This guards well against mistakes, but Anthropic does not call the sandbox a security boundary. Look at files Claude made before you run them yourself, because then nothing confines them.
- Commands end when the reply is sent. `/delete` deletes the work folders of the conversations it deletes, with everything in them.

## Reading local files

Besides the work folder, Claude sees only what is sent to the chat. To let it read other folders on your computer, add them to the config file, above any `[[groups]]`, and run `bun run restart`:

```toml
read_folders = ["~/code", "~/Documents/papers"]
```

- They are open only in private chats with an owner, never in groups, and Claude cannot change anything in them.
- Everything inside is readable, including `.env` files, and what Claude reads is sent to Anthropic. A malicious file or web page could also try to trick Claude into passing contents on through a web address. Choose narrow folders without secrets, or set `web = false`.
- The home folder as a whole, and folders with keys or bot data, are refused.
- For Desktop, Documents and Downloads, macOS may ask for permission the first time.

## Commands in Telegram

| Command | Effect | In groups |
|---|---|---|
| `/new`, `/clear` | Start a new conversation; the old one and the memory are kept | Owners |
| `/resume` | Pick an earlier conversation of this chat | Owners |
| `/delete` | Permanently delete the current conversation, or all of this chat's conversations and memory | Owners |
| `/model [name]` | Show or change the model | Owners |
| `/effort [level]` | Show or change the thinking effort | Owners |
| `/fast`, `/fast on`, `/fast off` | Show, turn on or turn off fast mode, see below. Only owners, in private chats too | Owners |
| `/usage` | Show how much of the Claude account's 5-hour and weekly limits is used, when they reset, and what was spent in usage credits. Uses no tokens. Only owners, in private chats too; in a group, everyone sees the answer | Owners |
| `/memory`, `/memory clear` | Show or erase this chat's memory | Owners |
| `/stop` | Stop the current answer and drop waiting messages | Owners |
| `/status`, `/help` | Show the current state, or help | Everyone allowed |
| `/id` | Show your user ID and the chat ID | Everyone |

In a group, mention the bot or reply to one of its messages. Everyone in the group shares one conversation.

## Fast mode

In [fast mode](https://code.claude.com/docs/en/fast-mode) the same model answers up to 2.5 times faster at a higher price. It is off until an owner turns it on for a chat, with `/fast` or in a console.

- It is paid from the usage credits of your Claude account, not from your subscription, for everyone who talks to the bot in that chat. Credits must be turned on in the account.
- Only some models have it, such as Opus 5.5 and Fable 5.2, but not Opus 5.6. If the chat's model does not, `/fast` offers those that do, and the consoles offer the cheapest one. The model never changes without asking.
- Turning it on during a conversation also charges for what was said so far, so it is cheapest right after `/new`.
- Without credits, or at a rate limit, Claude answers at standard speed. The bot says so once, and `/status` and the consoles show it.
- The prices that the bot shows are from December 2026 and are kept in `src/fast.ts`.

## Files

Nothing private is stored in this repository. These are the files of the first bot, called `default`; others have theirs in a `bots` folder next to them.

| Path | Contents |
|---|---|
| `~/.config/claude-telegram-sessions/config.toml` | Bot token, who has access, defaults |
| `~/.local/share/claude-telegram-sessions/state.db` | Conversation titles, chat names, and the current conversation, model, effort and fast mode of each chat |
| `~/.local/share/claude-telegram-sessions/memory/<chat>.md` | What Claude remembers about each chat, one `- ` line per note |
| `~/.local/share/claude-telegram-sessions/files/<chat>/` | Pictures and files sent to the bot, until their conversation is deleted |
| `~/.claude/projects/…claude-telegram-sessions-workspace/` | The conversations themselves, kept by Claude Code; one folder per bot, and one per conversation with a work folder |
| `~/Library/Logs/claude-telegram-sessions.log`, on Linux in `~/.local/state/claude-telegram-sessions/` | Errors, without message text |

`/delete` removes the conversation itself, its work folder and every record of it here. To remove everything, including the token, run `bun run purge`; only `.home` in the work folder is left, because other bots may use it. Messages in Telegram are not affected.

## Limits

- No voice messages, videos or stickers.
- Reactions are limited to Telegram's fixed set of emoji, and to those the group's settings allow.
- Text, code, pictures, PDF, Word, RTF and ODT files work. Spreadsheets and archives do not. Scanned PDFs with more than about 10 pages may not work.
- Claude Code deletes a conversation that has not been used for 30 days, unless `cleanupPeriodDays` is raised in `~/.claude/settings.json`. If one is gone, the bot says so and starts a new conversation.
- Claude Code tells Claude the account's email address, and file paths contain your user name. Claude is told not to reveal them and the bot removes them from replies and from the thinking it shows, though not from files it sends, and someone determined could still get them out in a disguised form.
- `/resume` lists only conversations started through the bot. It shows the 8 most recent; the consoles can resume older ones too. To open one in a terminal, run `claude --resume <session-id>` in `~/.local/share/claude-telegram-sessions/workspace`; the ID is the name of its `.jsonl` file in the `~/.claude/projects/` folder above, because Claude Code's own list leaves out conversations started by programs. Do not write to it from both places at once.

