#!/usr/bin/env node
// Measures session-to-session delivery on an isolated Bridge server with a stand-in claude CLI.
//
//   node scripts/mock-session-comms.mjs [--root <checkout>] [--port 4297] [--real] [--keep] [--json]
//
// The server gets its own data dir, home and port, so the running app, its database and the user's sessions are never
// touched. --root runs another checkout's server (to compare versions). --real uses the installed claude CLI (haiku)
// for a short check instead of server/fixtures/fake-claude.mjs. --keep leaves the server up for a look at the UI.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const value = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const root = path.resolve(value("--root", here));
const port = Number(value("--port", 4297));
const real = argv.includes("--real");
if (port === 4173) throw new Error("4173 is the real app's port.");

const box = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-mock-"));
const home = path.join(box, "home");
// The server only takes folders under the home directory.
const project = real ? path.join(here, ".data/mock-project") : path.join(home, "project");
fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });

const env = {
  ...process.env,
  PORT: String(port),
  BRIDGE_DATA_DIR: path.join(box, "data"),
  BRIDGE_REMOTE: "0",
  BRIDGE_PHONE_HTTPS: "0",
  BRIDGE_PUSH: "0",
  BRIDGE_HISTORY_INJECT: "0",
  // This script plays the user. On a real server it could not: see server/caller.ts.
  BRIDGE_TRUST_LOCAL: "1",
};
if (!real) {
  env.HOME = home;
  env.PATH = `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`;
  env.CLAUDE_BIN = path.join(here, "server/fixtures/fake-claude.mjs");
}
delete env.BRIDGE_THREAD_ID;
const logFile = path.join(box, "server.log");
let server;
const stop = () => {
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    // already gone
  }
};
process.on("exit", () => {
  if (!argv.includes("--keep")) stop();
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(1));

const base = `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} ${res.status} ${JSON.stringify(json)}`);
  return json;
}
async function start() {
  const log = fs.openSync(logFile, "a");
  server = spawn(path.join(here, "node_modules/.bin/tsx"), ["server/index.ts"], {
    cwd: root,
    env,
    stdio: ["ignore", log, log],
    detached: true,
  });
  for (let i = 0; ; i++) {
    try {
      return await api("GET", "/api/projects");
    } catch (err) {
      if (i > 100) throw new Error(`server did not start: ${err.message}\n${fs.readFileSync(logFile, "utf8").slice(-2000)}`);
      await sleep(100);
    }
  }
}
await start();

const created = await api("POST", "/api/projects", { name: "mock", cwd: project, default_mode: "single", default_provider: "claude" });
const projectId = (created.project ?? created).id;
const newThread = async (title, parent, extra = {}) => {
  const res = await api("POST", "/api/threads", {
    project_id: projectId,
    title,
    mode: "single",
    primary_provider: "claude",
    primary_model: real ? "haiku" : "sonnet",
    parent_thread_id: parent ?? null,
    ...extra,
  });
  return (res.thread ?? res).id;
};
const send = (id, prompt, extra = {}) => api("POST", `/api/threads/${id}/messages`, { prompt, ...extra });
const detail = (id) => api("GET", `/api/threads/${id}`);
const turnsOf = async (id) => (await detail(id)).turns;
const running = async (id) => {
  const d = await detail(id);
  return Boolean(d.running ?? d.thread?.running);
};
const idle = async (...ids) => {
  for (let i = 0, calm = 0; i < 1200 && calm < 3; i++) {
    calm = (await Promise.all(ids.map(running))).some(Boolean) ? 0 : calm + 1;
    await sleep(100);
  }
};
const at = (t) => Date.parse(t.created_at);
const endOf = (t) => at(t) + (JSON.parse(t.usage_json || "{}").duration_ms ?? 0);
const reports = (turns) => turns.filter((t) => t.source_kind === "child_report");
const primaries = (turns) => turns.filter((t) => t.role === "primary");

/** When the parent's model could first act on each child's report, counted from the end of the child's run. */
async function measure(parent, children) {
  await idle(parent, ...children);
  const turns = await turnsOf(parent);
  const out = [];
  for (const child of children) {
    const last = primaries(await turnsOf(child)).at(-1);
    const report = reports(turns).find((t) => t.prompt.includes(child));
    // The turn that starts once the report was read begins where the one before it stops.
    const idx = turns.indexOf(report);
    const before = primaries(turns.slice(0, idx)).at(-1);
    const read = report ? Math.max(at(report), before ? endOf(before) : 0) : NaN;
    out.push(Math.round(read - endOf(last)));
  }
  return { delays: out, turns };
}

const results = [];
const record = (name, delays, checks) => results.push({ name, delays, checks });

if (!real) {
  // Independent threads, so all situations run at the same time.
  await Promise.all([
  // 1. The parent works through several tools while a child finishes early.
  (async () => {
    const p = await newThread("부모 1");
    const c = await newThread("자식 1", p);
    await send(p, `긴 작업 ${"[[tool:1500]]".repeat(8)}`);
    await sleep(300);
    await send(c, "짧은 작업 [[tool:400]]");
    const { delays, turns } = await measure(p, [c]);
    const last = primaries(turns).at(-1).response;
    record("작업 중인 부모, 자식 1개", delays, { "마지막 답이 원래 작업과 보고를 모두 읽음": /긴 작업/.test(last) && /보고/.test(last) });
  })(),
  // 2. Three children finish together.
  (async () => {
    const p = await newThread("부모 2");
    const cs = [];
    for (let i = 0; i < 3; i++) cs.push(await newThread(`자식 2-${i}`, p));
    await send(p, `긴 작업 ${"[[tool:1500]]".repeat(8)}`);
    await sleep(300);
    await Promise.all(cs.map((c, i) => send(c, `작업 ${i} [[tool:${400 + i * 200}]]`)));
    const { delays, turns } = await measure(p, cs);
    record("작업 중인 부모, 자식 3개 동시", delays, { "한 번에 묶어 전달": reports(turns).length === 1 });
  })(),
  // 3. The parent is writing its final answer.
  (async () => {
    const p = await newThread("부모 3");
    const c = await newThread("자식 3", p);
    await send(p, "보고서 [[text:5000]]");
    await sleep(300);
    await send(c, "짧은 작업 [[tool:300]]");
    const { delays, turns } = await measure(p, [c]);
    const first = primaries(turns)[0].response;
    record("마지막 답을 쓰는 부모", delays, { "쓰던 답이 온전함": first === "답변. 읽은 메시지: 보고서" });
  })(),
  // 4. An idle parent.
  (async () => {
    const p = await newThread("부모 4");
    const c = await newThread("자식 4", p);
    await send(p, "인사");
    await idle(p);
    await send(c, "짧은 작업 [[tool:300]]");
    const { delays } = await measure(p, [c]);
    record("쉬는 부모", delays, {});
  })(),
  // 5. The parent waits for the user's approval: the report must not cancel it.
  (async () => {
    const p = await newThread("부모 5", null, { claude_perm_mode: "default" });
    const c = await newThread("자식 5", p);
    await send(p, "승인 필요 [[ask]][[tool:3000]][[tool:1000]]");
    await sleep(300);
    await send(c, "짧은 작업 [[tool:300]]");
    await sleep(3500);
    const d = await detail(p);
    const pending = d.pendingPermissions;
    const early = reports(d.turns).length;
    for (const req of pending) await api("POST", `/api/threads/${p}/permissions/${req.id}`, { optionId: "allow" });
    const { turns } = await measure(p, [c]);
    record("승인을 기다리는 부모", [], {
      "승인 창이 그대로 있음": pending.length === 1 && early === 0,
      "승인 뒤 전달": reports(turns).length === 1,
    });
  })(),
  // 6. A parent that is itself a child gets a report while writing its final answer.
  (async () => {
    const g = await newThread("조부모 6");
    const p = await newThread("부모 6", g);
    const c = await newThread("자식 6", p);
    await send(p, "중간 관리 [[text:3000]]");
    await sleep(300);
    await send(c, "짧은 작업 [[tool:300]]");
    await idle(p, c, g);
    const up = reports(await turnsOf(g));
    record("자식이면서 부모인 세션(답 쓰는 중)", [], {
      "조부모가 진짜 답을 받음": up.length === 1 && /중간 관리/.test(up[0].prompt),
    });
  })(),
  // 7. The same, with the report arriving during a tool.
  (async () => {
    const g = await newThread("조부모 7");
    const p = await newThread("부모 7", g);
    const c = await newThread("자식 7", p);
    await send(p, `중간 관리 ${"[[tool:1200]]".repeat(5)}`);
    await sleep(300);
    await send(c, "짧은 작업 [[tool:300]]");
    await idle(p, c, g);
    const up = reports(await turnsOf(g));
    record("자식이면서 부모인 세션(도구 실행 중)", [], {
      "조부모가 최종 답을 한 번 받음": up.length === 1 && /중간 관리/.test(up[0].prompt),
    });
  })(),
  // 8. A session writes to another session whose turn cannot take it yet.
  (async () => {
    const a = await newThread("보내는 세션");
    const b = await newThread("받는 세션", null, { claude_perm_mode: "default" });
    await send(b, "승인 필요 [[ask]][[tool:1500]][[tool:1500]][[tool:1500]][[tool:1500]]");
    await sleep(500);
    const reply = await send(b, "다른 세션의 전달 사항", { steer: true, sourceThreadId: a });
    const d = await detail(b);
    const pending = d.pendingPermissions;
    for (const req of pending) await api("POST", `/api/threads/${b}/permissions/${req.id}`, { optionId: "allow" });
    const sentAt = Date.now();
    await idle(b);
    const turns = await turnsOf(b);
    const msg = turns.find((t) => t.source_kind === "session");
    const before = primaries(turns.slice(0, turns.indexOf(msg))).at(-1);
    record("다른 세션의 메시지(승인 대기 중에 도착)", [Math.round(Math.max(at(msg), endOf(before)) - sentAt)], {
      "승인을 취소하지 않음": pending.length === 1,
      "대기열로 접수": reply.queued === true,
    });
  })(),
  ]);
} else {
  const words = (id) => turnsOf(id).then((ts) => primaries(ts).map((t) => `${t.status}: ${t.response.replace(/\s+/g, " ").slice(0, 90)}`));
  const keepSession = async () => {
    const id = await newThread("이어 쓰기");
    const ask = async (prompt, extra) => {
      await send(id, prompt, extra);
      await idle(id);
      return primaries(await turnsOf(id)).at(-1);
    };
    await ask("도구를 쓰지 말고 답하세요. 숫자 7391을 기억하고 '기억'이라고만 답하세요.");
    const warm = await ask("기억한 숫자만 답하세요.");
    const compact = await api("POST", `/api/threads/${id}/compact`, {});
    const compacted = await ask("기억한 숫자만 다시 답하세요.");
    return { id, ask, warm, compact, compacted };
  };
  const image = () => {
    // Red noise: over 2 MB as base64, more than the stdout line buffer, and the CLI echoes it back.
    const size = 900;
    const raw = Buffer.alloc((size * 3 + 1) * size);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const o = y * (size * 3 + 1) + 1 + x * 3;
        raw[o] = 190 + Math.random() * 65;
        raw[o + 1] = Math.random() * 60;
        raw[o + 2] = Math.random() * 60;
      }
    const chunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlib.crc32(body));
      return Buffer.concat([len, body, crc]);
    };
    const head = Buffer.alloc(13);
    head.writeUInt32BE(size, 0);
    head.writeUInt32BE(size, 4);
    head.set([8, 2, 0, 0, 0], 8);
    const file = path.join(project, "red.png");
    fs.writeFileSync(
      file,
      Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
    );
    return file;
  };
  const [kept] = await Promise.all([
    keepSession(),
    (async () => {
      const p = await newThread("부모 실제");
      const c = await newThread("자식 실제", p);
      await send(p, "Bash로 `sleep 6; echo step`을 네 번, 한 번에 하나씩 순서대로 실행하세요. 끝나면 도중에 받은 하위 세션 결과의 숫자를 포함해 한 문장으로 답하세요.", { target: "primary" });
      await sleep(2500);
      await send(c, "도구를 쓰지 말고 '결과 숫자는 4817 입니다' 라고만 답하세요.");
      const { delays, turns } = await measure(p, [c]);
      record("실제 Claude: 작업 중인 부모", delays, {
        "최종 답에 결과 반영": /4817/.test(primaries(turns).at(-1).response),
        "작업을 끝까지 함": primaries(turns).flatMap((t) => JSON.parse(t.tool_events_json || "[]")).filter((t) => t.name === "Bash").length >= 4,
      });
      results.at(-1).answer = primaries(turns).at(-1).response;
    })(),
    (async () => {
      const id = await newThread("답 쓰는 중 끼어들기");
      await send(id, "도구를 쓰지 말고 바다에 대해 열 문장으로 써 주세요. 마지막 문장은 반드시 '끝입니다.'로 하세요.");
      while (!primaries(await turnsOf(id))[0]?.response) await sleep(50);
      await send(id, "이 메시지에는 '확인 5520'이라고만 답하세요.", { steer: true });
      await idle(id);
      const [first, second, ...rest] = await words(id);
      const full = primaries(await turnsOf(id))[0].response;
      record("답을 쓰는 중 끼어들기", [], {
        "쓰던 답이 온전함": /끝입니다/.test(full) && !/5520/.test(full),
        "새 메시지에 따로 답함": /5520/.test(second ?? "") && rest.length === 0,
      });
      results.at(-1).answer = [first, second, ...rest].join("\n  ");
    })(),
    (async () => {
      const id = await newThread("백그라운드");
      await send(id, "Bash 도구를 run_in_background=true로 써서 `sleep 6; echo finished`를 한 번 실행하고 바로 '시작'이라고만 답하세요. 끝났다는 알림이 오면 '끝남'이라고만 답하세요.");
      await idle(id);
      for (let i = 0; i < 200 && primaries(await turnsOf(id)).length < 2; i++) await sleep(100);
      await idle(id);
      const list = await words(id);
      record("백그라운드 작업의 후속 턴", [], { "턴 두 개, 모두 정상": list.length === 2 && list.every((w) => w.startsWith("done")) });
      results.at(-1).answer = list.join("\n  ");
    })(),
    (async () => {
      const id = await newThread("큰 이미지");
      const file = image();
      await send(id, "도구를 쓰지 말고, 첨부 이미지의 주된 색을 한 단어로 답하세요.", { attachments: [file] });
      await idle(id);
      const [turn] = primaries(await turnsOf(id));
      record("큰 이미지 첨부", [], { "정상 답": turn.status === "done" && /빨|red|적/i.test(turn.response) });
      results.at(-1).answer = `${Math.round((fs.statSync(file).size * 4) / 3 / 1024)}KB, ${JSON.parse(turn.usage_json).duration_ms}ms, ${turn.response.slice(0, 60)}`;
    })(),
  ]);
  stop();
  await sleep(1500);
  await start();
  const resumed = await kept.ask("기억한 숫자만 한 번 더 답하세요.");
  record("이어 쓰기, 압축, 서버 재시작", [], {
    "두 번째 메시지": /7391/.test(kept.warm.response),
    압축: kept.compact.ok === true,
    "압축 뒤 답": /7391/.test(kept.compacted.response),
    "재시작 뒤 이어 답함": /7391/.test(resumed.response),
  });
}

if (argv.includes("--json")) console.log(JSON.stringify(results, null, 1));
else {
  for (const r of results) {
    const checks = Object.entries(r.checks).map(([k, ok]) => `${ok ? "OK" : "실패"} ${k}`);
    console.log(`${r.name}\t${r.delays.map((d) => `${(d / 1000).toFixed(1)}초`).join(", ") || "-"}\t${checks.join("; ")}${r.answer ? `\n  ${r.answer}` : ""}`);
  }
}
if (argv.includes("--keep")) console.log(`server ${base} pid ${server.pid} data ${box}`);
else {
  stop();
  await sleep(300);
  fs.rmSync(box, { recursive: true, force: true });
}
process.exit(0);
