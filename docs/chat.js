// The chat in the first section: an example of what the bot shows in Telegram while it works.
// The labels are the bot's own, from src/progress.ts and src/steps.ts.
{
  const COSTS = [148, 121, 98, 74, 58, 49, 47, 51, 63, 86, 112, 139];
  const WORDS = {
    en: {
      ask: "Which months cost the most? Make me a chart.",
      thoughts: [
        "The file has one row per bill, so I add them up by month first.",
        "Twelve months, and winter stands out. A bar chart shows that best.",
      ],
      run: "Draw the cost of each month",
      answer: ["January and December", ", at €148 and €139. Together they are 27% of the €1,046 you paid this year. July was the cheapest, at €47."],
    },
    zh: {
      ask: "哪几个月电费最高？画张图给我。",
      thoughts: [
        "The file has one row per bill, so I add them up by month first.",
        "Twelve months, and winter stands out. A bar chart shows that best.",
      ],
      run: "Draw the cost of each month",
      answer: ["1 月和 12 月", "最高，分别是 148 和 139 欧元，合计占全年 1046 欧元的 27%。7 月最低，只有 47 欧元。"],
    },
  };
  // When each step appears, in seconds of the example.
  const steps = (words) => [
    [4, "thinking", words.thoughts[0]],
    [6, "tool", "📄 读取 841-1-energy-2026.csv"],
    [9, "thinking", words.thoughts[1]],
    [11, "tool", "📝 写入 chart.py"],
    [13, "tool", `💻 运行命令：${words.run}`],
    [16, "tool", "📎 发送文件 cost-by-month.png"],
  ];
  const HEADINGS = { thinking: "💭 正在思考", tool: "🛠 正在使用工具" };
  const SENT = 17;
  const END = 19;
  const SPEED = 1.7;

  const h = (tag, className, ...children) => {
    const element = document.createElement(tag);
    element.className = className;
    element.append(...children);
    return element;
  };
  const chart = () => {
    const bars = COSTS.map((cost, i) => `<rect x="${7 + i * 5}" y="${60 - cost / 3}" width="3.6" height="${cost / 3}" fill="${cost > 130 ? "#d9822b" : "#17694b"}"/>`);
    const box = h("span", "thumb");
    box.innerHTML = `<svg viewBox="0 0 72 72" aria-hidden="true"><rect width="72" height="72" fill="#fff"/>${bars.join("")}<path d="M5 60.5h62" stroke="#9aa59f"/></svg>`;
    return box;
  };
  const file = (icon, name, size) => h("div", "file", icon, h("span", "", h("b", "", name), h("small", "", size)));

  /** Draws the chat as it is after some seconds. */
  function draw(log, language, time) {
    const words = WORDS[language];
    const done = time >= END;
    const asked = h("div", "bubble mine", file(h("span", "doc", "CSV"), "energy-2026.csv", "4 KB"), h("p", "", words.ask));
    if (time >= 5) asked.append(h("span", "reaction", "👌"));
    const messages = [asked];

    const shown = steps(words).filter(([at]) => at <= time);
    if (time >= 3) {
      const kind = shown.at(-1)?.[1] ?? "thinking";
      const heading = done ? `💭 思考过程 · ${END} 秒` : `${HEADINGS[kind]} · ${Math.floor(time)} 秒${kind === "thinking" ? ` · 约 ${Math.floor(time) * 30} token` : ""}`;
      const lines = shown.map(([, , text]) => h("p", "", text));
      messages.push(h("div", "bubble", h("b", "", heading), ...(lines.length ? [h("blockquote", done ? "folded" : "", ...lines)] : [])));
    }
    if (time >= SENT) messages.push(h("div", "bubble", file(chart(), "cost-by-month.png", "38 KB")));
    if (done) messages.push(h("div", "bubble", h("p", "", h("b", "", words.answer[0]), words.answer[1])));
    log.replaceChildren(...messages);
  }

  const log = document.getElementById("log");
  const replay = document.getElementById("replay");
  const language = () => (document.documentElement.lang.startsWith("zh") ? "zh" : "en");
  let timer;
  let now = END;
  function play() {
    clearInterval(timer);
    const start = performance.now();
    const step = () => {
      now = Math.min(END, 1.5 + ((performance.now() - start) / 1000) * SPEED);
      draw(log, language(), now);
      if (now === END) clearInterval(timer);
    };
    step();
    timer = setInterval(step, 250);
  }
  addEventListener("languagechosen", () => draw(log, language(), now));
  // Draws one moment, for the pictures in the README.
  window.showChatAt = (time) => {
    clearInterval(timer);
    draw(log, language(), time);
  };
  if (replay) replay.onclick = play;
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) draw(log, language(), END);
  else play();
}
