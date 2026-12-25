/** What can be done to a bot or conversation. Shared by the terminal and the web console, so both always offer the same. */
import { botPaths } from "../src/config.ts";
import { endSession, stopAnswer } from "../src/control.ts";
import { fastModels, fastPrice, modelName, supportsFast } from "../src/fast.ts";
import { deleteSession, startBot, stopBot, switchFast, switchToSession } from "./bots.ts";
import { fit, type Row } from "./rows.ts";

export interface Confirmation {
  question: string;
  detail: string;
}

export interface Action {
  id: "start" | "stop-bot" | "stop-answer" | "end" | "resume" | "fast-on" | "fast-off" | "delete";
  /** The key in the terminal. */
  key: string;
  label: string;
  hint: string;
  /** What someone most likely wants to do with this row. In the terminal, Enter does it to a bot, but opens a conversation. */
  main: boolean;
  /** Set when it changes the whole chat, whichever of its conversations is selected. */
  wholeChat?: true;
  /** Asked first when something would be interrupted or lost. */
  confirm: Confirmation | null;
  progress: string;
  /** Returns what to tell the user, and throws what went wrong. */
  run(): Promise<string>;
}

async function check(done: Promise<boolean>, success: string, failure: string): Promise<string> {
  if (!(await done)) throw new Error(failure);
  return success;
}

/** Decided only from what the user can see, so nothing does more than the row shows. */
export function actionsFor({ bot, session }: Row): Action[] {
  return session ? sessionActions({ bot, session }) : botActions(bot);
}

function botActions(bot: Row["bot"]): Action[] {
  const { name } = bot;
  if (bot.state === "stopped") {
    return [
      {
        id: "start", key: "s", label: "启动 bot", hint: "在后台接收 Telegram 消息", main: true, confirm: null,
        progress: `正在启动 ${name}…`,
        run: async () => {
          const problem = await startBot(name);
          if (problem) throw new Error(`${name} 没能启动：${problem}`);
          return `${name} 已在后台启动。`;
        },
      },
    ];
  }
  return [
    {
      id: "stop-bot", key: "x", label: "停止 bot", hint: "不再回复消息，对话都会保留", main: false,
      confirm: { question: `停止 ${name}？`, detail: "它不再回复消息，正在进行的回答会中断。对话都会保留。" },
      progress: `正在停止 ${name}…`,
      run: () => check(stopBot(name), `${name} 已停止。`, `${name} 没能停止。`),
    },
  ];
}

function fastActions({ bot, session }: Row & { session: NonNullable<Row["session"]> }): Action[] {
  const { key } = session;
  const chat = bot.chats.get(key);
  if (!chat) return [];
  const name = `“${fit(session.chat, 24)}”`;
  const failure = "没能切换，bot 可能需要重启。";
  if (chat.fast) {
    return [
      {
        id: "fast-off", key: "f", label: "关闭快速模式", hint: "整个聊天改回标准速度，不再额外扣费", main: false, wholeChat: true, confirm: null,
        progress: "正在关闭快速模式…",
        run: () => check(switchFast(bot.name, key, false), `${name}的快速模式已关闭，从下一条消息开始生效。`, failure),
      },
    ];
  }

  // Without fast mode in the chat's model, the cheapest one that has it. Telegram offers the others too.
  const other = supportsFast(bot.models, chat.model) ? undefined : fastModels(bot.models)[0]?.value;
  const model = other ?? chat.model;
  if (!supportsFast(bot.models, model)) return [];
  const now = modelName(bot.models, chat.model) ?? "当前模型";
  const next = modelName(bot.models, model);
  const detail = [
    other ? `${now} 不支持，模型会换成 ${next}。` : `模型是 ${next}。`,
    `从 usage credits 扣费，不占订阅额度：${fastPrice(bot.models, model)}。`,
    key.startsWith("-") ? "群里所有人的提问都会这样扣费。" : "",
    bot.sessions.some((one) => one.key === key && one.current && one.id) ? "当前对话已有的上下文也会按快速价格重新计费。" : "",
  ].join("");
  return [
    {
      id: "fast-on", key: "f", label: "开启快速模式", hint: "整个聊天回答更快，会额外扣费", main: false, wholeChat: true,
      confirm: { question: `给${name}开启快速模式？`, detail },
      progress: "正在开启快速模式…",
      run: () => check(switchFast(bot.name, key, true, other), `${name}的快速模式已开启，从下一条消息开始生效。`, failure),
    },
  ];
}

function sessionActions({ bot, session }: Row & { session: NonNullable<Row["session"]> }): Action[] {
  const { key, id, answering, waiting, current } = session;
  const title = `“${fit(session.title, 24)}”`;
  const { socket } = botPaths(bot.name);
  // A bot that is connecting may not answer yet.
  if (bot.state === "starting") return [];
  const actions: Action[] = [];

  if (bot.state === "running" && (answering || waiting > 0)) {
    actions.push({
      id: "stop-answer", key: "x", label: "停止回答", hint: "排队的消息会丢弃，对话会保留", main: false, confirm: null,
      progress: "正在停止回答…",
      run: () => check(stopAnswer(socket, key), "已停止回答。", "没能停止，bot 可能已退出。"),
    });
  } else if (bot.state === "running" && current && id) {
    actions.push({
      id: "end", key: "x", label: "结束对话", hint: "下一条消息开始新对话，这段以后还能继续", main: false,
      confirm: { question: `结束${title}？`, detail: "下一条消息会开始新对话。这段对话会保留，以后还能继续。" },
      progress: "正在结束对话…",
      run: () => check(endSession(socket, key, id), "对话已结束，下一条消息会开始新对话。", "没能结束，bot 可能已退出。"),
    });
  }

  if (id && !current) {
    const busy = bot.sessions.some((other) => other.key === key && (other.answering || other.waiting > 0));
    actions.push({
      id: "resume", key: "r", label: "继续这段对话", hint: "下一条 Telegram 消息会接着它聊", main: true,
      // Otherwise nothing is lost, and the chat's other conversation can be resumed the same way.
      confirm: busy
        ? { question: `继续${title}？`, detail: "这个聊天正在进行的回答会中断，排队的消息会丢弃。" }
        : null,
      progress: "正在切换对话…",
      run: () =>
        check(
          switchToSession(bot.name, key, id),
          bot.state === "stopped"
            ? `${title}现在是当前对话。启动 bot 后就能接着聊。`
            : `${title}现在是当前对话。去 Telegram 发消息就会接着聊。`,
          "没能继续，对话可能已删除，或 bot 需要重启。",
        ),
    });
  }

  actions.push(...fastActions({ bot, session }));

  if (id) {
    actions.push({
      id: "delete", key: "d", label: "永久删除", hint: "连同工作文件夹和收到的文件，无法恢复", main: false,
      confirm: {
        question: `永久删除${title}？`,
        detail: `${answering ? "回答会中断。" : ""}工作文件夹和收到的文件也会删除，无法恢复。`,
      },
      progress: "正在删除对话…",
      run: () => check(deleteSession(bot.name, key, id), "对话已永久删除。", "没能删除，请查看日志。"),
    });
  }
  return actions;
}
