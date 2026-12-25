/** Telegram's limit is 4096 characters after formatting; the margin covers fences added when splitting. */
const LIMIT = 3900;

export function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Splits Markdown at line or word boundaries, closing and reopening a code block that is cut. */
export function split(markdown: string, limit = LIMIT): string[] {
  const chunks: string[] = [];
  let rest = markdown.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < limit / 2) cut = window.lastIndexOf("\n");
    if (cut < limit / 2) cut = window.lastIndexOf(" ");
    if (cut < limit / 2) {
      cut = limit;
      // Do not cut an emoji in half.
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1]!)) cut--;
    }
    let chunk = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, "");

    const fences = [...chunk.matchAll(/^```([^\n`]*)$/gm)];
    if (fences.length % 2 === 1) {
      chunk += "\n```";
      rest = `\`\`\`${fences.at(-1)![1]!.slice(0, 30)}\n${rest}`;
    }
    chunks.push(chunk);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Converts the simple Markdown Claude is asked to write into Telegram HTML. */
export function toHtml(markdown: string): string {
  const kept: string[] = [];
  const keep = (html: string) => `\u0000${kept.push(html) - 1}\u0000`;

  let text = markdown.replaceAll("\u0000", "");
  text = text.replace(/^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$/gm, (_, lang: string, code: string) => {
    const name = lang.trim().replace(/[^\w+#-]/g, "");
    const body = escape(code.replace(/\n$/, ""));
    return keep(name ? `<pre><code class="language-${name}">${body}</code></pre>` : `<pre>${body}</pre>`);
  });
  text = text.replace(/`([^`\n]+)`/g, (_, code: string) => keep(`<code>${escape(code)}</code>`));
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)\)/g, (_, label: string, url: string) =>
    keep(`<a href="${escape(url).replaceAll('"', "&quot;")}">${escape(label)}</a>`),
  );

  text = escape(text)
    .replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, (_, title: string) => `<b>${title.replaceAll("**", "")}</b>`)
    .replace(/\*\*(?=\S)([^\n]+?)(?<=\S)\*\*/g, "<b>$1</b>")
    .replace(/(?<![*\w])\*(?=[^\s*])([^*\n]+?)(?<=\S)\*(?![*\w])/g, "<i>$1</i>")
    .replace(/^([ \t]*)[-*][ \t]+/gm, "$1• ");

  // Links can contain kept code, so restore until nothing is left.
  while (text.includes("\u0000")) text = text.replace(/\u0000(\d+)\u0000/g, (_, index: string) => kept[Number(index)]!);
  return text;
}
