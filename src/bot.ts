import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { Bot, GrammyError, InlineKeyboard, InputFile, type BotConfig, type Context } from "grammy";
import type { Message } from "grammy/types";
import { TurnError } from "./claude.ts";
import { EFFORTS, isEffort, type Config, type Effort } from "./config.ts";
import { fastModels, fastNote, fastPrice, modelName, supportsFast, type Speed } from "./fast.ts";
import { split, toHtml } from "./format.ts";
import type { ChatFiles } from "./files.ts";
import type { MemoryFiles } from "./memory.ts";
import { patiently, Progress, type Gate, type Pace } from "./progress.ts";
import type { Outcome, Prepared, Runner } from "./runner.ts";
import type { RemoveSession } from "./remove.ts";
import type { Store } from "./store.ts";
import { describeUsage, type Usage } from "./usage.ts";
import type { WorkFolders } from "./work.ts";

export const COMMANDS = [
  { command: "new", description: "开始新对话" },
  { command: "clear", description: "清空上下文（同 /new）" },
  { command: "resume", description: "恢复以前的对话" },
  { command: "delete", description: "永久删除对话" },
  { command: "model", description: "查看或切换模型" },
  { command: "effort", description: "查看或切换思考深度" },
  { command: "fast", description: "查看或开关快速模式" },
  { command: "memory", description: "查看记忆；/memory clear 清空" },
  { command: "status", description: "查看当前状态" },
  { command: "usage", description: "查看 Claude 账号用量" },
  { command: "stop", description: "停止当前回答" },
  { command: "id", description: "显示用户和聊天 ID" },
  { command: "help", description: "使用说明" },
];

const ERRORS: Record<string, string> = {
  authentication_failed: "Claude 登录已失效，请在电脑上重新登录。",
  oauth_org_not_allowed: "当前 Claude 账号所在的组织不允许这样使用。",
  billing_error: "Claude 账号的用量或付款有问题。",
  rate_limit: "已达到 Claude 用量上限，请稍后再试。",
  overloaded: "Claude 目前负载过高，请稍后再试。",
  download_failed: "文件没能下载，请重新发送。",
  model_not_found: "这个模型不可用，请用 /model 换一个。",
};

/** Said once with an answer when fast mode stops having an effect. */
const SLOWED: Record<Exclude<Speed, "fast">, string> = {
  limited: "快速模式遇到限流，这次用了标准速度，之后会自动恢复。",
  "no-credits": "usage credits 不足，快速模式没有生效，这次用了标准速度。",
  standard: "快速模式没有生效，这次用了标准速度。",
};

/** Telegram lets bots download files of at most 20 MB. */
const MAX_FILE = 20 * 1024 * 1024;

/** The pictures of an album arrive as separate messages, shortly after each other. */
const ALBUM_WAIT = 800;

interface Attachment {
  id: string;
  name: string;
  size: number;
}

function attachmentOf(message: Message): Attachment | null {
  // Telegram adds a document to animations as well, but they are videos.
  if (message.animation) return null;
  const file = message.photo?.at(-1) ?? message.document;
  if (!file) return null;
  const name = message.document ? (message.document.file_name ?? "file") : "photo.jpg";
  return { id: file.file_id, name, size: file.file_size ?? 0 };
}

type Access = "none" | "member" | "manager";

type ApiSignal = Parameters<Context["replyWithDocument"]>[2];

export interface BotDependencies {
  config: Config;
  store: Store;
  memory: MemoryFiles;
  files: ChatFiles;
  work: WorkFolders | null;
  /** Fetches a file from Telegram by its ID. */
  download(fileId: string): Promise<Uint8Array>;
  runner: Runner;
  removeSession: RemoveSession;
  listModels(): Promise<ModelInfo[]>;
  getUsage(): Promise<Usage>;
  /** Makes tests quicker. */
  pace?: Partial<Pace>;
  botConfig?: BotConfig<Context>;
}

/** Each chat, and each topic of a forum group, has its own conversation. */
export function chatKey(message: Pick<Message, "chat" | "message_thread_id" | "is_topic_message">): string {
  const { chat } = message;
  return message.is_topic_message ? `${chat.id}:${message.message_thread_id}` : String(chat.id);
}

/** Managers may change the conversation and its settings. In a group that is only the owners. */
export function accessOf(config: Config, chat: { id: number; type: string }, userId: number | undefined): Access {
  if (userId === undefined) return "none";
  const owner = config.owners.includes(userId);
  if (chat.type === "private") return owner || config.allowedUsers.includes(userId) ? "manager" : "none";
  const group = config.groups.get(chat.id);
  if (!group) return "none";
  if (owner) return "manager";
  return group.allowedUsers.length === 0 || group.allowedUsers.includes(userId) ? "member" : "none";
}

function displayName(user: { first_name: string; last_name?: string }): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ").replace(/[[\]\s]+/g, " ").trim().slice(0, 40);
}

export function ago(time: number): string {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

/** `settled` waits until every message that the bot took on has its answer in the chat, or was stopped. */
export function createBot(dependencies: BotDependencies): { bot: Bot; settled(): Promise<void> } {
  const { config, store, memory, files, work, download, runner, removeSession, listModels, getUsage, pace, botConfig } = dependencies;
  const bot = new Bot(config.token, botConfig);

  const access = (ctx: Context): Access => {
    // Anonymous admins and linked channels post as a chat, so their user ID says nothing.
    if (!ctx.chat || ctx.msg?.sender_chat && !ctx.callbackQuery) return "none";
    return accessOf(config, ctx.chat, ctx.from?.id);
  };

  const answer = (ctx: Context, text: string, keyboard?: InlineKeyboard) =>
    ctx.reply(text, {
      reply_markup: keyboard,
      message_thread_id: ctx.msg?.is_topic_message ? ctx.msg.message_thread_id : undefined,
    });

  bot.on("message", (ctx, next) => {
    if (access(ctx) !== "none") {
      const { chat } = ctx;
      const topic = ctx.message.is_topic_message ? ` #${ctx.message.message_thread_id}` : "";
      store.setName(chatKey(ctx.message), chat.type === "private" ? displayName(chat) : `${chat.title}${topic}`);
    }
    return next();
  });

  /** Registers a command that needs the given access. */
  const command = (name: string | string[], needed: "member" | "manager", run: (ctx: Context, argument: string, key: string) => unknown) =>
    bot.command(name, async (ctx) => {
      if (!ctx.message) return;
      const level = access(ctx);
      if (level === "none") return;
      if (needed === "manager" && level !== "manager") {
        await answer(ctx, "在群里只有 bot 的主人可以使用这个命令。");
        return;
      }
      await run(ctx, ctx.match.trim(), chatKey(ctx.message));
    });

  const currentModel = (key: string) => store.chat(key).model ?? config.model;
  const isOwner = (ctx: Context) => ctx.from !== undefined && config.owners.includes(ctx.from.id);
  const currentEffort = (key: string) => store.chat(key).effort ?? config.effort;

  // Answers everyone, because it is how an ID is found before access is granted.
  bot.command("id", (ctx) => answer(ctx, `用户 ID：${ctx.from?.id ?? "未知"}\n聊天 ID：${ctx.chat.id}`));

  command(["start", "help"], "member", (ctx) => {
    const usage =
      ctx.chat?.type === "private"
        ? "直接发消息即可对话。"
        : `用 @${ctx.me.username} 提到我，或回复我的消息。这个群共用一段对话。`;
    return answer(ctx, `${usage}\n\n${COMMANDS.map((c) => `/${c.command} ${c.description}`).join("\n")}`);
  });

  command(["new", "clear"], "manager", (ctx, _argument, key) => {
    runner.stop(key);
    store.clearSession(key);
    return answer(ctx, "已开始新对话。记忆仍然保留，之前的对话可以用 /resume 恢复。");
  });

  command("memory", "manager", async (ctx, argument, key) => {
    if (argument.toLowerCase() === "clear") return answer(ctx, `已清空 ${memory.forgetAll(key)} 条记忆。`);
    const notes = memory.notes(key);
    if (notes.length === 0) return answer(ctx, "还没有记忆。可以直接说“记住……”。");
    const list = notes.map((note, index) => `${index + 1}. ${note}`).join("\n");
    for (const chunk of split(`这个聊天的记忆：\n${list}`)) await answer(ctx, chunk);
  });

  command("stop", "manager", (ctx, _argument, key) =>
    answer(ctx, runner.stop(key) > 0 ? "已停止。" : "现在没有正在进行的回答。"),
  );

  command("status", "member", (ctx, _argument, key) => {
    const { sessionId, fast, speed } = store.chat(key);
    const session = store.sessions(key, -1).find((record) => record.id === sessionId);
    const note = fast && fastNote(store.models(), { model: currentModel(key) ?? null, speed });
    return answer(
      ctx,
      [
        `模型：${currentModel(key) ?? "默认"}`,
        `思考深度：${currentEffort(key) ?? "默认"}`,
        `快速模式：${fast ? "开" : "关"}${note ? `（${note}）` : ""}`,
        `对话：${session ? `${session.title}（${ago(session.updatedAt)}）` : "新对话"}`,
        `记忆：${memory.notes(key).length} 条`,
        `处理中：${runner.pending(key)} 条`,
      ].join("\n"),
    );
  });

  command("resume", "manager", (ctx, _argument, key) => {
    const sessions = store.sessions(key);
    if (sessions.length === 0) return answer(ctx, "还没有可以恢复的对话。");
    const current = store.chat(key).sessionId;
    const keyboard = new InlineKeyboard();
    for (const { id, title, updatedAt } of sessions) {
      keyboard.text(`${id === current ? "✓ " : ""}${title} · ${ago(updatedAt)}`, `r:${id}`).row();
    }
    return answer(ctx, "选择要恢复的对话：", keyboard);
  });

  command("delete", "manager", (ctx, _argument, key) => {
    const { sessionId } = store.chat(key);
    const current = store.sessions(key, -1).find((session) => session.id === sessionId);
    const keyboard = new InlineKeyboard();
    if (current) keyboard.text(`当前对话：${current.title}`, `d:${current.id}`).row();
    keyboard.text("这个聊天的全部对话和记忆", "d:all").row().text("取消", "d:cancel");
    return answer(ctx, `要从电脑上永久删除什么？${work ? "对话的工作文件夹和里面的所有文件也会删除，" : ""}删除后无法恢复。Telegram 里的消息不会被删除。`, keyboard);
  });

  const remove = async (key: string, value: string): Promise<string> => {
    if (value === "cancel") return "已取消，没有删除任何内容。";
    const targets = store.sessions(key, -1).filter((session) => value === "all" || session.id === value);
    if (value !== "all" && targets.length === 0) return "找不到这段对话。";
    if (value === "all") await runner.stopAndWait(key);
    // Listed again, because the stopped turn may just have added its session.
    const ids = value === "all" ? store.sessions(key, -1).map((session) => session.id) : [value];
    for (const id of ids) await removeSession(key, id);
    if (value === "all") files.removeAll(key);
    if (value !== "all") return `已永久删除对话：${targets[0]!.title}`;
    return `已永久删除 ${ids.length} 段对话和 ${memory.forgetAll(key)} 条记忆。`;
  };

  /** What a new model means for a chat that has fast mode on. */
  const fastWithModel = async (key: string): Promise<string> => {
    if (!store.chat(key).fast) return "";
    const models = await listModels();
    const model = currentModel(key);
    if (!supportsFast(models, model)) return "\n\n这个模型不支持快速模式，会用标准速度回答。";
    return `\n\n快速模式仍然开着，从 usage credits 扣费：${fastPrice(models, model)}。`;
  };

  const setModel = async (key: string, value: string): Promise<string> => {
    if (value === "default") {
      store.setModel(key, null);
      return `模型已恢复为默认${config.model ? `（${config.model}）` : ""}。${await fastWithModel(key)}`;
    }
    const known = (await listModels()).some((model) => model.value === value || model.resolvedModel === value);
    if (!known && !/^claude-[a-z0-9.-]+(\[1m\])?$/.test(value)) return "没有这个模型。发送 /model 查看可用的模型。";
    store.setModel(key, value);
    return `模型已切换为 ${value}，从下一条消息开始生效。${await fastWithModel(key)}`;
  };

  const stopFast = (key: string): string => {
    store.setFast(key, false);
    // It may have been switched for fast mode, and is not switched back.
    const { model } = store.chat(key);
    return `快速模式已关闭，从下一条消息开始生效。${model ? `模型仍是 ${modelName(store.models(), model)}，可以用 /model 更换。` : ""}`;
  };

  /** Turns fast mode on, with another model if one is given. */
  const startFast = async (key: string, value?: string): Promise<string> => {
    const models = await listModels();
    const model = value ?? currentModel(key);
    if (!supportsFast(models, model)) return "这个模型不支持快速模式。发送 /fast 查看可以换成哪些模型。";
    store.setFast(key, true, value);
    const change = value ? `模型已切换为 ${modelName(models, value)}，快速模式已开启` : "快速模式已开启";
    return `${change}，从下一条消息开始生效。\n\n从 usage credits 扣费：${fastPrice(models, model)}。`;
  };

  const setEffort = (key: string, value: string): string => {
    if (value === "default") {
      store.setEffort(key, null);
      return `思考深度已恢复为默认${config.effort ? `（${config.effort}）` : ""}。`;
    }
    if (!isEffort(value)) return `可选的思考深度：${EFFORTS.join("、")}、default。`;
    store.setEffort(key, value);
    return `思考深度已切换为 ${value}，从下一条消息开始生效。`;
  };

  /** Model and usage lookups start Claude Code, so they must not hold up other updates such as /stop. */
  const inBackground = (ctx: Context, work: () => Promise<unknown>) => {
    void work().catch(async (error) => {
      console.error("Command failed:", describe(error));
      await answer(ctx, "操作失败，请稍后再试。").catch(() => {});
    });
  };

  command("model", "manager", (ctx, argument, key) =>
    inBackground(ctx, async () => {
      if (argument) return answer(ctx, await setModel(key, argument));
      const models = await listModels();
      const current = currentModel(key);
      const keyboard = new InlineKeyboard();
      for (const { value, displayName: name } of models) {
        if (value === "default" || Buffer.byteLength(value) > 60) continue;
        keyboard.text(`${value === current ? "✓ " : ""}${name}`, `m:${value}`).row();
      }
      keyboard.text(`${store.chat(key).model ? "" : "✓ "}默认`, "m:default");
      return answer(ctx, `当前模型：${current ?? "默认"}`, keyboard);
    }),
  );

  command("effort", "manager", (ctx, argument, key) => {
    if (argument) return answer(ctx, setEffort(key, argument.toLowerCase()));
    return inBackground(ctx, async () => {
      const model = currentModel(key) ?? "default";
      const info = (await listModels()).find((m) => m.value === model || m.resolvedModel === model);
      if (info && !info.supportedEffortLevels?.length) return answer(ctx, "当前模型不支持调整思考深度。");
      const levels: readonly Effort[] = info?.supportedEffortLevels ?? EFFORTS;
      const current = currentEffort(key);
      const keyboard = new InlineKeyboard();
      levels.forEach((level, index) => {
        keyboard.text(`${level === current ? "✓ " : ""}${level}`, `e:${level}`);
        if (index % 3 === 2) keyboard.row();
      });
      keyboard.row().text(`${store.chat(key).effort ? "" : "✓ "}默认`, "e:default");
      return answer(ctx, `当前思考深度：${current ?? "默认"}`, keyboard);
    });
  });

  command("fast", "manager", (ctx, argument, key) => {
    // It costs the owner money, unlike the other settings.
    if (!isOwner(ctx)) return answer(ctx, "快速模式会额外扣费，只有 bot 的主人可以开关。");
    const wanted = argument.toLowerCase();
    if (wanted === "off") return answer(ctx, stopFast(key));
    if (wanted && wanted !== "on") return answer(ctx, "可以发送 /fast、/fast on 或 /fast off。");
    return inBackground(ctx, async () => {
      const models = await listModels();
      const model = currentModel(key);
      const supported = supportsFast(models, model);
      if (wanted === "on" && supported) return answer(ctx, await startFast(key));

      const { fast, speed, sessionId } = store.chat(key);
      const note = fast && fastNote(models, { model: model ?? null, speed });
      const choices = supported ? [] : fastModels(models);
      const keyboard = new InlineKeyboard();
      if (fast) keyboard.text("关闭", "f:off").row();
      else if (supported) keyboard.text("开启", "f:on").row();
      for (const { value } of choices) {
        if (Buffer.byteLength(value) <= 60) keyboard.text(`换成 ${modelName(models, value)} 并开启`, `f:=${value}`).row();
      }
      const name = modelName(models, model) ?? "默认";
      const lines = [`快速模式：${fast ? "开" : "关"}${note ? `（${note}）` : ""}`, `当前模型：${name}${supported ? "" : "，不支持快速模式"}`];
      if (supported) lines.push(`价格：${fastPrice(models, model)}`);
      for (const { value } of choices) lines.push(`${modelName(models, value)}：${fastPrice(models, value)}`);
      if (!fast || !supported) {
        lines.push("", "快速模式回答更快，但从 usage credits 扣费，不占订阅额度。");
        if (ctx.chat?.type !== "private") lines.push("群里所有人的提问都会这样扣费。");
        if (sessionId) lines.push("当前对话已有的上下文也会按快速价格重新计费，先用 /new 开始新对话会便宜些。");
      }
      return answer(ctx, lines.join("\n"), keyboard);
    });
  });

  command("usage", "manager", (ctx) => {
    // It says something about the owner's account, not about this chat.
    if (!isOwner(ctx)) return answer(ctx, "只有 bot 的主人可以查看账号用量。");
    return inBackground(ctx, async () => answer(ctx, describeUsage(await getUsage())));
  });

  bot.on("callback_query:data", async (ctx) => {
    const message = ctx.callbackQuery.message;
    if (!message || message.date === 0 || access(ctx) !== "manager") {
      await ctx.answerCallbackQuery(message ? "只有 bot 的主人可以操作。" : undefined);
      return;
    }
    const key = chatKey(message as Message);
    const kind = ctx.callbackQuery.data.slice(0, 2);
    if (kind === "f:" && !isOwner(ctx)) {
      await ctx.answerCallbackQuery("只有 bot 的主人可以开关快速模式。");
      return;
    }
    const value = ctx.callbackQuery.data.slice(2);
    await ctx.answerCallbackQuery();
    inBackground(ctx, async () => {
      let text: string;
      if (kind === "m:") text = await setModel(key, value);
      else if (kind === "e:") text = setEffort(key, value);
      else if (kind === "f:") text = value === "off" ? stopFast(key) : await startFast(key, value.startsWith("=") ? value.slice(1) : undefined);
      else if (kind === "d:") text = await remove(key, value);
      else if (kind === "r:") {
        runner.stop(key);
        const session = store.switchSession(key, value);
        text = session ? `已恢复对话：${session.title}` : "找不到这段对话。";
      } else return;
      await ctx.editMessageText(text);
    });
  });

  /** Whether a group message is meant for the bot, and its text without the mention. */
  const addressed = (ctx: Context, message: Message, text: string): string | null => {
    const mention = new RegExp(`@${ctx.me.username}(?!\\w)`, "gi");
    const without = text.replace(mention, "").trim();
    if (message.chat.type === "private" || without !== text.trim()) return without;
    if (message.reply_to_message?.from?.id === ctx.me.id) return without;
    return config.groups.get(message.chat.id)?.requireMention === false ? without : null;
  };

  const albums = new Map<string, { messages: Message[]; timer: Timer }>();
  const deliveries = new Set<Promise<void>>();
  const gates = new Map<number, Gate>();

  bot.on("message", async (ctx) => {
    if (access(ctx) === "none") return;
    const { message } = ctx;
    if (!message.media_group_id) return receive(ctx, [message]);

    const id = `${message.chat.id}/${message.media_group_id}`;
    const album = albums.get(id);
    clearTimeout(album?.timer);
    const messages = [...(album?.messages ?? []), message];
    const timer = setTimeout(() => {
      albums.delete(id);
      void receive(ctx, messages).catch((error) => console.error("Album failed:", describe(error)));
    }, ALBUM_WAIT);
    albums.set(id, { messages, timer });
  });

  /** Handles one message, or all messages of one album. */
  async function receive(ctx: Context, messages: Message[]): Promise<void> {
    const message = messages[0]!;
    const texts = messages.map((part) => addressed(ctx, part, part.text ?? part.caption ?? ""));
    if (texts.every((part) => part === null)) return;
    const text = texts.map((part, index) => part ?? messages[index]!.caption ?? "").filter(Boolean).join("\n");

    const replied = message.reply_to_message;
    const quoted = replied && replied.from?.id !== ctx.me.id ? (message.quote?.text ?? replied.text ?? replied.caption) : undefined;
    const sent = messages.map(attachmentOf).filter((file) => file !== null);
    const earlier = replied ? attachmentOf(replied) : null;
    const attachments = earlier ? [...sent, earlier] : sent;

    const unsupported = message.voice ?? message.audio ?? message.video ?? message.video_note ?? message.sticker ?? message.animation;
    if (unsupported) {
      await answer(ctx, "目前支持文字、图片和文件，还不支持语音、视频和贴纸。");
      return;
    }
    if (!text && !quoted && attachments.length === 0) return;
    if (attachments.some((file) => file.size > MAX_FILE)) {
      await answer(ctx, "文件超过 20 MB，Telegram 不允许 bot 下载。");
      return;
    }

    const group = message.chat.type !== "private";
    const body = text || (sent.length > 0 ? "(Sent without text.)" : "");
    let prompt = group ? `[${displayName(message.from!)}] ${body}` : body;
    if (quoted || earlier) {
      const author = group && replied?.from ? ` from [${displayName(replied.from)}]` : "";
      prompt += `\n\n(In reply to this message${author}:)\n${quoted?.slice(0, 4000) ?? "(a file, listed below)"}`;
    }

    const key = chatKey(message);
    const fetchAll = async (): Promise<Prepared> => {
      const paths: string[] = [];
      let list = "";
      try {
        for (const [index, { id, name }] of attachments.entries()) {
          const saved = await files.save(key, `${message.message_id}-${index + 1}`, name, await download(id));
          paths.push(saved.path, ...(saved.text ? [saved.text] : []));
          list += `\n- ${saved.path}${saved.text ? ` (as plain text: ${saved.text})` : ""}`;
        }
      } catch (error) {
        files.remove(paths);
        throw new TurnError("download_failed", describe(error));
      }
      return { prompt: list ? `${prompt}\n\n(Attached files:)${list}` : prompt, files: paths };
    };

    const prepared = attachments.length > 0 ? fetchAll() : { prompt, files: [] };
    // The runner reports a failure once it is this message's turn.
    if (prepared instanceof Promise) prepared.catch(() => {});

    /** Runs a request that Claude asked for. */
    const forClaude = async (what: string, signal: AbortSignal, request: (stop: ApiSignal) => Promise<unknown>) => {
      try {
        // grammY's types name the signal of an older package, which works the same.
        await request(signal as unknown as ApiSignal);
      } catch (error) {
        console.error(`Could not ${what}:`, describe(error));
        // Claude sees this, so it must not contain the token.
        throw new Error(describe(error));
      }
    };

    const owner = !group && config.owners.includes(message.from!.id);
    const progress = config.showThinking ? progressOf(ctx, message) : null;
    const outcome = runner.submit(key, {
      message: prepared,
      title: (text || quoted || attachments[0]!.name).replace(/\s+/g, " ").slice(0, 40),
      owner,
      work: group ? config.groups.get(message.chat.id)?.work === true : owner,
      sendFile: (name, bytes, signal) =>
        forClaude("send a file", signal, (stop) =>
          patiently(() => ctx.replyWithDocument(new InputFile(bytes, name), replyOptions(message), stop)),
        ),
      react: (emoji, signal) =>
        forClaude("react", signal, (stop) =>
          ctx.api.setMessageReaction(message.chat.id, message.message_id, [{ type: "emoji", emoji }], {}, stop),
        ),
      onSteps: (steps, tokens) => progress?.update(steps, tokens),
    });
    if (!outcome) {
      if (prepared instanceof Promise) prepared.then((done) => files.remove(done.files), () => {});
      await answer(ctx, "等待处理的消息太多，请稍后再发。");
      return;
    }

    // Not awaited: grammY handles updates in order, and /stop must get through meanwhile.
    const delivery = deliver(ctx, message, outcome, progress)
      .catch((error) => console.error("Could not send a reply:", describe(error)))
      .finally(() => deliveries.delete(delivery));
    deliveries.add(delivery);
  }

  /** Keeps an answer in its topic and, in a group, ties it to the message it answers. */
  const replyOptions = (message: Message) => ({
    message_thread_id: message.is_topic_message ? message.message_thread_id : undefined,
    reply_parameters:
      message.chat.type !== "private" ? { message_id: message.message_id, allow_sending_without_reply: true } : undefined,
  });

  /** Shows what Claude is doing, in a silent message of its own. */
  function progressOf(ctx: Context, message: Message): Progress {
    const { id } = message.chat;
    const format = { parse_mode: "HTML", link_preview_options: { is_disabled: true } } as const;
    const gate = gates.get(id) ?? { opensAt: 0 };
    gates.set(id, gate);
    // On a dead connection, a request would otherwise keep the message as it is for minutes.
    const limit = () => AbortSignal.timeout(15_000) as unknown as ApiSignal;
    return new Progress(
      {
        send: async (html) => (await ctx.reply(html, { ...replyOptions(message), ...format, disable_notification: true })).message_id,
        edit: (sent, html) => ctx.api.editMessageText(id, sent, html, format, limit()),
        remove: (sent) => ctx.api.deleteMessage(id, sent, limit()),
      },
      // Telegram allows a bot about one message or change a second in a private chat, but only 20 a minute in a group.
      // Some must be left for the answers, which would come late otherwise.
      { first: 3000, silent: 8000, every: message.chat.type === "private" ? 1500 : 5000, idle: 10_000, ...pace },
      gate,
    );
  }

  async function deliver(ctx: Context, message: Message, pending: Promise<Outcome>, progress: Progress | null): Promise<void> {
    const { message_thread_id: thread } = replyOptions(message);
    const typing = () => void ctx.replyWithChatAction("typing", { message_thread_id: thread }).catch(() => {});
    typing();
    const timer = setInterval(typing, 4500);
    let outcome;
    try {
      outcome = await pending;
    } finally {
      clearInterval(timer);
    }

    await progress?.stop();
    let answered = false;
    try {
      // First, because Telegram may make the bot wait before it can fold the progress.
      await sendAnswer(ctx, message, outcome);
      answered = outcome.kind === "ok";
    } finally {
      await progress?.fold(answered).catch((error) => console.error("Could not fold the progress:", describe(error)));
    }
  }

  async function sendAnswer(ctx: Context, message: Message, outcome: Outcome): Promise<void> {
    if (outcome.kind === "stopped") return;
    let text: string;
    if (outcome.kind === "error") {
      console.error("Claude turn failed:", describe(outcome.error));
      text = (outcome.error instanceof TurnError && ERRORS[outcome.error.kind]) || "出错了，请稍后再试。";
    } else {
      text = outcome.text.trim() || "（没有内容）";
      if (outcome.restarted) text = `（找不到之前的对话记录，已开始新对话。）\n\n${text}`;
      if (outcome.slowed && outcome.slowed !== "fast") text = `（${SLOWED[outcome.slowed]}）\n\n${text}`;
    }

    const { message_thread_id: thread, reply_parameters } = replyOptions(message);
    for (const [index, chunk] of split(text).entries()) {
      const options = {
        message_thread_id: thread,
        link_preview_options: { is_disabled: true },
        reply_parameters: index === 0 ? reply_parameters : undefined,
      };
      try {
        await patiently(() => ctx.reply(toHtml(chunk), { ...options, parse_mode: "HTML" }));
      } catch (error) {
        // Formatting Telegram cannot parse still arrives, as plain text.
        if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
        await patiently(() => ctx.reply(chunk, options));
      }
    }
  }

  bot.catch(({ error }) => console.error("Update failed:", describe(error)));
  return {
    bot,
    settled: async () => {
      await Promise.all(deliveries);
    },
  };
}

/** One line for the log, without the bot token. */
export function describe(error: unknown): string {
  const text = error instanceof TurnError ? `${error.kind}: ${error.message}` : error instanceof Error ? error.message : String(error);
  return text.replace(/\d+:[\w-]{30,}/g, "<token>").slice(0, 500);
}
