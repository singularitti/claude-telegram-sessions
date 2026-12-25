# claude-telegram-sessions

A Telegram bot that gives every chat its own lasting conversation with Claude. It runs on your Mac, uses the Claude account you are signed in to, and is built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) and [grammY](https://grammy.dev).

- Conversations survive restarts and do not depend on the folder the bot starts in.
- Each private chat, group and forum topic has its own conversation, model and effort.
- Each chat has a memory that outlasts `/new`. Tell Claude to remember something, or edit the file yourself.
- Claude can search and read the web. It cannot reach your files, run commands, or use your MCP servers and connectors.

## Set up

You need [Bun](https://bun.sh) and a signed-in Claude Code (run `claude`, then `/login`).

1. Create a bot with [@BotFather](https://t.me/BotFather). Use a new one if another program, such as the official Telegram plugin, is still using yours: a token works in only one program at a time.
2. Install and configure:

   ```bash
   bun install
   bun run setup
   ```

3. Start it, then open the console:

   ```bash
   bun start
   bun run console
   ```

To add a group later, invite the bot, send `/id` there, add the chat ID to the config file and run `bun run restart`.

## Running bots

A bot runs in the background until you stop it, log out or shut down; closing the terminal does not matter. It never starts by itself at login, but macOS restarts it if it crashes.

| Command | Effect |
|---|---|
| `bun run console` | See every bot and session, start and stop them |
| `bun start [bot]`, `bun run stop [bot]`, `bun run restart [bot]` | The same without the console; without a name, all bots |
| `bun run status` | One line per bot |
| `bun run setup <name>` | Add another bot, with its own token, conversations and memory |
| `bun run foreground [bot]` | Run in the terminal, to look into a problem |
| `bun run purge [bot]` | Delete a bot's conversations, memory, settings and token |

In the console, select a row with the arrow keys. `s` starts a stopped bot. `x` stops the selected bot, stops the answer a session is working on, or ends an idle session, so that the chat's next message starts a new one. Stopped answers keep their conversation, and ended sessions can be picked up again with `/resume`. `q` closes the console and leaves the bots running.

Set `keep_awake = true` in the config file to stop the Mac from sleeping while idle, for as long as that bot runs.

## Commands in Telegram

| Command | Effect | In groups |
|---|---|---|
| `/new`, `/clear` | Start a new conversation; the old one and the memory are kept | Owners |
| `/resume` | Pick an earlier conversation of this chat | Owners |
| `/delete` | Permanently delete the current conversation, or all of this chat's conversations and memory | Owners |
| `/model [name]` | Show or change the model | Owners |
| `/effort [level]` | Show or change the thinking effort | Owners |
| `/memory`, `/memory clear` | Show or erase this chat's memory | Owners |
| `/stop` | Stop the current answer and drop waiting messages | Owners |
| `/status`, `/help` | Show the current state, or help | Everyone allowed |
| `/id` | Show your user ID and the chat ID | Everyone |

In a group, mention the bot or reply to one of its messages. Everyone in the group shares one conversation.

## Files

Nothing private is stored in this repository. These are the files of the first bot, called `default`; others have theirs in a `bots` folder next to them.

| Path | Contents |
|---|---|
| `~/.config/claude-telegram-sessions/config.toml` | Bot token, who has access, defaults |
| `~/.local/share/claude-telegram-sessions/state.db` | Conversation titles, chat names, and the current conversation, model and effort of each chat |
| `~/.local/share/claude-telegram-sessions/memory/<chat>.md` | What Claude remembers about each chat, one `- ` line per note |
| `~/.claude/projects/…claude-telegram-sessions-workspace/` | The conversations themselves, kept by Claude Code; one folder per bot |
| `~/Library/Logs/claude-telegram-sessions.log` | Errors, without message text |

`/delete` removes the conversation itself and every record of it here. To remove everything, including the token, run `bun run purge`. Messages in Telegram are not affected.

## Limits

- Text only: no photos, files or voice messages.
- Claude Code deletes a conversation that has not been used for 30 days, unless `cleanupPeriodDays` is raised in `~/.claude/settings.json`. If one is gone, the bot says so and starts a new conversation.
- Claude Code tells Claude the account's email address. Claude is told not to reveal it and the bot removes it from replies, but someone determined could still get it out in a disguised form.
- `/resume` lists only conversations started through the bot. It shows the 8 most recent. To open one in a terminal, run `claude --resume <session-id>` in `~/.local/share/claude-telegram-sessions/workspace`; the ID is the name of its `.jsonl` file in the `~/.claude/projects/` folder above, because Claude Code's own list leaves out conversations started by programs. Do not write to it from both places at once.

## Development

```bash
bun test
bun run typecheck
```
