/** What Claude does on the way to an answer. Shown in the chat while it works, and in the consoles afterwards. */
import type { SDKMessage, SDKPartialAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import { basename } from "node:path";

export interface Step {
  kind: "thinking" | "tool" | "text";
  /** Empty for a tool whose effect can be seen in the chat anyway, and for a thought that is still to come. */
  text: string;
}

type Input = Record<string, unknown>;

/** Files are called by their name, as in replies. */
const file = (path: unknown) => (typeof path === "string" ? basename(path) : "");

const TOOLS: Record<string, (input: Input) => string> = {
  WebSearch: ({ query }) => `🔍 搜索网页：${query}`,
  WebFetch: ({ url }) => `🌐 打开网页：${url}`,
  Read: ({ file_path }) => `📄 读取 ${file(file_path)}`,
  Glob: ({ pattern }) => `📂 查找文件：${pattern}`,
  Grep: ({ pattern }) => `📂 在文件里搜索：${pattern}`,
  Bash: ({ description, command }) => `💻 运行命令：${description ?? command}`,
  Write: ({ file_path }) => `📝 写入 ${file(file_path)}`,
  Edit: ({ file_path }) => `📝 修改 ${file(file_path)}`,
  mcp__telegram__send_file: ({ path }) => `📎 发送文件 ${file(path)}`,
  mcp__telegram__react: () => "",
  mcp__memory__remember: () => "🧠 记下一条笔记",
  mcp__memory__forget: () => "🧠 删除一条笔记",
};

function describeTool(name: string, input: Input): string {
  return (TOOLS[name]?.(input) ?? `🔧 使用工具 ${name}`).replace(/\s+/g, " ").trim();
}

/**
 * Reads the content of a message, as the API and the transcripts of Claude Code have it.
 * `clean` removes private details, and gets every text whole, since half of one would not be recognized.
 */
export function stepsOf(content: unknown, clean = (text: string) => text): Step[] {
  if (typeof content === "string") return [{ kind: "text", text: clean(content) }];
  if (!Array.isArray(content)) return [];
  return (content as { type: string; text?: string; thinking?: string; name?: string; input?: Input }[]).flatMap((block): Step[] => {
    if (block.type === "tool_use") {
      const text = clean(describeTool(block.name ?? "", block.input ?? {}));
      return [{ kind: "tool", text: text.slice(0, 200).toWellFormed() }];
    }
    const { type } = block;
    if (type !== "thinking" && type !== "text") return [];
    const text = block[type]?.trim();
    // Without a summary the thinking is empty.
    return text ? [{ kind: type, text: clean(text) }] : [];
  });
}

/** Separates the answer, which is the text after the last thinking or tool, from what led to it. */
export function splitAnswer(steps: Step[]): { before: Step[]; answer: string } {
  const last = steps.findLastIndex((step) => step.kind !== "text");
  return { before: steps.slice(0, last + 1), answer: steps.slice(last + 1).map((step) => step.text).join("\n\n") };
}

/** Follows a turn through the messages of the Agent SDK, down to the word that is being written. */
export class StepCollector {
  /** About how many tokens Claude has thought. On some models this is all there is to see until a thought is complete. */
  tokens = 0;
  private readonly done: Step[] = [];
  private partial: Step | null = null;

  /** `clean` as in `stepsOf`. */
  constructor(private readonly clean: (text: string) => string) {}

  /** Returns every step so far if the message says something new, or null. */
  add(message: SDKMessage): Step[] | null {
    if (message.type === "assistant") {
      // Repeats in full what came in pieces.
      this.partial = null;
      // The text is about the failure, which is not for the chat.
      if (message.error) return null;
      this.done.push(...stepsOf(message.message.content, this.clean));
      return [...this.done];
    }
    if (message.type === "system" && message.subtype === "thinking_tokens") {
      this.tokens += message.estimated_tokens_delta;
    } else if (message.type !== "stream_event" || !this.follow(message.event)) {
      return null;
    }
    if (!this.partial) return [...this.done];
    // Half an email address or path would not be recognized as private, so the last word waits until it is whole.
    const text = this.clean(this.partial.text.replace(/[\w.@+%~/-]+$/, "").trim());
    return [...this.done, { kind: this.partial.kind, text }];
  }

  /** Returns whether the event is about something that can be shown. */
  private follow(event: SDKPartialAssistantMessage["event"]): boolean {
    if (event.type === "message_start") {
      // The last attempt may have broken off in the middle.
      this.partial = null;
    } else if (event.type === "content_block_start") {
      const { type } = event.content_block;
      if (type === "thinking" || type === "redacted_thinking") this.partial = { kind: "thinking", text: "" };
      else this.partial = type === "text" ? { kind: "text", text: "" } : null;
      return this.partial !== null;
    } else if (event.type === "content_block_delta" && this.partial) {
      const { delta } = event;
      const text = delta.type === "thinking_delta" ? delta.thinking : delta.type === "text_delta" ? delta.text : "";
      this.partial.text += text;
      return text !== "";
    }
    return false;
  }
}
