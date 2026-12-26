// The only page a device sees before it is registered: a number to compare with the one in Bridge on the Mac.
// It loads nothing else, so nothing else has to be open to unregistered devices.
import crypto from "node:crypto";

const TEXT = {
  ko: {
    title: "이 기기를 등록해 주세요",
    how: "맥의 Bridge에 같은 번호가 보이면 허용을 누릅니다.",
    howTerminal: "그 맥의 관리자 계정 터미널에서 아래 명령을 실행합니다.",
    name: "맥에 보이는 이름",
    left: "남은 시간",
    asking: "번호를 받는 중입니다.",
    expired: "번호가 만료되었습니다.",
    again: "새 번호 받기",
    refused: "맥에서 거절했습니다.",
    blocked: "지금은 번호를 받을 수 없습니다. {time} 이후에 다시 시도해 주세요.",
    offline: "맥에 연결할 수 없습니다. 연결되면 이어집니다.",
    done: "등록되었습니다. Bridge를 엽니다.",
    cookies: "등록되었지만 이 브라우저가 쿠키를 저장하지 않아 열 수 없습니다. 쿠키를 허용한 뒤 다시 열어 주세요.",
  },
  en: {
    title: "Register this device",
    how: "When Bridge on your Mac shows the same number, click Allow there.",
    howTerminal: "Run this command in the terminal of an administrator account on that Mac.",
    name: "Name shown on the Mac",
    left: "Time left",
    asking: "Getting a number.",
    expired: "The number has expired.",
    again: "Get a new number",
    refused: "This was refused on the Mac.",
    blocked: "No number can be given right now. Try again after {time}.",
    offline: "Cannot reach your Mac. This continues when it answers.",
    done: "Registered. Opening Bridge.",
    cookies: "Registered, but this browser does not keep cookies, so Bridge cannot open. Allow cookies and open it again.",
  },
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

const STYLE = `
:root { color-scheme: light dark; --bg: #faf9f5; --fg: #2b2923; --dim: #6f6a5d; --line: #d9d5c8; }
@media (prefers-color-scheme: dark) { :root { --bg: #242320; --fg: #ece9e0; --dim: #a8a396; --line: #45423b; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100dvh; background: var(--bg); color: var(--fg); font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif; word-break: keep-all; overflow-wrap: anywhere; -webkit-text-size-adjust: 100%; }
main { max-width: 520px; margin: 0 auto; padding: calc(env(safe-area-inset-top) + 15vh) 24px calc(env(safe-area-inset-bottom) + 32px); }
h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.35; font-weight: 650; }
p { margin: 0; color: var(--dim); }
#code { margin: 36px 0; font-size: clamp(48px, 16vw, 72px); line-height: 1.1; font-weight: 600; font-variant-numeric: tabular-nums; letter-spacing: 0.02em; white-space: nowrap; }
#code:empty { display: none; }
dl { margin: 36px 0 0; border-top: 1px solid var(--line); }
dl div { display: flex; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid var(--line); }
dt { color: var(--dim); }
dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
#command { margin: -12px 0 0; color: var(--fg); font: 14px/1.6 ui-monospace, Menlo, monospace; word-break: normal; -webkit-user-select: all; user-select: all; }
#note { margin-top: 20px; }
#note:empty { display: none; }
button { margin-top: 20px; min-height: 44px; padding: 0 18px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--fg); font: inherit; cursor: pointer; }
[hidden] { display: none !important; }
`;

const SCRIPT = `
const el = (id) => document.getElementById(id);
const URL_ = "/api/device-registration";
let until = 0, timer = 0, stopped = false;
async function call(method) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 15000);
  try {
    const res = await fetch(URL_, { method, headers: { "Content-Type": "application/json" }, cache: "no-store", signal: ac.signal });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally { clearTimeout(t); }
}
function show(note, code, again) {
  el("note").textContent = note || "";
  el("code").textContent = code ? code.slice(0, 3) + " " + code.slice(3) : "";
  el("time").hidden = !code;
  const command = el("command");
  if (command) { command.hidden = !code; command.textContent = code ? command.dataset.command + " " + code : ""; }
  el("again").hidden = !again;
}
function end(note, again) { stopped = true; until = 0; show(note, "", again); }
function clock() {
  if (!until) return;
  const s = Math.max(0, Math.round((until - Date.now()) / 1000));
  el("left").textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}
function open_() {
  // Without cookies the page would come back for ever.
  let before = 0;
  try { before = Number(sessionStorage.getItem("registered") || 0); sessionStorage.setItem("registered", String(Date.now())); } catch {}
  if (Date.now() - before < 60000) return end(T.cookies, false);
  end(T.done, false);
  location.reload();
}
async function ask() {
  stopped = false;
  show(T.asking);
  try {
    const { status, body } = await call("POST");
    if (body.state === "registered") return open_();
    if (status === 429) return end(T.blocked.replace("{time}", new Date(Date.now() + body.retryInMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })), true);
    if (!body.code) throw new Error();
    until = Date.now() + body.expiresInMs;
    show("", body.code);
    clock();
    next();
  } catch {
    show(T.offline);
    timer = setTimeout(ask, 3000);
  }
}
function next() { clearTimeout(timer); timer = setTimeout(poll, 2000); }
async function poll() {
  if (stopped) return;
  try {
    const { body } = await call("GET");
    if (stopped) return;
    if (body.state === "registered") return open_();
    if (body.state === "refused") return end(T.refused, true);
    if (body.state === "none") return end(T.expired, true);
    el("note").textContent = "";
  } catch { el("note").textContent = T.offline; }
  next();
}
el("again").addEventListener("click", ask);
setInterval(clock, 500);
document.addEventListener("visibilitychange", () => { if (!document.hidden && !stopped && until) { clearTimeout(timer); poll(); } });
ask();
`;

/** `command`: what to run on a Mac without a window. `name`: how the device is listed on the Mac, so the user finds it there. */
export function devicePage(name: string, acceptLanguage: string | undefined, command: string | null = null): { html: string; csp: string } {
  const lang = /^\s*ko\b/i.test(acceptLanguage ?? "") ? "ko" : "en";
  const t = TEXT[lang];
  const nonce = crypto.randomBytes(16).toString("base64");
  const html = `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Bridge</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<h1>${t.title}</h1>
<p>${command ? t.howTerminal : t.how}</p>
<div id="code" aria-live="polite"></div>
${command ? `<p id="command" hidden data-command="${escapeHtml(command)}"></p>` : ""}
<dl>
<div><dt>${t.name}</dt><dd>${escapeHtml(name)}</dd></div>
<div id="time" hidden><dt>${t.left}</dt><dd id="left"></dd></div>
</dl>
<p id="note" role="status"></p>
<button id="again" type="button" hidden>${t.again}</button>
</main>
<script nonce="${nonce}">const T = ${JSON.stringify(t)};${SCRIPT}</script>
</body>
</html>`;
  const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
  return { html, csp };
}
