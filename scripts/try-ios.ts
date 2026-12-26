// A made-up Bridge for the iPhone app and for measuring: a real server of this repository with invented
// conversations, to which every connection seems to come from a phone (server/device-kit.ts). Nothing of the real
// Bridge is used.
//
//   npm run build:server && npx tsx scripts/try-ios.ts [port, default 4391]
//
// Port: the phone's side. Port + 1: a switchboard for tests, on this Mac only:
//   GET  /state             open requests to register, sessions by name, number of connections, bytes sent
//   POST /allow             allows the newest request to register, as the window on the Mac would
//   POST /cut?ms=3000       drops every connection and refuses new ones for that long
//   POST /send?to=<name>    body: a message, as if written on the Mac
//   POST /queue?to=<name>   body: a message that waits for the end of the run
//   POST /interrupted?to=<name>  work of that session was cut off
//   POST /scene             sessions that ask, work and end, for pictures
//   POST /remove            ends the phone's registration

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.argv[2] || 4391);
if (PORT >= 4170 && PORT <= 4180) throw new Error("that is where the real Bridge lives");
// Under the home folder: file previews are refused elsewhere.
const base = path.join(os.homedir(), "Library/Caches");
const root = fs.mkdtempSync(path.join(base, "bridge-try-ios-"));
const home = path.join(root, "home");
const work = path.join(home, "Projects", "shop");
fs.mkdirSync(path.join(work, "src/cart"), { recursive: true });
fs.mkdirSync(path.join(work, "docs"), { recursive: true });
fs.writeFileSync(path.join(work, "src/cart/total.ts"), "import { shipping } from './shipping';\n\nexport function total(items: Item[], coupon?: Coupon): number {\n  const sum = items.reduce((a, i) => a + i.price * i.count, 0);\n  return Math.round(sum - (coupon?.off ?? 0)) + shipping(sum);\n}\n");
fs.writeFileSync(path.join(work, "docs/refund.md"), "# 부분 환불\n\n배송비는 **상품 금액에 맞춰** 나눠 돌려줍니다.\n\n- 쿠폰은 돌려주지 않습니다\n- 반올림은 마지막에 한 번만 합니다\n");
// A repository with a change that is not committed.
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: work, stdio: "ignore" });
git("init", "-b", "feature/coupon");
git("add", "-A");
git("commit", "--no-verify", "-m", "시작");
fs.writeFileSync(path.join(work, "src/cart/total.ts"), "import { shipping } from './shipping';\n\nconst freeOver = 50_000;\n\nexport function total(items: Item[], coupon?: Coupon): number {\n  const sum = items.reduce((a, i) => a + i.price * i.count, 0);\n  const off = coupon?.off ?? 0;\n  return Math.round(sum - off) + (sum >= freeOver ? 0 : shipping(sum));\n}\n");
fs.writeFileSync(path.join(work, "src/cart/shipping.ts"), "export const shipping = (sum: number) => (sum > 0 ? 3000 : 0);\n");
process.chdir(repo);
const textFile = path.join(root, "answer.md");
Object.assign(process.env, {
  HOME: home,
  PORT: String(PORT),
  BRIDGE_DATA_DIR: path.join(root, "data"),
  BRIDGE_HISTORY_INJECT: "off",
  BRIDGE_CLI_UPDATE: "0",
  CLAUDE_BIN: path.join(repo, "server/fixtures/fake-claude.mjs"),
  FAKE_CLAUDE_COMMANDS: "1",
  FAKE_CLAUDE_TEXT: textFile,
  FAKE_CLAUDE_SCENE: path.join(root, "scene.json"),
  CODEX_BIN: "/usr/bin/false",
});

/** What is written to which session, and what the made-up CLI does then. */
const SCENE: Array<[string, string, string]> = [
  ["배송비 계산 시험 고치기", "시험이 통과하면 올려 주세요.", "허용 물어봐: npm test -- --run shipping && git push origin main"],
  ["환불 규칙 문서", "부분 환불 규칙까지 정리해 주세요.", "질문해: 부분 환불일 때 처음 낸 배송비를 돌려줄까요? | 돌려주지 않음 | 상품 금액에 맞춰 나눠 돌려줌 | 전액 돌려줌"],
  ["상품 목록 첫 화면 빠르게", "첫 화면에서 무엇이 가장 오래 걸리는지 재 주세요.", "도구: 900000 | npm run measure -- --page list --runs 20"],
  ["검색 색인 다시 만들기", "색인을 새로 만들고 결과를 비교해 주세요.", "도구: 900000 | node scripts/reindex.js --all"],
  ["겨울 여행 글 다듬기", "제목을 다시 지어 주세요.", "답하기: 제목은 눈 오는 날의 기차로 바꿨고, 첫 문단에서 겹치던 날씨 이야기를 덜어 냈습니다."],
];
/** Written by the app itself while it is filmed (-tryPlay). */
const FILMED = [["본문 간격도 맞춰 주세요.", "답하기: 본문 줄 간격을 1.6으로 맞추고, 제목 아래 여백을 8에서 14로 넓혔습니다. 글 스물네 편을 열어 보니 줄이 넘치는 곳은 없었습니다. 천천히: 1500"]];
fs.writeFileSync(path.join(root, "scene.json"), JSON.stringify(Object.fromEntries([...SCENE.map(([, said, does]) => [said, does]), ...FILMED])));

/** In place of the relay on the other Mac, and of Apple behind it: what Bridge asks for comes up on the simulator. */
const relayed: Array<{ kind: string; threadId?: string }> = [];
const SAID: Record<string, string> = { waiting: "답을 기다리는 세션이 있습니다", done: "세션이 끝났습니다", failed: "확인할 세션이 있습니다", test: "브릿지 알림이 연결되었습니다" };
const notify = (text: string, id?: string, kind = "waiting") => {
  const note = { aps: { alert: { body: text }, sound: "default", ...(id && { "thread-id": id }) }, ...(id && { threadId: id }), kind };
  execFileSync("xcrun", ["simctl", "push", "booted", "com.twkk0.bridge.phone", "-"], { input: JSON.stringify(note) });
};
const relayKey = "0".repeat(32);
http
  .createServer(async (req, res) => {
    let body = "";
    for await (const d of req) body += d;
    const ask = JSON.parse(body || "{}") as { kind: string; threadId?: string; env?: string };
    const ok = req.url === "/send" && req.headers.authorization === `Bearer ${relayKey}` && ask.env === "sandbox";
    if (ok) relayed.push({ kind: ask.kind, threadId: ask.threadId });
    if (ok) notify(SAID[ask.kind] ?? ask.kind, ask.threadId, ask.kind);
    res.writeHead(ok ? 200 : 400, { "Content-Type": "application/json" }).end(JSON.stringify(ok ? { result: "ok" } : { error: "refused" }));
  })
  .listen(PORT + 2, "127.0.0.1");
// Never the real one of this Mac.
process.env.BRIDGE_PUSH_RELAY_FILE = path.join(root, "push-relay.json");
fs.writeFileSync(process.env.BRIDGE_PUSH_RELAY_FILE, JSON.stringify({ url: `http://127.0.0.1:${PORT + 2}`, key: relayKey }));

const { createApp } = await import("../server/index.js");
const { hostInfo, HERE, PHONE, tailnet } = await import("../server/device-kit.js");
const { clearWhoisCacheForTests, seedWhoisFromStatus } = await import("../server/tailscale.js");
const { serve } = await import("@hono/node-server");
const { getSettings } = await import("../server/settings.js");

/* ---------- invented conversations ---------- */

/** A real PNG of the given size: noise in blocks, so that it neither packs to nothing nor decodes for free. */
function png(w: number, h: number, seed: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let r = seed * 7919 + 1;
  const next = () => (r = (r * 1103515245 + 12345) & 0x7fffffff);
  const tone = [70 + (seed * 37) % 120, 90 + (seed * 53) % 110, 80 + (seed * 71) % 120];
  for (let y = 0; y < h; y++) {
    let at = y * (w * 3 + 1) + 1;
    for (let x = 0; x < w; x++) {
      const n = (next() >> 16) & 15;
      const band = ((x >> 7) + (y >> 7)) % 2 ? 26 : 0;
      for (let k = 0; k < 3; k++) raw[at++] = Math.min(255, tone[k] + band + n + ((y * 40) / h) | 0);
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

const SENTENCES = [
  "장바구니에서 수량을 바꾸면 합계가 한 박자 늦게 바뀌던 문제는 요청이 두 번 나가던 것이 원인이었습니다.",
  "쿠폰을 먼저 적용하고 배송비를 더하는 순서로 고쳤고, 반올림은 마지막에 한 번만 합니다.",
  "품절된 상품은 목록에 남기되 담기 단추를 끄고 재입고 알림을 받게 했습니다.",
  "결제 창을 닫았다가 다시 열 때 주문 번호가 새로 만들어지지 않도록 처음 번호를 그대로 씁니다.",
  "시험은 모두 통과했고, 실제 결제사 응답은 아직 확인하지 못했습니다.",
  "주소를 고칠 때마다 배송비를 다시 묻던 것을 우편번호가 바뀔 때만 묻게 줄였습니다.",
];
const pick = <T,>(list: T[], n: number) => list[((n % list.length) + list.length) % list.length];
const paragraph = (n: number, count = 3) => Array.from({ length: count }, (_, i) => pick(SENTENCES, n + i * 5)).join(" ");

function answer(n: number, image?: string): string {
  const parts = [paragraph(n)];
  if (n % 3 === 0) parts.push(`## 바뀐 곳\n\n- **합계 계산**: \`src/cart/total.ts\`\n- 쿠폰 적용 순서\n  - 배송비는 쿠폰 뒤에 더합니다\n- ${pick(SENTENCES, n + 2)}`);
  if (n % 5 === 0) parts.push("```ts\nexport function total(items: Item[], coupon?: Coupon) {\n  const sum = items.reduce((a, i) => a + i.price * i.count, 0);\n  return Math.round(sum - (coupon?.off ?? 0)) + shipping(sum);\n}\n```");
  if (n % 7 === 0) parts.push("| 화면 | 전 | 후 |\n|---|---:|---:|\n| 장바구니 | 820ms | 140ms |\n| 주문서 | 1,240ms | 310ms |\n| 상품 목록 | 460ms | 390ms |");
  if (n % 4 === 0) parts.push(`1. ${pick(SENTENCES, n + 1)}\n2. ${pick(SENTENCES, n + 3)}\n3. [주문 문서](https://example.com/orders)를 고쳤습니다.`);
  if (image) parts.push(`![화면](${image})`);
  parts.push(paragraph(n + 1, 2));
  return parts.join("\n\n");
}
fs.writeFileSync(textFile, Array.from({ length: 14 }, (_, i) => answer(i * 3 + (i % 2))).join("\n\n"));

const dbPath = path.join(root, "bridge.sqlite");
clearWhoisCacheForTests();
seedWhoisFromStatus(tailnet() as never);
// The window on the Mac is played by the switchboard, over 127.0.0.1 on a third port.
const made = createApp(dbPath, hostInfo(), PORT, { callers: { of: async () => ({ kind: "user", window: true }) as const } });
const { db } = made;
const raw = new DatabaseSync(dbPath);

const now = Date.now();
const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const shop = db.createProject({ name: "쇼핑몰", cwd: work, group_name: "개발" } as never);
for (const [name, about] of [["글 다듬기", "쓴 글을 짧고 분명하게 고칩니다."], ["배포 확인", "올리기 전에 볼 것을 차례로 봅니다."]]) {
  fs.mkdirSync(path.join(home, ".claude/skills", name), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude/skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${about}\n---\n\n${about}\n`);
}
const blogDir = path.join(home, "Projects", "blog");
fs.mkdirSync(blogDir, { recursive: true });
const blog = db.createProject({ name: "블로그", cwd: blogDir, group_name: "생활" } as never);

/** The folders of a real sidebar: five groups, some folders without a session. */
const folder = (name: string, group: string) => {
  const cwd = path.join(home, "Projects", name);
  fs.mkdirSync(cwd, { recursive: true });
  return db.createProject({ name, cwd, group_name: group } as never).id as string;
};
const others = [folder("비서", "Main"), folder("사내 도구", "회사"), folder("견적 보고서", "회사"), folder("가계부", "개발"), folder("알고리즘 과제", "학교")];
for (const [name, group] of [["새 앱 구상", "개발"], ["졸업 논문", "학교"], ["이사 준비", "생활"]]) folder(name, group);

const threads: Record<string, string> = {};
function session(title: string, project: string, minutes: number, extra: Record<string, unknown> = {}): string {
  const t = db.createThread({ project_id: project, title, primary_provider: "claude", primary_model: "opus", ...extra } as never);
  raw.prepare("UPDATE threads SET created_at = ?, updated_at = ? WHERE id = ?").run(at(minutes + 600), at(minutes), t.id);
  threads[title] = t.id;
  return t.id;
}
const TOOLS = ["Read", "Edit", "Bash", "Grep", "mcp__bridge__bridge_get_session"];
const tool = (n: number) => {
  const name = pick(TOOLS, n);
  const summary = { Read: "파일 읽기: src/cart/total.ts", Edit: "파일 수정: src/cart/total.ts", Bash: "Bash: npm test -- --run cart", Grep: "검색: applyCoupon", mcp__bridge__bridge_get_session: "bridge/bridge_get_session" }[name]!;
  return { id: `t${n}-${Math.abs(n * 2654435761) % 1e9}`, name, summary, status: n % 41 === 0 ? "error" : "done" };
};
/** Written in one go at the end: `db` is another connection and must not meet an open transaction. */
const later: Array<() => void> = [];
const insert = raw.prepare(
  `INSERT INTO turns (id, thread_id, role, provider, model, prompt, response, thinking_text, tool_events_json, usage_json, status, round, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', 0, ?)`
);
let seq = 0;
/** One question and its answer, oldest first. */
function exchange(thread: string, minutes: number, prompt: string, response: string, tools = 0, thinking = "") {
  const id = () => `${String(++seq).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const asked = id();
  const answered = id();
  const events = JSON.stringify(Array.from({ length: tools }, (_, i) => tool(seq * 13 + i)));
  later.push(() => insert.run(asked, thread, "user", null, null, prompt, "", "", "[]", null, at(minutes + 0.5)));
  later.push(() => insert.run(answered, thread, "primary", "claude", "opus", "", response, thinking, events, JSON.stringify({ input_tokens: 1200, output_tokens: 640, duration_ms: 48_000 }), at(minutes)));
}
const images = Array.from({ length: 8 }, (_, i) => {
  const file = path.join(work, `shot-${i + 1}.png`);
  fs.writeFileSync(file, png(1206, 2622, i + 1));
  return file;
});
const long = session("쇼핑몰 결제 개편", shop.id, 1);
const EXCHANGES = 1000;
for (let i = 0; i < EXCHANGES; i++) {
  const left = EXCHANGES - 1 - i;
  const image = left < 24 && left % 3 === 1 ? images[(left / 3) | 0] : i % 60 === 0 ? images[i % 8] : undefined;
  const tools = i % 9 === 0 ? 60 + (i % 5) * 30 : i % 5;
  exchange(long, 3 + left * 4, i % 6 === 0 ? `${pick(SENTENCES, i)} 이 부분을 다시 확인해 주세요. ${pick(SENTENCES, i + 2)}` : pick(["다음으로 넘어가 주세요.", "시험도 돌려 주세요.", "주문서 화면도 같은지 봐 주세요.", "고친 곳만 짧게 알려 주세요."], i), answer(i, image), tools, i % 4 === 0 ? paragraph(i, 5) : "");
}
const rest: Array<[string, string, number, string]> = [
  ["배송비 계산 시험 고치기", shop.id, 6, "우편번호가 바뀔 때만 배송비를 다시 묻습니다."],
  ["상품 목록 첫 화면 빠르게", shop.id, 34, "그림을 화면에 보일 때만 받게 해 첫 화면이 390ms로 줄었습니다."],
  ["환불 규칙 문서", shop.id, 58, "부분 환불의 배송비 규칙을 정해야 합니다."],
  ["겨울 여행 글 다듬기", blog.id, 190, "사진 설명을 더하고 문단 순서를 바꿨습니다."],
  ["사이트맵 오류", blog.id, 1500, "주소에 빈칸이 든 글 두 개를 고쳤습니다."],
  ["검색 색인 다시 만들기", shop.id, 1720, "색인을 새로 만들었고 결과가 같은지 확인했습니다."],
  ["글꼴 바꾸기", blog.id, 4400, "본문은 시스템 글꼴로 돌려놓았습니다."],
];
for (const [title, project, minutes, last] of rest) {
  const id = session(title, project, minutes);
  for (let i = 0; i < 6; i++) exchange(id, minutes + (6 - i) * 3, pick(SENTENCES, i + title.length), i === 5 ? last : answer(i + title.length), i * 2);
}
// Everything a day brings that can be tapped.
const daily = session("장바구니 검토", shop.id, 20);
exchange(daily, 40, "합계 계산을 살펴봐 주세요.", "합계 계산은 그대로 두어도 됩니다.", 0, "반올림이 두 번 일어나는지 먼저 봅니다. 쿠폰을 뺀 뒤에 한 번만 반올림하므로 괜찮습니다.");
exchange(
  daily,
  30,
  "고친 곳을 정리해 주세요.",
  [
    "[합계 계산](src/cart/total.ts:4)과 [환불 규칙](docs/refund.md)을 고쳤습니다. 규칙의 바탕은 [공정위 안내](https://example.com/refund)입니다.",
    "```ts\nconst sum = items.filter((i) => i.count > 0 && !i.soldOut).reduce((a, i) => a + i.price * i.count - (i.coupon?.off ?? 0), 0);\nreturn Math.round(sum);\n```",
    "| 화면 | 고치기 전 | 고친 뒤 | 잰 방법 | 비고 |\n|---|---:|---:|---|---|\n| 장바구니 | 820ms | 140ms | 스무 번 재서 가운데 값 | 상품이 서른 개일 때 |\n| 주문서 | 1,240ms | 310ms | 스무 번 재서 가운데 값 | 쿠폰을 두 장 쓸 때 |",
    `![고친 장바구니](${images[2]})`,
    "실제 결제사 응답은 아직 확인하지 못했습니다.",
  ].join("\n\n"),
  12
);
// Written by another session, and the report of one that was started from here: neither is the user's word.
const helped = session("결제사 응답 살피기", others[0], 90);
exchange(helped, 95, "결제사 응답을 살펴 주세요.", "응답 코드를 정리했습니다.");
exchange(helped, 91, "장바구니 쪽에서 물어본 것에 답해 주세요.", "반올림은 한 번만 합니다.");
later.push(() => raw.prepare("UPDATE turns SET source_kind = 'session', source_thread_id = ? WHERE thread_id = ? AND prompt LIKE '장바구니 쪽에서%'").run(daily, helped));
later.push(() => insert.run("90000000-0000-4000-8000-000000000000", daily, "system", null, null, "/expired", "30분 동안 답이 없어 실행하지 않았습니다: git push origin feature/coupon", "", "[]", null, at(20)));

// What it did with another session, as a line below its answer.
later.push(() => raw.prepare("INSERT INTO session_links (id, thread_id, turn_id, action, target_thread_id, target_title, queued, position, queue_id, delivered_at, created_at) SELECT 'link-1', ?, id, 'send', ?, '결제사 응답 살피기', 0, NULL, NULL, NULL, created_at FROM turns WHERE thread_id = ? AND role = 'primary' ORDER BY created_at DESC LIMIT 1").run(daily, helped, daily));

// A card of an agent, with every part that can be touched.
later.push(() =>
  raw.prepare("INSERT INTO turn_surfaces (id, thread_id, turn_id, surface_id, title, kind, fallback_text, nodes_json, state_json, status, created_at, updated_at) SELECT 'surface-1', ?, id, 'deploy', '올리기 전 확인', 'checklist', '', ?, '{}', 'active', created_at, created_at FROM turns WHERE thread_id = ? AND role = 'primary' ORDER BY created_at DESC LIMIT 1").run(
    threads["사이트맵 오류"],
    JSON.stringify([
      { type: "metric", items: [{ label: "시험", value: "128개", delta: "모두 통과" }, { label: "걸린 시간", value: "41초" }] },
      { type: "kv", items: [{ key: "가지", value: "feature/sitemap" }, { key: "바뀐 파일", value: "3개" }] },
      { type: "checklist", items: [{ id: "lint", label: "맞춤법 검사", checked: true }, { id: "look", label: "화면 확인", note: "폰과 맥에서" }] },
      { type: "section", title: "바뀐 줄", collapsed: true, children: [{ type: "diff", file: "src/sitemap.ts", lines: [{ kind: "del", text: "- const depth = 2;" }, { kind: "add", text: "+ const depth = 4;" }] }] },
      { type: "actions", items: [{ id: "go", label: "이대로 올리기", style: "primary", prompt: "답하기: 카드에서 올리기를 골랐습니다" }, { id: "wait", label: "나중에" }] },
    ]),
    threads["사이트맵 오류"]
  )
);

// The list has to be as long as a real one.
for (let i = 0; i < 120; i++) {
  const id = session(`지난 작업 ${i + 1}`, i % 2 ? others[((i / 2) | 0) % others.length] : blog.id, 6000 + i * 300);
  if (i > 16) raw.prepare("UPDATE threads SET archived = 1 WHERE id = ?").run(id);
  exchange(id, 6000 + i * 300, pick(SENTENCES, i), pick(SENTENCES, i + 1));
}
for (const [title, id] of Object.entries(threads)) if (title === "상품 목록 첫 화면 빠르게") raw.prepare("UPDATE threads SET parent_thread_id = ? WHERE id = ?").run(long, id);

raw.exec("BEGIN");
for (const write of later) write();
raw.exec("COMMIT");

/* ---------- the phone's side ---------- */

const sockets = new Set<net.Socket>();
let closedUntil = 0;
/** Sent to the phone, all connections together. */
let bytesOut = 0;
const counters = new Set<() => void>();
/** There are no subscriptions here: what the Mac would say about them. */
const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();
const usage: Record<string, unknown> = {
  claude: { status: "ok", fiveHour: { remainingPct: 58.6, resetsAt: hours(2) }, weekly: { remainingPct: 21, resetsAt: hours(70) }, fetchedAt: hours(-0.05) },
  agy: { status: "ok", fiveHour: null, weekly: { remainingPct: 8.2, resetsAt: hours(100) }, fetchedAt: hours(-3) },
};
/** What the Mac makes of the words of the user, without asking a model. A server that does not know this answers itself. */
const DRAFT = {
  draft: {
    name: "열린 이슈 정리", role: "열린 이슈를 모아 짧게 정리한다.\n- 고치거나 답글을 달지 않는다.", project_id: shop.id, provider: "claude", model: "opus", effort: "medium", claude_perm_mode: "dontAsk",
    schedules: [{ name: "아침 이슈 정리", prompt: "열린 이슈를 정리해 줘.", daily_time: "09:00", interval_minutes: 1440, days: null, window_start: null, window_end: null, conditions: null, place: "fresh", watch: null, watch_url: null, watch_always: 0 }],
  },
  missing: [],
};
let liveOn = false;
let liveDeaf = false;
let liveToken = "";
const answered = async (req: Request, env: never): Promise<Response> => {
  const url = new URL(req.url);
  // There is no relay here, so the server says it cannot. For the app one that can is played when it is asked for.
  if (liveOn && url.pathname === "/api/push/app/live") {
    if (req.method === "GET") return Response.json({ available: true });
    if (liveDeaf) return Response.json({ error: "지금은 받지 못합니다." }, { status: 503 });
    liveToken = req.method === "DELETE" ? "" : ((await req.json()) as { token: string }).token;
    return Response.json({ ok: true });
  }
  if (url.pathname === "/api/bots/draft") {
    const { text } = (await req.clone().json()) as { text: string };
    const own = await made.app.fetch(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify({ text: "" }) }), env);
    if (own.status !== 400 || !text) return own;
    return text.includes("넓게") ? Response.json({ ...DRAFT, draft: { ...DRAFT.draft, claude_perm_mode: "bypassPermissions" } }) : Response.json(DRAFT);
  }
  const one = url.searchParams.get("provider") ?? "";
  return url.pathname === "/api/usage/limits" ? Response.json(one in usage ? { [one]: usage[one] } : usage) : made.app.fetch(req, env);
};
const phone = serve({ fetch: answered as never, port: PORT, hostname: HERE }) as unknown as http.Server;
phone.prependListener("connection", (socket: net.Socket) => {
  if (Date.now() < closedUntil) return void socket.destroy();
  Object.defineProperty(socket, "remoteAddress", { value: PHONE });
  sockets.add(socket);
  let counted = 0;
  const count = () => {
    bytesOut += socket.bytesWritten - counted;
    counted = socket.bytesWritten;
  };
  counters.add(count);
  socket.once("close", () => (count(), counters.delete(count)));
  socket.once("close", () => sockets.delete(socket));
});

// What Tailscale said about a device counts for a while only; here nobody would say it again.
setInterval(() => seedWhoisFromStatus(tailnet() as never), 20_000);

/* ---------- the switchboard ---------- */

const window = serve({ fetch: made.app.fetch, port: 0, hostname: HERE }) as unknown as http.Server;
await new Promise<void>((r) => (window.listening ? r() : window.once("listening", () => r())));
/** Not fetch(): it sets Host itself, and the server knows only its own port. */
const local = (method: string, url: string, body?: unknown) =>
  new Promise<{ status: number; text: string }>((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: HERE, port: (window.address() as net.AddressInfo).port, method, path: url, headers: { Host: `127.0.0.1:${PORT}`, ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d)).on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject).end(data);
  });

// A bot with a schedule, and one schedule of a project.
{
  const made = JSON.parse((await local("POST", "/api/bots", { name: "정리 봇", mark: "정", project_id: shop.id, provider: "claude", model: "opus", role: "하루 일을 모아 짧게 정리합니다." })).text).bot;
  await local("POST", "/api/schedules", { bot_id: made.id, name: "아침 정리", prompt: "답하기: 어제 한 일을 정리했습니다.", daily_time: "09:00", days: "1,2,3,4,5" });
  await local("POST", "/api/schedules", { project_id: blog.id, name: "링크 점검", prompt: "답하기: 끊긴 링크가 없습니다.", interval_minutes: 720, enabled: false });
}
fs.mkdirSync(path.join(home, "Desktop/Projects/새 노트"), { recursive: true });

http
  .createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    let body = "";
    for await (const d of req) body += d;
    const reply = (value: unknown, status = 200) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    try {
      if (url.pathname === "/state") {
        const list = JSON.parse((await local("GET", "/api/devices")).text);
        for (const count of counters) count();
        return reply({ bytesOut, root, requests: list.requests, devices: list.devices.length, threads, connections: sockets.size });
      }
      if (url.pathname === "/allow") {
        const list = JSON.parse((await local("GET", "/api/devices")).text);
        const r = list.requests.at(-1);
        if (!r) return reply({ error: "nobody asks" }, 404);
        return reply({ code: r.code, status: (await local("POST", `/api/devices/requests/${r.id}/allow`, { code: r.code })).status });
      }
      // A folder with a session that works in a copy of its own, and in it a file that is nowhere else.
      if (url.pathname === "/worktree") {
        const main = path.join(home, "Projects", "묵은 실험"), copy = path.join(root, `copy-${Date.now()}`);
        fs.mkdirSync(main, { recursive: true });
        const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=try", "-c", "user.email=try@example.invalid", ...args]);
        if (!fs.existsSync(path.join(main, ".git"))) { git(main, "init", "-q"); git(main, "commit", "-q", "--allow-empty", "-m", "first"); }
        const branch = `try/${path.basename(copy)}`;
        git(main, "worktree", "add", "-q", "-b", branch, copy);
        fs.writeFileSync(path.join(copy, "남은 것.md"), "아직 커밋하지 않았습니다.\n");
        const project = made.db.createProject({ name: "묵은 실험", cwd: main, group_name: "개발" } as never);
        made.db.createThread({ project_id: project.id, title: "복사본에서 하던 일", primary_provider: "claude", primary_model: "opus", worktree_path: copy, worktree_branch: branch } as never);
        return reply({ copy, asksFirst: fs.readFileSync("server/index.ts", "utf8").includes("const worktreeRefusal") });
      }
      if (url.pathname === "/live") {
        if (url.searchParams.has("on")) liveOn = url.searchParams.get("on") === "1";
        liveDeaf = url.searchParams.get("deaf") === "1";
        return reply({ on: liveOn, token: liveToken });
      }
      if (url.pathname === "/exists") return reply({ there: fs.existsSync(url.searchParams.get("path") ?? "") });
      if (url.pathname === "/remove") {
        for (const d of made.db.devices.list()) made.db.devices.remove(d.id);
        return reply({ ok: true });
      }
      if (url.pathname === "/cut") {
        closedUntil = Date.now() + Number(url.searchParams.get("ms") ?? 3000);
        const n = sockets.size;
        for (const s of sockets) s.destroy();
        return reply({ cut: n });
      }
      if (url.pathname === "/send") {
        const id = threads[url.searchParams.get("to") ?? ""] ?? url.searchParams.get("to");
        const got = await local("POST", `/api/threads/${id}/messages`, { prompt: body });
        // As if another session had written it.
        const from = threads[url.searchParams.get("from") ?? ""];
        if (from) raw.prepare("UPDATE turns SET source_kind = 'session', source_thread_id = ? WHERE id = (SELECT id FROM turns WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1)").run(from, id);
        return reply(JSON.parse(got.text), got.status);
      }
      if (url.pathname === "/interrupted") {
        // As if the program had ended in the middle of a command. The app sees it when it opens the session.
        const id = threads[url.searchParams.get("to") ?? ""];
        const turn = raw.prepare("SELECT id FROM turns WHERE thread_id = ? AND role = 'primary' ORDER BY created_at DESC LIMIT 1").get(id) as { id: string };
        raw.prepare("INSERT OR REPLACE INTO interruptions (thread_id, turn_id, reason, state, why, tool, unread, origin, attempts, due_at, pid, created_at) VALUES (?, ?, 'exit', 'offered', 'tool', 'Bash: git push origin main', 0, 'user', 0, 0, NULL, ?)").run(id, turn.id, new Date().toISOString());
        return reply({ ok: true });
      }
      if (url.pathname === "/notify") {
        notify(url.searchParams.get("say") ?? SAID.waiting, threads[url.searchParams.get("of") ?? ""]);
        return reply({ ok: true });
      }
      if (url.pathname === "/thread") {
        const row = raw.prepare("SELECT id, claude_perm_mode, primary_sid, archived FROM threads WHERE title = ? ORDER BY created_at DESC LIMIT 1").get(url.searchParams.get("of") ?? "");
        return reply(row ?? {});
      }
      if (url.pathname === "/settings") return reply(getSettings());
      if (url.pathname === "/pushed") return reply({ registered: JSON.parse(made.db.getSetting("app_push") ?? "[]").length > 0, relayed });
      if (url.pathname === "/queue") {
        // Behind the run that goes on, and not into it.
        const id = threads[url.searchParams.get("to") ?? ""];
        const got = await local("POST", `/api/threads/${id}/messages`, { prompt: body, steer: false });
        return reply(JSON.parse(got.text), got.status);
      }
      if (url.pathname === "/scene") {
        // What the UI tests made does not belong in a picture.
        for (const { id } of raw.prepare("SELECT id FROM threads WHERE title = 'New session'").all() as { id: string }[]) await local("DELETE", `/api/threads/${id}`);
        for (const [title, said] of SCENE) await local("POST", `/api/threads/${threads[title]}/messages`, { prompt: said });
        return reply({ started: SCENE.length });
      }
      if (url.pathname === "/turns") {
        const id = threads[url.searchParams.get("of") ?? ""];
        return reply(raw.prepare("SELECT id, role, status, prompt, response, (SELECT count(*) FROM json_each(tool_events_json) WHERE json_extract(value, '$.kind') = 'attachment') AS pictures FROM turns WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(id, Number(url.searchParams.get("n") ?? 4)));
      }
      reply({ error: "unknown" }, 404);
    } catch (err) {
      reply({ error: String(err) }, 500);
    }
  })
  .listen(PORT + 1, HERE, () => console.log(`phone http://127.0.0.1:${PORT}  switchboard http://127.0.0.1:${PORT + 1}  data ${root}`));

const stop = () => {
  made.stopConnectors();
  made.terminals.disposeAll();
  for (const s of sockets) s.destroy();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
