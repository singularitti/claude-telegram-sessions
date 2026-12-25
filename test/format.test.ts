import { expect, test } from "bun:test";
import { redact } from "../src/claude.ts";
import { split, toHtml } from "../src/format.ts";

test("formats simple Markdown and escapes HTML", () => {
  expect(toHtml("# Title\n**bold** *it* `a<b` <x> & 2 * 3 * 4")).toBe(
    "<b>Title</b>\n<b>bold</b> <i>it</i> <code>a&lt;b</code> &lt;x&gt; &amp; 2 * 3 * 4",
  );
  expect(toHtml("- one\n- two")).toBe("• one\n• two");
  expect(toHtml("[a `b`](https://e.org/x_(y)?q=1&r=2)")).toContain('<a href="https://e.org/x_(y)?q=1&amp;r=2">a ');
  expect(toHtml("[x](javascript:alert)")).toBe("[x](javascript:alert)");
});

test("leaves Markdown inside code alone", () => {
  expect(toHtml("```ts\nconst a = **b**;\n```")).toBe(
    '<pre><code class="language-ts">const a = **b**;</code></pre>',
  );
});

test("splits long text without losing any of it", () => {
  const words = Array.from({ length: 3000 }, (_, i) => `w${i}`).join(" ");
  const chunks = split(words);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((chunk) => chunk.length <= 4096)).toBe(true);
  expect(chunks.map((c) => c.trim()).join(" ")).toBe(words);
});

test("keeps code blocks balanced when splitting", () => {
  const chunks = split(`\`\`\`python\n${"x = 1\n".repeat(2000)}\`\`\`\nend`);
  for (const chunk of chunks) expect((chunk.match(/^```/gm) ?? []).length % 2).toBe(0);
  expect(chunks[1]).toStartWith("```python\n");
});

test("does not cut an emoji in half", () => {
  for (const chunk of split(`a${"😀".repeat(3000)}`)) expect(chunk.isWellFormed()).toBe(true);
});

test("removes the account email from replies", () => {
  expect(redact("It is Jane.Doe@Example.org.", "jane.doe@example.org")).toBe("It is [已隐藏].");
  expect(redact("user jane.doe, not jane.doerr", "jane.doe@example.org")).toBe("user [已隐藏], not jane.doerr");
  expect(redact("The user is jane.doe. See jane.doe.txt", "jane.doe@example.org")).toBe("The user is [已隐藏]. See jane.doe.txt");
  expect(redact("in /home/jane/code/a.py", undefined, "/home/jane")).toBe("in ~/code/a.py");
});
