/** Shows the messages of one conversation in the terminal. Kept apart from input and output so it can be tested. */
import type { SessionView } from "./bots.ts";
import { fit, sessionStatus, usageText, wrap } from "./rows.ts";
import { bold, cyan, dim, green, yellow } from "./screen.ts";
import { COMPACTED, NO_TRANSCRIPT, noAnswer, type Turn } from "./transcript.ts";

export class Reader {
  /** The first line in view. Null follows the end, where new messages arrive. */
  private top: number | null = null;
  private unfolded = false;
  /** As last drawn: how many lines were in view, how many there were, and at which of them each turn began. */
  private room = 1;
  private length = 0;
  private starts = [0];

  /** The turns are null if there is no transcript. */
  constructor(
    private session: SessionView,
    private turns: Turn[] | null,
  ) {}

  update(session: SessionView, turns: Turn[] | null): void {
    this.session = session;
    this.turns = turns;
  }

  press(key: string): void {
    const last = Math.max(0, this.length - this.room);
    const top = this.top ?? last;
    const page = Math.max(1, this.room - 1);
    const next = {
      "\x1b[A": top - 1, k: top - 1,
      "\x1b[B": top + 1, j: top + 1,
      "\x1b[5~": top - page, b: top - page,
      "\x1b[6~": top + page, " ": top + page,
      "\x1b[H": 0, g: 0,
      "\x1b[F": last, G: last,
    }[key];
    if (key === "t") this.unfolded = !this.unfolded;
    if (next !== undefined) this.top = next >= last ? null : Math.max(0, next);
  }

  /** The lines of each turn. */
  private blocks(width: number): string[][] {
    if (!this.turns) return [wrap(NO_TRANSCRIPT, width)];
    if (this.turns.length === 0) return [["还没有消息。"]];
    const indent = (text: string, style = (line: string) => line) => wrap(text, width - 2).map((line) => `  ${style(line)}`);
    return this.turns.map(({ prompt, askedAt, steps, answer, answeredAt, compacted }, index, all) => {
      const running = !answer && this.session.answering && index === all.length - 1;
      return [
        cyan(fit(["收到", askedAt].filter(Boolean).join(" · "), width)),
        ...indent(prompt),
        "",
        green(fit(["Claude", answeredAt].filter(Boolean).join(" · "), width)),
        // What a running answer is about to do is what one wants to see.
        ...(this.unfolded || running
          ? steps.flatMap((step) => indent(step.text, dim))
          : steps.length > 0 ? indent(`思考和工具（${steps.length} 步，按 t 展开）`, dim) : []),
        ...indent(answer || noAnswer(running), answer ? undefined : dim),
        ...(compacted ? indent(COMPACTED, yellow) : []),
        "",
      ];
    });
  }

  draw(width: number, height: number): string[] {
    const { title, chat } = this.session;
    const head = [bold(fit(title, width)), dim(fit([`聊天：${chat}`, sessionStatus(this.session), usageText(this.session.usage)].filter(Boolean).join(" · "), width)), dim("─".repeat(width))];
    const blocks = this.blocks(width);
    const lines = blocks.flat();
    this.length = lines.length;
    this.room = Math.max(1, height - head.length - 2);
    const last = Math.max(0, lines.length - this.room);
    let length = 0;
    const starts = blocks.map((block) => (length += block.length) - block.length);
    if (this.top !== null) {
      // Stays with the same turn when thoughts are folded or unfolded, or the window changes.
      const turn = Math.min(this.starts.findLastIndex((start) => start <= this.top!), blocks.length - 1);
      this.top = starts[turn]! + Math.min(this.top - this.starts[turn]!, blocks[turn]!.length - 1);
      if (this.top >= last) this.top = null;
    }
    this.starts = starts;
    const first = this.top ?? last;
    const body = lines.slice(first, first + this.room);
    while (body.length < this.room) body.push("");
    // What matters most comes first, in case the window is narrow.
    const place = first >= last ? "已到最后" : `${Math.floor((first / last) * 100)}%`;
    const keys = `${place} · q 返回 · t ${this.unfolded ? "收起" : "展开"}思考 · ↑↓ 滚动 · 空格 / b 翻页 · g / G 开头 / 最后`;
    return [...head, ...body, dim("─".repeat(width)), dim(fit(keys, width))].slice(-height);
  }
}
