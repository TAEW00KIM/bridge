// Tries the Mac app against a second Mac that is made up: registering, switching, a decision that needs a touch, a
// Mac that goes away and comes back, and a restart of the app. Nothing of the real Bridge is used.
//
//   npm run build && npx tsx scripts/try-macs.ts [folder for screenshots]
//
// The second Mac is a real server of this repository behind https, to which every connection seems to come from
// another device (server/device-kit.ts). The app is the real one with a profile of its own: own data, port and lock,
// Chromium's mock Keychain, and a tailnet that is written down instead of asked for.

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shots = process.argv[2] ? path.resolve(process.argv[2]) : "";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-try-macs-"));
const home = path.join(root, "home");
const PORT = 4293;
const CDP = 9393;
fs.mkdirSync(home, { recursive: true });
process.chdir(repo);
Object.assign(process.env, {
  HOME: home,
  BRIDGE_DATA_DIR: path.join(root, "work-data"),
  BRIDGE_HISTORY_INJECT: "off",
  BRIDGE_CLI_UPDATE: "0",
  BRIDGE_REMOTE: "1",
  CLAUDE_BIN: "/usr/bin/false",
  CODEX_BIN: "/usr/bin/false",
});

const { startBridge, HERE, HOST, MAC2 } = await import("../server/device-kit.js");
const { updateSettings } = await import("../server/settings.js");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, look: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await look().catch(() => null);
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await wait(250);
  }
}
const step = (text: string) => console.log(`ok  ${text}`);

/* ---------- the other Mac ---------- */

const pem = path.join(root, "work");
execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${HOST.dnsName}`, "-keyout", `${pem}.key`, "-out", `${pem}.crt`], { stdio: "ignore" });
const cert = fs.readFileSync(`${pem}.crt`);
const spki = crypto.createHash("sha256").update(new crypto.X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");

const work = await startBridge(path.join(root, "work.sqlite"), { secure: true });
updateSettings({ macs: { name: "작업실" } });
const project = work.db.createProject({ name: "site", cwd: home, group_name: "개발" } as never);
const thread = work.db.createThread({ project_id: project.id, title: "배포 스크립트 정리" } as never);
const inner = await work.portFor(MAC2);
const open = new Set<net.Socket>();
const front = tls.createServer({ key: fs.readFileSync(`${pem}.key`), cert }, (s) => {
  const to = net.connect(inner, "127.0.0.1");
  for (const x of [s, to]) {
    open.add(x);
    x.on("error", () => {});
    x.on("close", () => {
      open.delete(x);
      s.destroy();
      to.destroy();
    });
  }
  s.pipe(to).pipe(s);
});
const listen = (port = 0) => new Promise<number>((r) => front.listen(port, "127.0.0.1", () => r((front.address() as net.AddressInfo).port)));
const tlsPort = await listen();
const goAway = () => new Promise<void>((r) => {
  front.close(() => r());
  for (const s of open) s.destroy();
});

/* ---------- the app ---------- */

const appDir = path.join(root, "app");
fs.mkdirSync(appDir);
for (const f of fs.readdirSync(path.join(repo, "electron")).filter((f) => /\.(cjs|html)$/.test(f))) fs.copyFileSync(path.join(repo, "electron", f), path.join(appDir, f));
const peer = (name: string, online: boolean) => ({ DNSName: `${name}.tail00000.ts.net.`, OS: "macOS", Online: online });
fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ name: "bridge-try", version: "0.0.1", main: "main.cjs" }));
fs.writeFileSync(path.join(appDir, "app-config.json"), JSON.stringify({ profile: "try", port: PORT, appRoot: repo, nodeBin: process.execPath, version: "99.0.0", tailnet: { BackendState: "Running", Self: { DNSName: "here.tail00000.ts.net.", TailscaleIPs: ["100.64.0.9"] }, Peer: { a: peer("mac", true), b: peer("attic", false) } } }));

let app: ChildProcess | null = null;
const log = path.join(root, "app.log");
function startApp(touch: "yes" | "no") {
  const fd = fs.openSync(log, "a");
  app = spawn(
    path.join(repo, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
    [
      appDir,
      `--user-data-dir=${path.join(root, "user-data")}`,
      "--use-mock-keychain",
      `--remote-debugging-port=${CDP}`,
      `--host-resolver-rules=MAP ${HOST.dnsName}:4174 127.0.0.1:${tlsPort}`,
      `--ignore-certificate-errors-spki-list=${spki}`,
      "--lang=ko",
    ],
    { cwd: root, env: { ...process.env, BRIDGE_DATA_DIR: path.join(root, "this-data"), BRIDGE_REMOTE: "0", BRIDGE_TRUST_LOCAL: "1", BRIDGE_TEST_TOUCH: touch, PORT: String(PORT) }, stdio: ["ignore", fd, fd] }
  );
  fs.closeSync(fd);
}
async function stopApp() {
  const a = app;
  app = null;
  if (!a || a.exitCode !== null) return;
  const ended = new Promise((r) => a.once("exit", r));
  a.kill("SIGTERM");
  await Promise.race([ended, wait(8_000).then(() => a.kill("SIGKILL"))]);
}

/** One page of the app, over Chromium's debugging port. */
class Page {
  private seq = 0;
  private wants = new Map<number, (m: { result?: any; error?: { message: string } }) => void>();
  private constructor(private ws: WebSocket) {
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      this.wants.get(m.id)?.(m);
      this.wants.delete(m.id);
    };
  }
  static find = (match: (url: string) => boolean) =>
    until("a page", async () => {
      const list = (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()) as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
      const t = list.find((x) => x.type === "page" && match(x.url));
      if (!t) return null;
      const ws = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
      return new Page(ws);
    });
  async send(method: string, params: object = {}): Promise<any> {
    const id = ++this.seq;
    const m = await new Promise<{ result?: any; error?: { message: string } }>((r) => {
      this.wants.set(id, r);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
    if (m.error) throw new Error(m.error.message);
    return m.result;
  }
  async js<T = any>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  has = (text: string) => until(`"${text}" on the page`, () => this.js<boolean>(`document.body.innerText.includes(${JSON.stringify(text)})`));
  click = (selector: string, text = "") =>
    until(`${selector} ${text}`, () =>
      this.js<boolean>(`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.innerText.includes(${JSON.stringify(text)})); e?.click(); return Boolean(e); })()`)
    );
  async shot(name: string) {
    if (!shots) return;
    await wait(400);
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(shots, { recursive: true });
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, "base64"));
  }
}
const isWork = (url: string) => url.startsWith(`https://${HOST.dnsName}`);
const isThis = (url: string) => url.startsWith(`http://127.0.0.1:${PORT}`);
const isStatus = (url: string) => url.startsWith("file:");

let failed: unknown = null;
try {
  startApp("no");
  let here = await Page.find(isThis);
  await until("the app's page", () => here.js("Boolean(document.querySelector('.sidebar-top'))"));
  await here.js(`fetch("/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ macs: { name: "맥북", others: [{ name: "작업실", url: "https://${HOST.dnsName}" }, { name: "다락방", url: "https://attic.tail00000.ts.net" }] } }) })`);
  await here.js("window.bridgeDesktop.macs.reload().then(() => location.reload())");
  await here.click(".mac-pick-btn", "맥북");
  await here.has("등록 필요");
  await here.shot("mac-01-picker");
  step("the list shows both Macs, one not registered");

  await here.click(".mac-menu button", "작업실");
  let there = await Page.find(isWork);
  await there.has("이 기기를 등록해 주세요");
  await there.shot("mac-02-register");
  const code = (await there.js<string>("document.getElementById('code').innerText")).replace(/\D/g, "");
  const { requests } = (await work.ask(HERE, "GET", "/api/devices")).json;
  assert.equal(requests.length, 1);
  assert.equal(requests[0].code, code, "the same number on both Macs");
  assert.equal((await work.ask(HERE, "POST", `/api/devices/requests/${requests[0].id}/allow`, { body: { code } })).status, 200);
  await there.has("배포 스크립트 정리");
  await there.shot("mac-03-other-mac");
  step("registered with the number, and the other Mac's own page is there");

  assert.equal(await there.js("Boolean(document.cookie)"), false, "no page can read the key");
  assert.deepEqual(await there.js("Object.keys(window.bridgeDesktop).sort()"), ["isElectron", "macs", "otherMac"]);
  assert.equal(await there.js(`window.bridgeDesktop.macs.list().then((s) => JSON.stringify(s).includes("ts.net"))`), false, "no addresses for the other Mac's page");
  const files = execFileSync("/usr/bin/find", [path.join(root, "user-data"), "-type", "f"], { encoding: "utf8" }).trim().split("\n");
  const secretHash = (work.db as any).devices.db.prepare("SELECT hash FROM remote_device_secrets").get().hash as string;
  let sealed = false;
  for (const f of files) {
    const text = fs.readFileSync(f, "latin1");
    if (f.endsWith("mac-keys.json")) sealed = true;
    for (const m of text.match(/[A-Za-z0-9_-]{43}/g) ?? []) assert.notEqual(crypto.createHash("sha256").update(m).digest("hex"), secretHash, `the key is readable in ${f}`);
  }
  assert.ok(sealed, "the key is kept");
  step(`the key is in none of ${files.length} files in the clear, and out of reach for the page`);

  const mode = () => work.db.getThread(thread.id)!.claude_perm_mode;
  const before = mode();
  const patch = (body: object) => there.js(`fetch("/api/threads/${thread.id}", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: ${JSON.stringify(JSON.stringify(body))} }).then(async (r) => ({ status: r.status, body: await r.json() }))`);
  const refused = await patch({ claude_perm_mode: "bypassPermissions" });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /지문/);
  assert.equal(mode(), before);
  assert.equal((await patch({ title: "배포 스크립트 정리 (2)" })).status, 200, "other changes need none");
  assert.equal(await there.js(`fetch("/%61pi/threads/${thread.id}", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: '{"claude_perm_mode":"plan"}' }).then((r) => r.status)`), 403, "the same address written another way");
  assert.equal(mode(), before);
  step("without a touch the permission mode of the other Mac stays as it is");

  const reached = await there.js(`(async () => {
    const out = {};
    for (const url of ["http://127.0.0.1:${PORT}/api/health", "http://localhost:${PORT}/api/health"]) out[url] = await fetch(url, { mode: "no-cors" }).then(() => "reached", () => "blocked");
    const f = document.createElement("iframe");
    f.src = "http://127.0.0.1:${PORT}/";
    document.body.append(f);
    await new Promise((r) => setTimeout(r, 1500));
    let open = false;
    try { open = f.contentDocument === null; } catch { open = true; }
    out.frames = window.length;
    f.remove();
    out.clipboard = await navigator.clipboard.readText().then(() => "read", () => "refused");
    return out;
  })()`);
  assert.deepEqual([reached[`http://127.0.0.1:${PORT}/api/health`], reached[`http://localhost:${PORT}/api/health`], reached.clipboard], ["blocked", "blocked", "refused"]);
  const inside = (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()) as Array<{ type: string; url: string }>;
  assert.ok(!inside.some((t) => t.type === "iframe" && t.url.startsWith(`http://127.0.0.1:${PORT}`)));
  step("the other Mac's page reaches neither this Mac's Bridge nor its clipboard");

  await there.js("localStorage.setItem('try-draft', '쓰다 만 글')");
  await wait(5_500);
  await goAway();
  await there.js("location.reload()").catch(() => {});
  let status = await Page.find(isStatus);
  await status.has("답하지 않습니다");
  await status.shot("mac-04-no-answer");
  step("a Mac that stops answering is named, with a way back");
  await listen(tlsPort);
  there = await Page.find(isWork);
  await there.has("배포 스크립트 정리");
  step("it comes back by itself");

  here = await Page.find(isThis);
  await here.js("window.bridgeDesktop.macs.list().then((s) => window.bridgeDesktop.macs.open(s.macs[1].id))");
  status = await Page.find(isStatus);
  await status.has("꺼져 있습니다");
  await status.shot("mac-05-off");
  step("a Mac that is off is said to be off");

  await here.js(`window.dispatchEvent(new CustomEvent("bridge:open-settings", { detail: { tab: "devices" } }))`);
  await here.has("다른 맥 추가");
  await here.has("(이 앱은 99.0.0)");
  await here.shot("mac-06-settings");
  step("the settings say how each Mac is, and that its version is another one");

  await stopApp();
  startApp("yes");
  there = await Page.find(isWork);
  await there.has("배포 스크립트 정리");
  assert.equal(await there.js("localStorage.getItem('try-draft')"), "쓰다 만 글");
  assert.equal((await work.ask(HERE, "GET", "/api/devices")).json.requests.length, 0);
  step("after a restart of the app its window is back, registered, with what the page had kept");
  assert.equal((await patch({ claude_perm_mode: "plan" })).status, 200);
  assert.equal(mode(), "plan");
  step("with a touch the permission mode changes");

  const device = (await work.ask(HERE, "GET", "/api/devices")).json.devices[0];
  await work.ask(HERE, "DELETE", `/api/devices/${device.id}`);
  await there.js("location.reload()").catch(() => {});
  there = await Page.find(isWork);
  await there.has("이 기기를 등록해 주세요");
  step("removed on the other Mac, it has to register again");
} catch (err) {
  failed = err;
  console.error(err);
  console.error(fs.readFileSync(log, "utf8").split("\n").slice(-25).join("\n"));
  for (const f of fs.existsSync(path.join(home, "Library/Logs")) ? execFileSync("/usr/bin/find", [path.join(home, "Library/Logs"), "-type", "f"], { encoding: "utf8" }).trim().split("\n").filter(Boolean) : []) {
    console.error(fs.readFileSync(f, "utf8").split("\n").slice(-15).join("\n"));
  }
}
await stopApp();
await goAway().catch(() => {});
await work.stop();
fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(failed ? 1 : 0);
