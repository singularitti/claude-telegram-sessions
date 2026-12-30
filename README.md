<div align="center">

<img src="docs/assets/icon.svg" alt="" width="72">

# claude-telegram-sessions

**Claude in your Telegram, run from your own computer.**<br>
Every private chat, group and topic gets a conversation of its own that picks up where you left off.

[Website](https://singularitti.github.io/claude-telegram-sessions/?lang=en) · [中文介绍](https://singularitti.github.io/claude-telegram-sessions/?lang=zh) · [Set up](#set-up) · [Guide](docs/guide.md)

<img src="docs/assets/chat.gif" alt="Example chat: someone sends a CSV file and asks for a chart. The bot shows what Claude is thinking and doing, sends the chart and then answers." width="440">

</div>

## What it does

- **Keeps chats apart.** Each one has its own conversation, model, thinking effort and memory. They survive restarts, and `/resume` brings back earlier conversations.
- **Shows its work.** While you wait, you can watch what Claude is thinking and doing. This uses no extra tokens.
- **Takes files and sends them back.** Send pictures, PDFs, Word files or code, and get the results in the same chat.
- **Does real work, if you let it.** Give it a work folder, and Claude can create files, run commands and install tools there, inside a sandbox.
- **Remembers.** Tell Claude to remember something, and it still knows after `/new`.
- **Joins your groups.** Mention the bot or reply to it. It can answer with an emoji reaction too.
- **Gives you a console.** Read, stop, resume and delete conversations in the terminal or the browser, for one bot or several, and see how much processor time and memory they use.

The bot's menus and both consoles are in Chinese. Claude itself answers in the language you write.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/console-en-dark.webp">
  <img src="docs/assets/console-en-light.webp" alt="The web console with one running bot, its chats and their current and earlier conversations" width="640">
</picture>

## Set up

You need a Mac or a [Linux computer](docs/guide.md#linux), [Bun](https://bun.sh) and a signed-in [Claude Code](https://code.claude.com/docs/en/setup) (run `claude`, then `/login`).

1. Create a bot with [@BotFather](https://t.me/BotFather) and keep its token. Use a new bot if another program, such as the official Telegram plugin, is still using yours: a token works in only one program at a time.
2. Find your numeric Telegram user ID. A bot such as [@userinfobot](https://t.me/userinfobot) tells you.
3. Install and configure:

   ```bash
   git clone https://github.com/singularitti/claude-telegram-sessions.git
   cd claude-telegram-sessions
   bun install
   bun run setup
   ```

4. Start it, then open the console:

   ```bash
   bun start
   bun run console
   ```

Now send your bot a message. It runs in the background until you stop it, log out or shut down, and answers while the computer is awake. The guide explains how to [add a group](docs/guide.md#add-a-group), [keep a Mac awake](docs/guide.md#running-bots), [keep bots running after you log out of Linux](docs/guide.md#linux) and [update](docs/guide.md#updating).

## What it can reach

Nobody can talk to the bot until you add them, and folders are closed until you open them.

| | Private chat with you | Private chat with people you allow | Groups you add |
|---|---|---|---|
| Search the web, read what is sent to the chat | Yes | Yes | Yes |
| [Read folders on your computer](docs/guide.md#reading-local-files) | Only those you list | No | No |
| [Create files and run commands](docs/guide.md#work-folder) | In one work folder, if you set it | No | Only in groups where you turn it on |
| Use your MCP servers and connectors | No | No | No |

The sandbox guards well against mistakes, but Anthropic does not call it a security boundary. What Claude reads is sent to Anthropic. Read the linked sections before you open a folder.

## Commands

| In Telegram | |
|---|---|
| `/new`, `/resume`, `/delete` | Start, pick up or permanently delete a conversation |
| `/model`, `/effort`, `/fast` | Choose the model, how much it thinks, and [fast mode](docs/guide.md#fast-mode), which costs extra |
| `/usage` | Show how much of your Claude plan is used |
| `/memory` | Show or erase what Claude remembers about the chat |
| `/stop`, `/status`, `/help` | Stop an answer, see the current state, get help |

| On your computer | |
|---|---|
| `bun run console`, `bun run web` | Open the console in the terminal or the browser |
| `bun start`, `bun run stop`, `bun run restart` | Control all bots, or the one you name |
| `bun run setup <name>` | Add another bot |

The guide has [every command](docs/guide.md#commands-in-telegram), [where files are kept](docs/guide.md#files) and [the limits](docs/guide.md#limits).

## Your Claude account

Every answer counts towards the account that Claude Code is signed in to, also those for other people you let in. [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance) apply. They point developers of tools built on the Agent SDK to API billing, and do not say whether running such a tool for yourself on a subscription is covered.

This is an independent project, not made or endorsed by Anthropic or Telegram.

## Development

Built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) and [grammY](https://grammy.dev). The website is in `docs`.

```bash
bun test
bun run typecheck
```

[GPL-3.0](LICENSE)
