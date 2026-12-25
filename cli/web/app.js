// Titles and names come from chats, so everything is added as text, never as HTML.
const $ = (id) => document.getElementById(id);
const SHOWN = 5;

// Kept for reloads of this tab, and taken out of the address so it does not stay in the history.
if (location.hash.length > 1) {
  sessionStorage.setItem("secret", location.hash.slice(1));
  history.replaceState(null, "", "/");
}
const secret = sessionStorage.getItem("secret") ?? "";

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
  try {
    const { status, body } = await call("/api/bots");
    if (status === 401) return offline("这个页面的链接已失效。请在终端控制台按 w，或运行 bun run web，重新打开。");
    if (status !== 200) return say(body.message, true);
    data = body;
    offline("");
  } catch {
    offline("网页版已关闭，bot 不受影响。要继续使用，请在终端控制台按 w，或运行 bun run web。");
  }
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

function sessionView(session, current) {
  return h(
    "li",
    { className: `session${current ? " current" : ""}${session.busy ? " busy" : ""}` },
    h(
      "div",
      { className: "what" },
      h("span", { className: "title", textContent: session.title, title: session.title }),
      h("span", { className: "meta", textContent: [session.busy ? session.status : "", session.time].filter(Boolean).join(" · ") }),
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
        h("p", { className: `state ${bot.state}`, textContent: bot.status }),
        h("p", { className: "meta", textContent: `Telegram bot，在这台电脑上的名称是 ${bot.name}` }),
      ),
      buttons(bot),
    ),
    ...(bot.chats.length
      ? bot.chats.map((chat) => chatView(bot, chat))
      : [h("p", { className: "empty", textContent: "还没有对话。在 Telegram 里给它发一条消息吧。" })]),
  );
}

/** Redraws only when something changed, so that buttons stay put under the pointer. */
function render() {
  if (!data) return;
  const next = JSON.stringify([data, working, $("offline").hidden, [...expanded]]);
  if (next === shown) return;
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
poll();
