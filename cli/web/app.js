// Titles and names come from chats, so everything is added as text, never as HTML.
const $ = (id) => document.getElementById(id);
const SHOWN = 5;

// Kept for reloads of this tab, and taken out of the address so it does not stay in the history.
if (location.hash.length > 1) {
  sessionStorage.setItem("secret", location.hash.slice(1));
  history.replaceState(null, "", "/");
}
const secret = sessionStorage.getItem("secret") ?? "";

/** The row of the conversation whose messages are shown. In the history, so that the browser's Back leads to the list. */
let reading = history.state?.reading ?? null;
/** What the messages on the page were made from. */
let drawn = [];
/** Where the list was before a conversation was opened. */
let listTop = 0;

/** Chats whose whole list of past conversations is shown. */
const expanded = new Set();
let shown = "";
let data = null;
let working = false;

function h(tag, props = {}, ...children) {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children.filter((child) => child !== null));
  return element;
}

async function call(path, body) {
  const response = await fetch(path, {
    headers: { "x-secret": secret },
    ...(body && { method: "POST", body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

function offline(text) {
  $("offline").textContent = text;
  $("offline").hidden = !text;
  document.body.classList.toggle("is-offline", !!text);
  render();
}

let fading;
function say(text, failed = false) {
  clearTimeout(fading);
  if (!failed) fading = setTimeout(say, 10_000, "");
  $("message").textContent = text;
  $("message").classList.toggle("failed", failed);
}

async function refresh() {
  const row = reading;
  try {
    const { status, body } = await call(row === null ? "/api/bots" : `/api/messages?row=${encodeURIComponent(row)}`);
    // Something else was opened meanwhile.
    if (row !== reading) return;
    if (status === 401) return offline("这个页面的链接已失效。请在终端控制台按 w，或运行 bun run web，重新打开。");
    if (row !== null && status === 404) {
      history.replaceState(null, "");
      show(null);
      return say(body.message);
    }
    if (status !== 200) return say(body.message, true);
    if (row === null) data = body;
    else showMessages(body);
    offline("");
  } catch {
    offline("网页版已关闭，bot 不受影响。要继续使用，请在终端控制台按 w，或运行 bun run web。");
  }
}

/** The Markdown that also has an effect in Telegram, apart from what reads just as well without it. */
const MARKDOWN = [
  /\n*^```[^\n]*\n[\s\S]*?^```[ \t]*$\n*/,
  /`[^`\n]+`/,
  /\[[^[\]\n]+\]\(https?:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*\)/,
  /\*\*(?=\S)[^\n]+?\*\*/,
];
const PARTS = new RegExp(`(${MARKDOWN.map((part) => part.source).join("|")})`, "m");

function formatted(text) {
  return text.split(PARTS).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith("**")) return h("b", {}, ...formatted(part.slice(2, -2)));
    if (part.startsWith("[")) {
      const at = part.indexOf("](");
      return h("a", { textContent: part.slice(1, at), href: part.slice(at + 2, -1), target: "_blank", rel: "noreferrer" });
    }
    if (/^`[^`]/.test(part)) return h("code", { textContent: part.slice(1, -1) });
    return h("pre", { textContent: part.trim().replace(/^[^\n]*\n|\n?```$/g, "") });
  });
}

function turnView({ prompt, askedAt, steps, running, answer, missing, answeredAt, note }, unfolded = running) {
  const from = (name, time) => h("p", { className: "meta", textContent: [name, time].filter(Boolean).join(" · ") });
  return h(
    "li",
    {},
    from("收到", askedAt),
    h("p", { className: "said asked", textContent: prompt }),
    from("Claude", answeredAt),
    steps.length
      ? h(
          "details",
          { open: unfolded },
          h("summary", { textContent: `思考和工具（${steps.length} 步）` }),
          ...steps.map(({ kind, text }) => h("p", { className: `step ${kind}`, textContent: text })),
        )
      : null,
    answer ? h("div", { className: "said" }, ...formatted(answer)) : h("p", { className: "empty", textContent: missing }),
    note ? h("p", { className: "note", textContent: note }) : null,
  );
}

/** Replaces only the messages that changed, so that selected text and unfolded thinking stay as they are. */
function showMessages({ title, about, problem, turns }) {
  $("title").textContent = title;
  $("about").textContent = about;
  $("problem").textContent = problem || (turns.length ? "" : "还没有消息。");
  const page = document.documentElement;
  const atEnd = !drawn.length || page.scrollTop + page.clientHeight >= page.scrollHeight - 40;
  const list = $("turns");
  let changed = false;
  for (const [index, turn] of turns.entries()) {
    const next = JSON.stringify(turn);
    if (drawn[index] === next) continue;
    drawn[index] = next;
    changed = true;
    const old = list.children[index];
    const element = turnView(turn, old?.querySelector("details")?.open);
    if (old) old.replaceWith(element);
    else list.append(element);
  }
  // The latest message is what matters most, unless someone is reading further up.
  if (changed && atEnd) page.scrollTop = page.scrollHeight;
}

/** Shows the messages of a conversation, or the list if there is none. */
function show(row) {
  const last = reading;
  if (last === null) listTop = document.documentElement.scrollTop;
  reading = row;
  drawn = [];
  $("turns").replaceChildren();
  for (const id of ["title", "about", "problem"]) $(id).textContent = "";
  arrange();
  if (row === null) document.documentElement.scrollTop = listTop;
  // The button that was pressed is no longer there.
  $(row === null ? `${last} read` : "back")?.focus({ preventScroll: true });
  refresh();
}

function arrange() {
  $("reader").hidden = reading === null;
  $("bots").hidden = document.querySelector("header").hidden = reading !== null;
  $("plan").hidden = reading !== null || !data?.plan;
}

function ask({ question, detail }, label, danger) {
  $("question").textContent = question;
  $("detail").textContent = detail;
  $("ok").textContent = label;
  $("ok").className = danger ? "danger" : "main";
  const dialog = $("confirm");
  // Escape leaves the last value in place.
  dialog.returnValue = "cancel";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true }));
}

async function perform(row, action) {
  if (working) return;
  let { confirm } = action;
  if (confirm && !(await ask(confirm, action.label, action.id === "delete"))) return;
  working = true;
  say(`正在处理：${action.label}…`);
  render();
  try {
    let result = await call("/api/act", { row, action: action.id, confirm });
    // Something changed meanwhile, so there is more to agree to.
    if (result.body.confirm) {
      confirm = result.body.confirm;
      if (!(await ask(confirm, action.label, action.id === "delete"))) return say("");
      result = await call("/api/act", { row, action: action.id, confirm });
    }
    say(result.body.message ?? "状态又变了，请再试一次。", result.status !== 200);
  } catch {
    say("没有收到结果。请看看最新的列表。", true);
  } finally {
    working = false;
    await refresh();
  }
}

function buttons({ row, actions }) {
  return h(
    "div",
    { className: "buttons" },
    ...actions.map((action) =>
      h("button", {
        id: `${row} ${action.id}`,
        className: action.main ? "main" : action.id === "delete" ? "quiet danger" : "quiet",
        textContent: action.label,
        title: action.hint,
        disabled: working || !$("offline").hidden,
        onclick: () => perform(row, action),
      }),
    ),
  );
}

const usageOf = ({ usage }) => (usage ? ` · ${usage}` : "");
const usageView = (item) => h("span", { id: `${item.row} usage`, className: "usage", textContent: usageOf(item) });

/** These numbers change all the time, so they are updated without redrawing the buttons around them. */
function showUsage() {
  const sessions = data.bots.flatMap((bot) => bot.chats.flatMap(({ current, past }) => (current ? [current, ...past] : past)));
  for (const item of [...data.bots, ...sessions]) {
    const element = $(`${item.row} usage`);
    if (element) element.textContent = usageOf(item);
  }
}

function sessionView(session, current) {
  return h(
    "li",
    { className: `session${current ? " current" : ""}${session.busy ? " busy" : ""}` },
    h(
      "div",
      { className: "what" },
      session.readable
        ? h("button", {
            id: `${session.row} read`,
            className: "title",
            textContent: session.title,
            title: "查看收到和发出的消息",
            onclick: () => {
              history.pushState({ reading: session.row }, "");
              show(session.row);
            },
          })
        : h("span", { className: "title", textContent: session.title }),
      h("span", { className: "meta", textContent: [session.busy ? session.status : "", session.time].filter(Boolean).join(" · ") }, usageView(session)),
    ),
    buttons(session),
  );
}

function chatView(bot, chat) {
  const id = `${bot.row} chat ${chat.key}`;
  const all = expanded.has(id) || chat.past.length <= SHOWN + 1;
  const past = all ? chat.past : chat.past.slice(0, SHOWN);
  return h(
    "section",
    { className: "chat" },
    h(
      "div",
      { className: "chat-head" },
      h(
        "div",
        {},
        h("h3", { textContent: `聊天：${chat.name}` }),
        chat.model || chat.fast
          ? h(
              "p",
              { className: "meta" },
              chat.model ? `模型：${chat.model}${chat.fast ? " · " : ""}` : null,
              chat.fast ? h("span", { className: `fast${chat.fast.works ? "" : " idle"}`, textContent: chat.fast.text }) : null,
            )
          : null,
      ),
      buttons(chat),
    ),
    h("h4", { textContent: "当前对话" }),
    chat.current ? h("ul", {}, sessionView(chat.current, true)) : h("p", { className: "empty", textContent: data.noCurrent }),
    past.length ? h("h4", { textContent: "以前的对话" }) : null,
    past.length ? h("ul", {}, ...past.map((session) => sessionView(session, false))) : null,
    all
      ? null
      : h("button", {
          id: `${id} more`,
          className: "quiet more",
          textContent: `显示全部 ${chat.past.length} 段`,
          onclick: () => {
            expanded.add(id);
            render();
          },
        }),
  );
}

function botView(bot) {
  return h(
    "article",
    {},
    h(
      "div",
      { className: "bot" },
      h(
        "div",
        {},
        h("h2", { textContent: bot.username ?? bot.name }),
        h("p", { className: `state ${bot.state}`, textContent: bot.status }, usageView(bot)),
        h("p", { className: "meta", textContent: `Telegram bot，在这台电脑上的名称是 ${bot.name}` }),
      ),
      buttons(bot),
    ),
    ...(bot.chats.length
      ? bot.chats.map((chat) => chatView(bot, chat))
      : [h("p", { className: "empty", textContent: "还没有对话。在 Telegram 里给它发一条消息吧。" })]),
  );
}

let shownPlan = "";
/** Apart from the list, because the time that is left changes every minute. */
function showPlan(plan) {
  const next = JSON.stringify(plan);
  if (next === shownPlan) return;
  shownPlan = next;
  arrange();
  if (!plan) return;
  $("plan-title").textContent = plan.title;
  $("plan-note").textContent = plan.note;
  $("meters").replaceChildren(
    ...plan.meters.map(({ name, used, percent, level, note }) => {
      const fill = h("span");
      fill.style.width = `${Math.min(100, percent ?? 0)}%`;
      return h(
        "li",
        { className: level },
        h("span", { className: "limit", textContent: name }),
        // The number next to it says the same.
        percent === null ? null : h("span", { className: "track", ariaHidden: "true" }, fill),
        h("span", { className: "used", textContent: used }),
        h("span", { className: "meta", textContent: note }),
      );
    }),
  );
}

/** Redraws only when something changed, so that buttons stay put under the pointer. */
function render() {
  if (!data) return;
  showPlan(data.plan);
  const next = JSON.stringify([data, working, $("offline").hidden, [...expanded]], (key, value) => (key === "usage" || key === "plan" ? undefined : value));
  if (next === shown) return showUsage();
  shown = next;
  const focused = document.activeElement?.id;
  $("bots").replaceChildren(
    ...(data.bots.length ? data.bots.map(botView) : [h("p", { className: "empty", textContent: "还没有 bot。请在终端运行 bun run setup。" })]),
  );
  if (focused) $(focused)?.focus();
}

async function poll() {
  if (!document.hidden && !working) await refresh();
  setTimeout(poll, 1500);
}
document.addEventListener("visibilitychange", () => !document.hidden && !working && refresh());
history.scrollRestoration = "manual";
addEventListener("popstate", (event) => show(event.state?.reading ?? null));
$("back").onclick = () => history.back();
arrange();
poll();
