import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp, decodeUploadData, findIdleCompactCandidate, isPhotoLikePng } from "./index.js";
import { detectVerdict } from "./orchestrator.js";
import {
  AgyAcpDaemon,
  buildAgyElicitationContent,
  isAgyInvalidArgumentError,
  parseAgyElicitationSchema,
  shouldAutoAllowAgyToolCall,
} from "./adapters/agy.js";
import {
  appendSeparatedStreamChunk,
  buildClaudeAskUserAnswers,
  isClaudeSubagentEvent,
  parseClaudeAskUserQuestions,
} from "./adapters/claude.js";
import { isLoopbackIp } from "./tailscale.js";
import { scoreGoMatch } from "../src/utils/fuzzyGo.js";

const tmpFiles: string[] = [];

afterEach(() => {
  for (const f of tmpFiles.splice(0)) {
    fs.rmSync(f, { force: true });
    fs.rmSync(`${f}-wal`, { force: true });
    fs.rmSync(`${f}-shm`, { force: true });
  }
});

describe("Bridge server security, API, and orchestration regressions", () => {
  it("blocks DNS rebinding Host and cross-site Origin headers", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-sec-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app } = createApp(dbPath);

    const badHost = await app.request("/api/health", { headers: { Host: "evil.example.com" } });
    assert.equal(badHost.status, 403);

    const badOrigin = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4173",
        Origin: "https://evil.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cwd: os.homedir() }),
    });
    assert.equal(badOrigin.status, 403);

    const crossSite = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4173",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cwd: os.homedir() }),
    });
    assert.equal(crossSite.status, 403);

    // Tailscale remote host allows configured Tailscale IP/DNS but still blocks external hosts
    const dbPath2 = path.join(os.tmpdir(), `bridge-ts-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath2);
    const { app: tsApp } = createApp(
      dbPath2,
      {
        ip: "100.64.0.42",
        dnsName: "dev-macbook.tail00000.ts.net",
        shortHost: "dev-macbook",
        ownerLogin: "user@example.com",
      },
      4173
    );
    const okTs = await tsApp.request("/api/health", { headers: { Host: "100.64.0.42:4173" } });
    assert.equal(okTs.status, 200);
    const okTsJson = (await okTs.json()) as { remoteUrl: string | null; tailscaleOwner: string | null };
    assert.equal(okTsJson.remoteUrl, "http://100.64.0.42:4173");
    assert.equal(okTsJson.tailscaleOwner, "user@example.com");

    const badTsHost = await tsApp.request("/api/health", { headers: { Host: "192.168.0.10:4173" } });
    assert.equal(badTsHost.status, 403);
  });

  it("parses final explicit VERDICT even after long preamble", () => {
    const codexOutput = [
      "diff를 확인하겠습니다.",
      "파일 1을 읽었습니다.",
      "파일 2를 읽었습니다.",
      "테스트를 돌렸습니다.",
      "모두 통과했습니다.",
      "결론을 정리합니다.",
      "VERDICT: PASS",
    ].join("\n");
    assert.equal(detectVerdict(codexOutput), "pass");
    assert.equal(detectVerdict("PASS인 줄 알았으나\nVERDICT: REVISE\n수정 필요"), "revise");
  });

  it("enforces whitelist on POST, clears sid on provider switch, keeps fork safe, confines fs/list, and manages worktrees", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-test-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app } = createApp(dbPath);

    const health = await app.request("/api/health");
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean; rssMB: number };
    assert.equal(healthJson.ok, true);
    assert.ok(healthJson.rssMB > 0);

    const provRes = await app.request("/api/providers");
    assert.equal(provRes.status, 200);
    const { providers } = (await provRes.json()) as {
      providers: Array<{ id: string; installed: boolean; models: unknown[] }>;
    };
    assert.deepEqual(providers.map((p) => p.id).sort(), ["agy", "claude", "codex"]);
    const claudeModels = (providers.find((p) => p.id === "claude")?.models ?? []) as Array<{ id: string }>;
    assert.deepEqual(claudeModels.map((m) => m.id), ["opus", "fable", "sonnet", "haiku"]);

    // /api/fs/list는 홈 디렉터리 밖(/etc)을 홈으로 제한해야 함
    const fsEsc = await app.request("/api/fs/list?dir=/etc");
    assert.equal(fsEsc.status, 200);
    const fsEscJson = (await fsEsc.json()) as { current: string };
    assert.equal(fsEscJson.current, os.homedir());

    const projRes = await app.request("/api/projects");
    const { projects } = (await projRes.json()) as { projects: Array<{ id: string; cwd: string }> };
    assert.equal(projects.length, 1);

    // POST에서 허용 목록에 없는 권한 모드는 차단되고 auto로 폴백
    const threadRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: projects[0].id,
        title: "보안 테스트 스레드",
        mode: "pair",
        primary_provider: "agy",
        verifier_provider: "claude",
        claude_perm_mode: "yolo",
        auto_verify: true,
      }),
    });
    assert.equal(threadRes.status, 201);
    const { thread } = (await threadRes.json()) as {
      thread: { id: string; claude_perm_mode: string; verifier_sid: string | null };
    };
    assert.equal(thread.claude_perm_mode, "auto");

    // "권한 무시"(bypassPermissions)는 사용자가 고르는 모드라 PATCH로 저장되고, 되돌릴 수 있음
    for (const mode of ["bypassPermissions", "auto"]) {
      const permPatch = await app.request(`/api/threads/${thread.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claude_perm_mode: mode }),
      });
      assert.equal(permPatch.status, 200);
      const patched = (await (await app.request(`/api/threads/${thread.id}`)).json()) as {
        thread: { claude_perm_mode: string };
      };
      assert.equal(patched.thread.claude_perm_mode, mode);
    }

    // fork-claude 예약은 원본 세션 ID를 DB verifier_sid에 미리 덮어쓰지 않아야 함
    const forkRes = await app.request(`/api/threads/${thread.id}/fork-claude`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "verifier", sourceSessionId: "00000000-0000-0000-0000-000000000001" }),
    });
    assert.equal(forkRes.status, 200);
    const afterFork = (await (await app.request(`/api/threads/${thread.id}`)).json()) as {
      thread: { verifier_sid: string | null };
    };
    assert.equal(afterFork.thread.verifier_sid, null);

    // provider 변경 시 호환되지 않는 sid 초기화 확인
    const patchRes = await app.request(`/api/threads/${thread.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ primary_provider: "codex", primary_model: "gpt-6.1-sol" }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      thread: { primary_provider: string; primary_sid: string | null; title: string };
    };
    assert.equal(patched.thread.primary_provider, "codex");
    assert.equal(patched.thread.primary_sid, null);
    assert.equal(patched.thread.title, "보안 테스트 스레드");

    // 존재하지 않는 turnId handoff는 404 반환
    const badHandoff = await app.request(`/api/threads/${thread.id}/handoff`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fromTurnId: "non-existent", target: "verifier" }),
    });
    assert.equal(badHandoff.status, 404);

    // Git worktree 격리 생성 및 삭제 정리
    const wtThreadRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: projects[0].id,
        title: "워크트리 격리 테스트",
        mode: "single",
        primary_provider: "claude",
        use_worktree: true,
      }),
    });
    assert.equal(wtThreadRes.status, 201);
    const wtThread = ((await wtThreadRes.json()) as {
      thread: { id: string; worktree_path: string; worktree_branch: string };
    }).thread;
    assert.ok(wtThread.worktree_path && fs.existsSync(wtThread.worktree_path));
    const wtDel = await app.request(`/api/threads/${wtThread.id}`, { method: "DELETE" });
    assert.equal(wtDel.status, 200);
    assert.equal(fs.existsSync(wtThread.worktree_path), false);
  });

  it("supports primary/verifier effort levels, pinned ordering, project files search, uploads, and Korean chosung /go matching", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-features-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app } = createApp(dbPath);

    const { projects } = (await (await app.request("/api/projects")).json()) as {
      projects: Array<{ id: string }>;
    };
    const pid = projects[0].id;

    // 1. Effort fields on create & patch
    const t1Res = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: pid,
        title: "첫 번째 세션",
        primary_provider: "claude",
        primary_model: "opus",
        primary_effort: "high",
        verifier_provider: "claude",
        verifier_model: "sonnet",
        verifier_effort: "low",
      }),
    });
    assert.equal(t1Res.status, 201);
    const t1 = ((await t1Res.json()) as {
      thread: { id: string; primary_effort: string; verifier_effort: string; pinned: number };
    }).thread;
    assert.equal(t1.primary_effort, "high");
    assert.equal(t1.verifier_effort, "low");
    assert.equal(t1.pinned, 0);

    const t2Res = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: pid, title: "두 번째 세션" }),
    });
    const t2 = ((await t2Res.json()) as { thread: { id: string } }).thread;

    // PATCH effort + pin t1 -> t1 must come first despite older updated_at
    const patch = await app.request(`/api/threads/${t1.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        primary_effort: "max",
        verifier_effort: "high",
        pinned: true,
      }),
    });
    assert.equal(patch.status, 200);
    const patched = ((await patch.json()) as {
      thread: { primary_effort: string; verifier_effort: string; pinned: number };
    }).thread;
    assert.equal(patched.primary_effort, "max");
    assert.equal(patched.verifier_effort, "high");
    assert.equal(patched.pinned, 1);

    const listRes = (await (await app.request(`/api/threads?projectId=${pid}`)).json()) as {
      threads: Array<{ id: string; pinned: number }>;
    };
    assert.equal(listRes.threads[0].id, t1.id);
    assert.ok(listRes.threads.some((x) => x.id === t2.id));

    // 2. Project files search for @ mention
    const filesRes = await app.request(`/api/projects/${pid}/files?q=package.json`);
    assert.equal(filesRes.status, 200);
    const filesJson = (await filesRes.json()) as { files: string[] };
    assert.ok(filesJson.files.includes("package.json"));

    // 3. Uploads endpoint: accept valid image, reject disallowed extension
    const tinyPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    const upOk = await app.request("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "sample.png", dataBase64: tinyPng }),
    });
    assert.equal(upOk.status, 200);
    const upJson = (await upOk.json()) as { url: string; path: string; isImage: boolean };
    assert.equal(upJson.isImage, true);
    assert.ok(fs.existsSync(upJson.path));
    tmpFiles.push(upJson.path);

    const fetched = await app.request(upJson.url);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("content-type"), "image/png");

    const upXlsx = await app.request("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "가계부.xlsx", dataBase64: Buffer.from("PK\u0003\u0004fake").toString("base64") }),
    });
    assert.equal(upXlsx.status, 200);
    const xlsxJson = (await upXlsx.json()) as { path: string; isImage: boolean; name: string };
    assert.equal(xlsxJson.isImage, false);
    assert.ok(xlsxJson.path.endsWith(".xlsx"));
    tmpFiles.push(xlsxJson.path);

    const upBad = await app.request("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "evil.sh", dataBase64: Buffer.from("echo hi").toString("base64") }),
    });
    assert.equal(upBad.status, 400);

    // 4. Korean chosung & ranking in /go matcher
    assert.equal(scoreGoMatch("작업처리", "작업처리"), 1);
    assert.equal(scoreGoMatch("ㅈㅂㅊㄹ", "준비처리 자동화"), 6);
    assert.equal(scoreGoMatch("ㅈㅇㅊㄹ", "작업처리 자동화"), 6);
    assert.equal(scoreGoMatch("ㅂㄹㅈ", "브릿지 리팩터링"), 6);
    assert.equal(scoreGoMatch("zzz", "브릿지 리팩터링"), null);

    // 5. Usage endpoint & compact validation when session not started
    const agyBin = process.env.AGY_BIN;
    process.env.AGY_BIN = "/usr/bin/false";
    const usageRes = await app.request("/api/usage");
    if (agyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = agyBin;
    assert.equal(usageRes.status, 200);
    const usageJson = (await usageRes.json()) as { server: { rssMB: number; activeRuns: number } };
    assert.ok(usageJson.server.rssMB > 0);

    const compactNoSid = await app.request(`/api/threads/${t1.id}/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "primary" }),
    });
    assert.equal(compactNoSid.status, 400);

    // 6. Project group update, thread archive, and permission endpoint validation
    const projPatch = await app.request(`/api/projects/${pid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group_name: "회사" }),
    });
    assert.equal(projPatch.status, 200);
    const projPatchJson = (await projPatch.json()) as { project: { group_name: string } };
    assert.equal(projPatchJson.project.group_name, "회사");

    const archPatch = await app.request(`/api/threads/${t2.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived: true }),
    });
    assert.equal(archPatch.status, 200);
    const archJson = (await archPatch.json()) as { thread: { archived: number } };
    assert.equal(archJson.thread.archived, 1);

    const badPerm = await app.request(`/api/threads/${t1.id}/permissions/non-existent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ optionId: "allow" }),
    });
    assert.equal(badPerm.status, 404);

    // 7. Mission board, project file preview (confines traversal & redacts secrets), and schedules CRUD
    const boardRes = await app.request("/api/board");
    assert.equal(boardRes.status, 200);
    const boardJson = (await boardRes.json()) as { items: Array<{ thread: { id: string } }> };
    assert.ok(boardJson.items.some((i) => i.thread.id === t1.id));

    const pkgFile = await app.request(`/api/projects/${pid}/file?path=package.json`);
    assert.equal(pkgFile.status, 200);
    const pkgJson = (await pkgFile.json()) as { content: string };
    assert.ok(pkgJson.content.includes("agent-orchestration"));

    const secretFile = await app.request(`/api/projects/${pid}/file?path=.env`);
    assert.equal(secretFile.status, 200);
    const secretJson = (await secretFile.json()) as { redacted?: boolean };
    assert.equal(secretJson.redacted, true);

    const escapeFile = await app.request(`/api/projects/${pid}/file?path=../../etc/passwd`);
    assert.equal(escapeFile.status, 403);

    const schedCreate = await app.request("/api/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "오전 점검", project_id: pid, prompt: "상태 확인", daily_time: "09:00" }),
    });
    assert.equal(schedCreate.status, 201);
    const { schedule } = (await schedCreate.json()) as { schedule: { id: string; enabled: number } };
    assert.equal(schedule.enabled, 1);

    const schedPatch = await app.request(`/api/schedules/${schedule.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(schedPatch.status, 200);
    const schedPatchJson = (await schedPatch.json()) as { schedule: { enabled: number } };
    assert.equal(schedPatchJson.schedule.enabled, 0);

    const schedDel = await app.request(`/api/schedules/${schedule.id}`, { method: "DELETE" });
    assert.equal(schedDel.status, 200);
  });

  it("enforces AGY Turbo auto-allow, safe file preview, and PTY terminals", async () => {
    // 1. AGY Turbo permission policy: respects deny/ask rules and never auto-allows computer_* GUI tools
    const testPolicy = {
      deny: ["mcp(danger/*)"],
      ask: ["mcp(notion/notion-create-pages)", "mcp(figma/use_figma)"],
    };
    assert.equal(
      shouldAutoAllowAgyToolCall(
        {
          name: "call_mcp_tool",
          args: { ServerName: "notion", ToolName: "notion-fetch", Arguments: { id: "abc" } },
        },
        testPolicy
      ),
      true
    );
    assert.equal(
      shouldAutoAllowAgyToolCall({ name: "run_command", args: { CommandLine: "git status" } }, testPolicy),
      true
    );
    assert.equal(
      shouldAutoAllowAgyToolCall(
        {
          name: "call_mcp_tool",
          args: { ServerName: "notion", ToolName: "notion-create-pages", Arguments: {} },
        },
        testPolicy
      ),
      false
    );
    assert.equal(
      shouldAutoAllowAgyToolCall(
        {
          name: "call_mcp_tool",
          args: { ServerName: "figma", ToolName: "use_figma", Arguments: {} },
        },
        testPolicy
      ),
      false
    );
    assert.equal(shouldAutoAllowAgyToolCall(undefined, testPolicy), false);

    // 2. Safe local file preview API
    const dbPath = path.join(os.tmpdir(), `bridge-preview-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app, db, terminals } = createApp(dbPath);
    const mdPath = path.join(process.cwd(), "package.json");
    const okRead = await app.request(`/api/files/read?path=${encodeURIComponent(mdPath)}`);
    assert.equal(okRead.status, 200);
    const okJson = (await okRead.json()) as { kind: string; content: string };
    assert.equal(okJson.kind, "code");
    assert.ok(okJson.content.includes("bridge-agent-orchestration"));

    const etcRead = await app.request(`/api/files/read?path=${encodeURIComponent("/etc/passwd")}`);
    assert.equal(etcRead.status, 403);

    const sshRead = await app.request(
      `/api/files/read?path=${encodeURIComponent(path.join(os.homedir(), ".ssh", "id_rsa"))}`
    );
    assert.equal(sshRead.status, 403);

    const claudeJsonRead = await app.request(
      `/api/files/read?path=${encodeURIComponent(path.join(os.homedir(), ".claude.json"))}`
    );
    assert.equal(claudeJsonRead.status, 403);

    const historyRead = await app.request(
      `/api/files/read?path=${encodeURIComponent(path.join(os.homedir(), ".zsh_history"))}`
    );
    assert.equal(historyRead.status, 403);

    const rawRes = await app.request(`/api/files/raw?path=${encodeURIComponent(mdPath)}`);
    assert.equal(rawRes.status, 200);
    assert.ok((rawRes.headers.get("content-security-policy") || "").includes("sandbox"));

    // 3. Interactive PTY terminal API
    const termRes = await app.request("/api/terminals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: process.cwd(), cols: 80, rows: 24, forceNew: true }),
    });
    assert.equal(termRes.status, 200);
    const { session } = (await termRes.json()) as { session: { id: string; alive: boolean } };
    assert.ok(session.id);
    assert.equal(session.alive, true);

    const inRes = await app.request(`/api/terminals/${session.id}/input`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: "echo BRIDGE_PTY_TEST_OK\r" }),
    });
    assert.equal(inRes.status, 200);

    // A cold login shell on CI can take several seconds to print, and a live PTY keeps the test process
    // running, so wait up to 10 s and always dispose the terminals even when the assertion fails.
    try {
      let captured = "";
      for (let i = 0; i < 100; i++) {
        captured = terminals.getScrollback(session.id);
        if (captured.includes("BRIDGE_PTY_TEST_OK")) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(captured.includes("BRIDGE_PTY_TEST_OK"), `expected PTY output, got: ${captured.slice(0, 200)}`);

      const delRes = await app.request(`/api/terminals/${session.id}`, { method: "DELETE" });
      assert.equal(delRes.status, 200);
    } finally {
      terminals.disposeAll();
    }

    // 4. Health endpoint exposes activeBackgroundTasks counter for safe --wait deploys
    const healthRes = await app.request("/api/health");
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      activeRuns: number;
      activeBackgroundTasks: number;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(typeof healthJson.activeBackgroundTasks, "number");
    assert.equal(healthJson.activeBackgroundTasks, 0);

    // 5. Installed skills endpoint returns structured list without failing when no local skills exist
    const skillsRes = await app.request("/api/skills");
    assert.equal(skillsRes.status, 200);
    const skillsJson = (await skillsRes.json()) as {
      skills: Array<{ name: string; providers: string[] }>;
    };
    assert.ok(Array.isArray(skillsJson.skills));
    for (const s of skillsJson.skills) {
      assert.equal(typeof s.name, "string");
      assert.ok(Array.isArray(s.providers));
    }

    // 6. /clear (reset-session) clears primary_sid and inserts system clear boundary turn
    const pRes = await app.request("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "clear-test", cwd: process.cwd() }),
    });
    const { project: clearProj } = (await pRes.json()) as { project: { id: string } };
    const tRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: clearProj.id, title: "clear-thread" }),
    });
    const { thread: clearThread } = (await tRes.json()) as { thread: { id: string } };
    const resetRes = await app.request(`/api/threads/${clearThread.id}/reset-session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "both" }),
    });
    assert.equal(resetRes.status, 200);
    const resetJson = (await resetRes.json()) as {
      thread: { primary_sid: string | null };
      clearTurn: { role: string; prompt: string };
    };
    assert.equal(resetJson.thread.primary_sid, null);
    assert.equal(resetJson.clearTurn.role, "system");
    assert.equal(resetJson.clearTurn.prompt, "/clear");
    const detailRes = await app.request(`/api/threads/${clearThread.id}`);
    assert.equal(detailRes.status, 200);
    const detailJson = (await detailRes.json()) as { turns: Array<{ role: string; prompt: string }> };
    assert.ok(detailJson.turns.some((t) => t.role === "system" && t.prompt === "/clear"));

    // 7. iPhone HEIC upload converts automatically to JPEG via macOS sips
    const iconSrc = path.join(process.cwd(), "public/apple-touch-icon.png");
    if (process.platform === "darwin" && fs.existsSync("/usr/bin/sips") && fs.existsSync(iconSrc)) {
      const tmpHeic = path.join(os.tmpdir(), `bridge-heic-src-${Date.now()}.heic`);
      tmpFiles.push(tmpHeic);
      execFileSync("/usr/bin/sips", ["-s", "format", "heic", iconSrc, "--out", tmpHeic], { stdio: "ignore" });
      const heicB64 = fs.readFileSync(tmpHeic).toString("base64");
      const heicRes = await app.request("/api/uploads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "IMG_9999.HEIC", dataBase64: `data:image/heic;base64,${heicB64}` }),
      });
      assert.equal(heicRes.status, 200);
      const heicJson = (await heicRes.json()) as { filename: string; path: string; url: string; isImage: boolean };
      assert.equal(heicJson.isImage, true);
      assert.ok(heicJson.filename.endsWith(".jpg"));
      tmpFiles.push(heicJson.path);
      const jpgRes = await app.request(heicJson.url);
      assert.equal(jpgRes.status, 200);
      assert.equal(jpgRes.headers.get("content-type"), "image/jpeg");
    }

    // 8. Drag-and-drop reorder persists sort_order for threads and projects
    const t2Res = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: clearProj.id, title: "second-thread" }),
    });
    const { thread: secondThread } = (await t2Res.json()) as { thread: { id: string } };
    const reorderRes = await app.request("/api/reorder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threads: [clearThread.id, secondThread.id] }),
    });
    assert.equal(reorderRes.status, 200);
    const orderedListRes = await app.request(`/api/threads?projectId=${clearProj.id}`);
    const orderedList = (await orderedListRes.json()) as { threads: Array<{ id: string }> };
    assert.equal(orderedList.threads[0].id, clearThread.id);
    assert.equal(orderedList.threads[1].id, secondThread.id);

    // 9. Child thread preserves parent_thread_id and promotes cleanly when parent is deleted
    const childRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: clearProj.id,
        title: "spawned-child",
        parent_thread_id: secondThread.id,
      }),
    });
    assert.equal(childRes.status, 201);
    const { thread: childThread } = (await childRes.json()) as {
      thread: { id: string; parent_thread_id: string | null };
    };
    assert.equal(childThread.parent_thread_id, secondThread.id);
    const delParentRes = await app.request(`/api/threads/${secondThread.id}`, { method: "DELETE" });
    assert.equal(delParentRes.status, 200);
    const afterDelListRes = await app.request(`/api/threads?projectId=${clearProj.id}`);
    const afterDelList = (await afterDelListRes.json()) as {
      threads: Array<{ id: string; parent_thread_id?: string | null }>;
    };
    const promoted = afterDelList.threads.find((t) => t.id === childThread.id);
    assert.ok(promoted);
    assert.equal(promoted.parent_thread_id ?? null, null);

    // 10. Message rewind truncates from target user turn, clears sid, and supports 1-click undo
    const rwThreadRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: clearProj.id, title: "rewind-thread" }),
    });
    const { thread: rwThread } = (await rwThreadRes.json()) as { thread: { id: string } };
    db.updateThread(rwThread.id, { primary_sid: "sid-before-rewind" });
    const u1 = db.createTurn({
      thread_id: rwThread.id,
      role: "user",
      provider: null,
      model: null,
      prompt: "첫 질문",
      response: "첫 질문",
      status: "done",
    });
    const a1 = db.createTurn({
      thread_id: rwThread.id,
      role: "primary",
      provider: "claude",
      model: "opus",
      prompt: "첫 질문",
      response: "첫 답변",
      status: "done",
    });
    const u2 = db.createTurn({
      thread_id: rwThread.id,
      role: "user",
      provider: null,
      model: null,
      prompt: "고치고 싶은 질문",
      response: "고치고 싶은 질문",
      status: "done",
    });
    db.createTurn({
      thread_id: rwThread.id,
      role: "primary",
      provider: "claude",
      model: "opus",
      prompt: "고치고 싶은 질문",
      response: "두 번째 답변",
      status: "done",
    });

    const rwRes = await app.request(`/api/threads/${rwThread.id}/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: u2.id }),
    });
    assert.equal(rwRes.status, 200);
    const rwJson = (await rwRes.json()) as {
      ok: boolean;
      thread: { primary_sid: string | null };
      turns: Array<{ id: string }>;
      restoredPrompt: string;
      removedCount: number;
      undoToken: string;
    };
    assert.equal(rwJson.ok, true);
    assert.equal(rwJson.restoredPrompt, "고치고 싶은 질문");
    assert.equal(rwJson.removedCount, 2);
    assert.equal(rwJson.thread.primary_sid, null);
    assert.deepEqual(
      rwJson.turns.map((t) => t.id),
      [u1.id, a1.id]
    );

    const badUndo = await app.request(`/api/threads/${rwThread.id}/rewind/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ undoToken: "wrong-token" }),
    });
    assert.equal(badUndo.status, 404);

    const undoRes = await app.request(`/api/threads/${rwThread.id}/rewind/undo`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ undoToken: rwJson.undoToken }),
    });
    assert.equal(undoRes.status, 200);
    const undoJson = (await undoRes.json()) as {
      ok: boolean;
      thread: { primary_sid: string | null };
      turns: Array<{ id: string }>;
    };
    assert.equal(undoJson.ok, true);
    assert.equal(undoJson.thread.primary_sid, "sid-before-rewind");
    assert.equal(undoJson.turns.length, 4);
  });

  it("recovers AGY steer INVALID_ARGUMENT (400) by cancelling and retrying once without leaking error text", async () => {
    assert.equal(
      isAgyInvalidArgumentError("\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument."),
      true
    );
    assert.equal(isAgyInvalidArgumentError("정상 응답입니다."), false);

    class FakeAgyDaemon extends AgyAcpDaemon {
      promptCalls = 0;
      cancels: string[] = [];
      failSecondAttempt = false;
      hangFirstRpc = true;
      private pendingCancels: Array<() => void> = [];

      constructor(settleMs = 10) {
        super();
        this.steerRecoveryWaitMs = 60;
        this.steerRecoverySettleMs = settleMs;
        this.invalidArgHangGuardMs = 40;
        this.knownSessions.add("sid-1");
        this.sessionModes.set("sid-1", "auto");
        this.sessionModels.set("sid-1", "gemini-4-neon-high");
      }

      protected override async ensureStarted(): Promise<void> {}

      protected override notify(method: string, params: Record<string, unknown>): void {
        if (method === "session/cancel") {
          this.cancels.push(String(params.sessionId || ""));
          for (const resolve of this.pendingCancels.splice(0)) resolve();
        }
      }

      protected override async rpc<T = unknown>(
        method: string,
        params: Record<string, unknown>
      ): Promise<T> {
        if (method !== "session/prompt") return {} as T;
        this.promptCalls += 1;
        const sid = String(params.sessionId);
        const sub = this.subscribers.get(sid);
        if (this.promptCalls === 1) {
          queueMicrotask(() => {
            sub?.onUpdate({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
              },
            });
          });
          if (this.hangFirstRpc) {
            return await new Promise<T>((resolve) => {
              this.pendingCancels.push(() => resolve({ stopReason: "cancelled" } as T));
            });
          }
          return { stopReason: "end_turn" } as T;
        }
        if (this.failSecondAttempt) {
          queueMicrotask(() => {
            sub?.onUpdate({
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
              },
            });
          });
          return await new Promise<T>((resolve) => {
            this.pendingCancels.push(() => resolve({ stopReason: "cancelled" } as T));
          });
        }
        queueMicrotask(() => {
          sub?.onUpdate({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "정상 복구된 응답" },
          });
        });
        return { stopReason: "end_turn" } as T;
      }
    }

    // 1. Steer 400 -> cancel -> retry -> clean success without leaking error chunk
    const d1 = new FakeAgyDaemon();
    const deltas1: string[] = [];
    const res1 = await d1.runTurn({
      cwd: process.cwd(),
      prompt: "테스트",
      model: "gemini-4-neon-high",
      role: "primary",
      sessionId: "sid-1",
      steer: true,
      onDelta: (t) => deltas1.push(t),
    });
    assert.equal(d1.promptCalls, 2);
    assert.equal(d1.cancels.length, 1);
    assert.equal(res1.isError, false);
    assert.equal(res1.aborted, false);
    assert.equal(res1.response, "정상 복구된 응답");
    assert.equal(deltas1.join(""), "정상 복구된 응답");

    // 2. Repeated 400 on retry -> stops after 1 retry, hang guard cancels, returns isError: true
    const d2 = new FakeAgyDaemon();
    d2.failSecondAttempt = true;
    const res2 = await d2.runTurn({
      cwd: process.cwd(),
      prompt: "테스트",
      model: "gemini-4-neon-high",
      role: "primary",
      sessionId: "sid-1",
      steer: true,
    });
    assert.equal(d2.promptCalls, 2);
    assert.ok(d2.cancels.length >= 2);
    assert.equal(res2.isError, true);
    assert.equal(res2.aborted, false);
    assert.ok(isAgyInvalidArgumentError(res2.errorMessage || res2.response));

    // 3. Abort during recovery does not trigger second prompt
    const d3 = new FakeAgyDaemon(80);
    const ac = new AbortController();
    const p3 = d3.runTurn({
      cwd: process.cwd(),
      prompt: "테스트",
      model: "gemini-4-neon-high",
      role: "primary",
      sessionId: "sid-1",
      steer: true,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 15);
    const res3 = await p3;
    assert.equal(d3.promptCalls, 1);
    assert.equal(res3.aborted, true);
  });

  it("separates multi-step Claude text blocks with paragraph breaks and identifies subagent stream events", () => {
    const s1 = appendSeparatedStreamChunk("확인합니다.", "9,681커밋 릴리스입니다.", true);
    assert.equal(s1.sep, "\n\n");
    assert.equal(s1.next, "확인합니다.\n\n9,681커밋 릴리스입니다.");

    const s2 = appendSeparatedStreamChunk("확인합니다.\n", "다음 줄입니다.", true);
    assert.equal(s2.sep, "\n");
    assert.equal(s2.next, "확인합니다.\n\n다음 줄입니다.");

    const s3 = appendSeparatedStreamChunk("확인합니다.\n\n", "이미 분리됨", true);
    assert.equal(s3.sep, "");
    assert.equal(s3.next, "확인합니다.\n\n이미 분리됨");

    const s4 = appendSeparatedStreamChunk("확인합니다.", "\n이미 개행 시작", true);
    assert.equal(s4.sep, "");
    assert.equal(s4.next, "확인합니다.\n이미 개행 시작");

    const s5 = appendSeparatedStreamChunk("확인", "합니다.", false);
    assert.equal(s5.sep, "");
    assert.equal(s5.next, "확인합니다.");

    assert.equal(isClaudeSubagentEvent({ parent_tool_use_id: "toolu_123" }), true);
    assert.equal(isClaudeSubagentEvent({ parent_tool_use_id: null }), false);
    assert.equal(isClaudeSubagentEvent({}), false);
  });

  it("exposes defaultProvider, updates project default_provider, and registers bridge_close_session MCP tool", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-oss-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app } = createApp(dbPath);

    const provRes = await app.request("/api/providers");
    assert.equal(provRes.status, 200);
    const provJson = (await provRes.json()) as {
      providers: Array<{ id: string }>;
      defaultProvider: string;
    };
    assert.ok(["claude", "agy", "codex"].includes(provJson.defaultProvider));

    const { projects } = (await (await app.request("/api/projects")).json()) as {
      projects: Array<{ id: string; default_provider: string }>;
    };
    const pid = projects[0].id;
    const patchRes = await app.request(`/api/projects/${pid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_provider: "codex" }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { project: { default_provider: string } };
    assert.equal(patched.project.default_provider, "codex");

    const mcpSource = fs.readFileSync(path.join(process.cwd(), "server/mcp-bridge.ts"), "utf8");
    assert.ok(mcpSource.includes('name: "bridge_close_session"'));
    assert.ok(mcpSource.includes('if (name === "bridge_close_session")'));
    assert.ok(mcpSource.includes("/abort"));
    assert.ok(mcpSource.includes("BRIDGE_ENABLE_COMPUTER_USE"));
    assert.ok(mcpSource.includes("assertValidThreadId"));
  });

  it("blocks cross-port CSRF, case-variant secret paths, out-of-home roots, empty loopback IP, and computer_* auto-allow", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-hardening-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app } = createApp(dbPath);

    // 1. Cross-port Origin CSRF blocked (localhost:3000 -> :4173)
    const crossPort = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4173",
        Origin: "http://127.0.0.1:3000",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cwd: process.cwd() }),
    });
    assert.equal(crossPort.status, 403);

    // 2. Simple CORS text/plain CSRF blocked
    const textPlain = await app.request("/api/projects", {
      method: "POST",
      headers: {
        Host: "127.0.0.1:4173",
        Origin: "http://127.0.0.1:4173",
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ cwd: process.cwd() }),
    });
    assert.equal(textPlain.status, 415);

    // 3. macOS APFS case-insensitive secret path bypass blocked
    for (const secretPath of [
      path.join(os.homedir(), ".SSH", "config"),
      path.join(os.homedir(), ".AWS", "config"),
      path.join(os.homedir(), ".DOCKER", "config.json"),
      path.join(os.homedir(), ".zshrc"),
    ]) {
      const res = await app.request(`/api/files/read?path=${encodeURIComponent(secretPath)}`);
      assert.equal(res.status, 403, `expected 403 for ${secretPath}`);
    }

    // 4. Out-of-$HOME project registration and terminal creation blocked
    const badProj = await app.request("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: "/etc" }),
    });
    assert.equal(badProj.status, 403);

    const badTerm = await app.request("/api/terminals", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: "/etc" }),
    });
    assert.equal(badTerm.status, 403);

    // 5. Fail-closed loopback check and computer_* manual approval
    assert.equal(isLoopbackIp(""), false);
    assert.equal(isLoopbackIp(undefined), false);
    assert.equal(isLoopbackIp("127.0.0.1"), true);
    assert.equal(
      shouldAutoAllowAgyToolCall({
        name: "call_mcp_tool",
        args: { ServerName: "bridge", ToolName: "computer_click", Arguments: { x: 10, y: 10 } },
      }),
      false
    );
  });

  it("persists idle auto-compact settings and selects only eligible idle high-context threads", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-idle-compact-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app, db } = createApp(dbPath);

    // 1. Default settings + PATCH persistence + clamping
    const get1 = await app.request("/api/settings/idle-compact");
    assert.equal(get1.status, 200);
    const { settings: defSettings } = (await get1.json()) as {
      settings: { enabled: boolean; idleMinutes: number; minTokens: number };
    };
    assert.equal(defSettings.enabled, true);
    assert.equal(defSettings.idleMinutes, 54);
    assert.equal(defSettings.minTokens, 200_000);
    assert.equal((defSettings as { agyMinTokens?: number }).agyMinTokens, 400_000);

    const patchRes = await app.request("/api/settings/idle-compact", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, idleMinutes: 5, minTokens: 10_000 }),
    });
    assert.equal(patchRes.status, 200);
    const { settings: clamped } = (await patchRes.json()) as {
      settings: { enabled: boolean; idleMinutes: number; minTokens: number };
    };
    assert.equal(clamped.idleMinutes, 15);
    assert.equal(clamped.minTokens, 50_000);

    // Reset to 54m / 200k for candidate checks
    const settings = db.updateIdleCompactSettings({ enabled: true, idleMinutes: 54, minTokens: 200_000 });
    const proj = db.listProjects()[0];
    assert.ok(proj);
    const t = db.createThread({
      project_id: proj.id,
      title: "idle-test",
      primary_provider: "claude",
      primary_model: "opus",
    });
    db.updateThread(t.id, { primary_sid: "sid-idle-1" });
    const turn = db.createTurn({
      thread_id: t.id,
      role: "primary",
      provider: "claude",
      model: "opus",
      prompt: "hello",
      response: "done",
      status: "done",
      round: 1,
    });
    db.updateTurn(turn.id, { usage_json: JSON.stringify({ context_used: 260_000 }) });

    const createdMs = Date.parse(turn.created_at);
    const attempted = new Map<string, string>();

    // Too fresh (30m idle) -> skip
    assert.equal(
      findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: () => false,
        attemptedTurnByThread: attempted,
        nowMs: createdMs + 30 * 60_000,
      }),
      null
    );

    // Past 1h prompt-cache expiry (60m > 59m cap) -> skip
    assert.equal(
      findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: () => false,
        attemptedTurnByThread: attempted,
        nowMs: createdMs + 60 * 60_000,
      }),
      null
    );

    // Stale dormant session (10h idle) -> skip
    assert.equal(
      findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: () => false,
        attemptedTurnByThread: attempted,
        nowMs: createdMs + 600 * 60_000,
      }),
      null
    );

    // Busy thread -> skip
    assert.equal(
      findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: () => true,
        attemptedTurnByThread: attempted,
        nowMs: createdMs + 56 * 60_000,
      }),
      null
    );

    // Eligible (56m idle, 260k tokens) -> selected
    const picked = findIdleCompactCandidate({
      db,
      settings,
      isThreadBusy: () => false,
      attemptedTurnByThread: attempted,
      nowMs: createdMs + 56 * 60_000,
    });
    assert.ok(picked);
    assert.equal(picked.thread.id, t.id);
    assert.equal(picked.latestTurnId, turn.id);
    assert.equal(picked.idleMinutes, 56);
    assert.equal(picked.contextTokens, 260_000);

    // Already attempted on same turn -> skip
    attempted.set(t.id, turn.id);
    assert.equal(
      findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: () => false,
        attemptedTurnByThread: attempted,
        nowMs: createdMs + 58 * 60_000,
      }),
      null
    );
    attempted.clear();

    // Already compacted via CLI JSONL -> skip
    assert.equal(
      findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: () => false,
        attemptedTurnByThread: attempted,
        nowMs: createdMs + 56 * 60_000,
        inspectClaudeContext: () => ({
          contextUsed: 260_000,
          lastCompactedAt: new Date(createdMs + 10_000).toISOString(),
        }),
      }),
      null
    );

    // After system /compact turn is recorded -> latest turn is no longer primary, so skip
    db.createTurn({
      thread_id: t.id,
      role: "system",
      provider: null,
      model: null,
      prompt: "/compact",
      response: "done",
      status: "done",
      round: 0,
    });
    assert.equal(
      findIdleCompactCandidate({
        db,
        settings,
        isThreadBusy: () => false,
        attemptedTurnByThread: attempted,
        nowMs: createdMs + 60 * 60_000,
      }),
      null
    );
    db.close();
  });

  it("persists verify_recipient, classifies installed skills, and guards file desktop action routes", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-v020-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app, db } = createApp(dbPath);

    const { projects } = (await (await app.request("/api/projects")).json()) as {
      projects: Array<{ id: string; cwd: string }>;
    };
    assert.ok(projects.length > 0);
    const proj = projects[0];

    // 1. verify_recipient create & patch
    const createdRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        project_id: proj.id,
        title: "Pair v2 test",
        mode: "pair",
        auto_verify: true,
        allow_tests: false,
        verify_recipient: "user",
      }),
    });
    assert.equal(createdRes.status, 201);
    const created = (await createdRes.json()) as {
      thread: { id: string; verify_recipient: string; allow_tests: number };
    };
    assert.equal(created.thread.verify_recipient, "user");
    assert.equal(created.thread.allow_tests, 0);

    const patchedRes = await app.request(`/api/threads/${created.thread.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ verify_recipient: "agent", allow_tests: true }),
    });
    assert.equal(patchedRes.status, 200);
    const patched = (await patchedRes.json()) as {
      thread: { verify_recipient: string; allow_tests: number };
    };
    assert.equal(patched.thread.verify_recipient, "agent");
    assert.equal(patched.thread.allow_tests, 1);

    // 2. Skills endpoint returns source, invocation, and path fields
    const skillsRes = await app.request(`/api/skills?projectId=${encodeURIComponent(proj.id)}`);
    assert.equal(skillsRes.status, 200);
    const skillsJson = (await skillsRes.json()) as {
      skills: Array<{ name: string; source: string; invocation: string; path: string }>;
    };
    assert.ok(Array.isArray(skillsJson.skills));
    for (const sk of skillsJson.skills.slice(0, 5)) {
      assert.ok(["custom", "plugin", "project"].includes(sk.source));
      assert.ok(["auto", "manual"].includes(sk.invocation));
      assert.ok(typeof sk.path === "string" && sk.path.endsWith("SKILL.md"));
    }

    // 3. Desktop file action routes reject empty, out-of-home, and secret paths
    for (const route of ["/api/files/reveal", "/api/files/open", "/api/files/open-editor", "/api/files/copy-file"]) {
      const emptyRes = await app.request(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "" }),
      });
      assert.equal(emptyRes.status, 400, `expected 400 for empty path on ${route}`);

      const etcRes = await app.request(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/etc/hosts" }),
      });
      assert.equal(etcRes.status, 403, `expected 403 for /etc/hosts on ${route}`);

      const secretRes = await app.request(route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: path.join(os.homedir(), ".zshrc") }),
      });
      assert.equal(secretRes.status, 403, `expected 403 for ~/.zshrc on ${route}`);
    }

    db.close();
  });

  it("parses and builds interactive question answers for both Claude AskUserQuestion and AGY elicitation/create", () => {
    // 1. Claude AskUserQuestion single + multi-select + other
    const claudeQs = parseClaudeAskUserQuestions({
      questions: [
        {
          question: "Pick a color",
          header: "Color",
          multiSelect: false,
          options: [
            { label: "Red", description: "Warm" },
            { label: "Blue", description: "Cool" },
          ],
        },
        {
          question: "Pick features",
          multiSelect: true,
          options: [{ label: "A" }, { label: "B" }],
        },
      ],
    });
    assert.equal(claudeQs.length, 2);
    assert.equal(claudeQs[0].options[0].description, "Warm");
    const claudeAns = buildClaudeAskUserAnswers(
      claudeQs,
      JSON.stringify({
        __bridge_answers__: {
          "Pick a color": { selected: ["Blue"], other: "" },
          "Pick features": { selected: ["A", "B"], other: "C" },
        },
      })
    );
    assert.deepEqual(claudeAns, {
      "Pick a color": "Blue",
      "Pick features": "A, B, C",
    });
    assert.equal(buildClaudeAskUserAnswers(claudeQs, null), null);

    // 2. AGY elicitation/create single + multi-select + other
    const agyQs = parseAgyElicitationSchema({
      requestedSchema: {
        type: "object",
        properties: {
          q1: {
            type: "string",
            title: "Pick one",
            oneOf: [
              { const: "1", title: "Red" },
              { const: "2", title: "Blue" },
            ],
          },
          q1_other: { type: "string", title: "Other" },
          q2: {
            type: "array",
            title: "Pick many",
            items: {
              anyOf: [
                { const: "1", title: "X" },
                { const: "2", title: "Y" },
              ],
            },
          },
          q2_other: { type: "string", title: "Other" },
        },
      },
    });
    assert.equal(agyQs.length, 2);
    assert.equal(agyQs[0].multiSelect, false);
    assert.equal(agyQs[1].multiSelect, true);
    const agyContent = buildAgyElicitationContent(
      agyQs,
      JSON.stringify({
        __bridge_answers__: {
          q1: { selected: ["2"], other: "" },
          q2: { selected: ["1", "2"], other: "Z" },
        },
      })
    );
    assert.deepEqual(agyContent, { q1: "2", q2: ["1", "2"], q2_other: "Z" });
    assert.equal(shouldAutoAllowAgyToolCall({ name: "ask_question" }), false);
  });

  it("includes pendingPermissions and, for older windows, an empty decisionFlags in thread detail and reads worktree files via threadId", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-wt-test-"));
    const mainDir = path.join(tmpDir, "main");
    const wtDir = path.join(tmpDir, "wt");
    fs.mkdirSync(mainDir, { recursive: true });
    fs.mkdirSync(wtDir, { recursive: true });
    fs.writeFileSync(path.join(mainDir, "sample.txt"), "MAIN_CONTENT", "utf8");
    fs.writeFileSync(path.join(wtDir, "sample.txt"), "WORKTREE_CONTENT", "utf8");
    try {
      const dbPath = path.join(tmpDir, "bridge.sqlite");
      const { app, db } = createApp(dbPath);
      const proj = db.createProject({ name: "wt-proj", cwd: mainDir });
      const thread = db.createThread({
        project_id: proj.id,
        title: "wt-thread",
        worktree_path: wtDir,
        worktree_branch: "bridge/test",
      });

      const detailRes = await app.request(`/api/threads/${thread.id}`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as { pendingPermissions?: unknown[]; decisionFlags?: unknown[] };
      assert.ok(Array.isArray(detail.pendingPermissions));
      assert.deepEqual(detail.decisionFlags, []);

      const mainFileRes = await app.request(`/api/projects/${proj.id}/file?path=sample.txt`);
      assert.equal(mainFileRes.status, 200);
      const mainFile = (await mainFileRes.json()) as { content: string };
      assert.equal(mainFile.content, "MAIN_CONTENT");

      const wtFileRes = await app.request(`/api/projects/${proj.id}/file?path=sample.txt&threadId=${thread.id}`);
      assert.equal(wtFileRes.status, 200);
      const wtFile = (await wtFileRes.json()) as { content: string };
      assert.equal(wtFile.content, "WORKTREE_CONTENT");

      const dismissRes = await app.request(`/api/threads/${thread.id}/decision-flags/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(dismissRes.status, 200);
      assert.deepEqual(await dismissRes.json(), { ok: true, decisionFlags: [] });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("decodes upload data URLs strictly, keeps screenshots sharp, and drops a repeated send of the same draft", async () => {
    const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    const raw = Buffer.from(png1x1, "base64");
    // An empty media type (`data:;base64,`) used to slip past the prefix strip and be stored as garbage
    assert.deepEqual(decodeUploadData(`data:;base64,${png1x1}`), raw);
    assert.deepEqual(decodeUploadData(`data:image/png;base64,${png1x1}`), raw);
    assert.deepEqual(decodeUploadData(`data:image/png;name=a.png;base64,${png1x1}`), raw);
    assert.deepEqual(decodeUploadData(png1x1), raw);
    assert.equal(decodeUploadData("data:text/plain,hello"), null);
    assert.equal(decodeUploadData("data:;base64"), null);
    assert.equal(decodeUploadData("data:;base64,"), null);
    assert.equal(decodeUploadData("data:;base64,!!!notbase64"), null);

    // iPhone screenshot 1170x2532 at 2.2 MB (0.75 B/px) stays; a camera photo saved as PNG (2.4 B/px) is scaled
    assert.equal(isPhotoLikePng(2_222_620, 1170, 2532), false);
    assert.equal(isPhotoLikePng(12_278_928, 2600, 1950), true);
    assert.equal(isPhotoLikePng(12_000_000, 2000, 2000), false); // within 2048 px
    assert.equal(isPhotoLikePng(1_900_000, 3000, 400), false); // small file

    const dbPath = path.join(os.tmpdir(), `bridge-dedupe-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app, orchestrator } = createApp(dbPath);
    const sent: string[] = [];
    orchestrator.sendUserMessage = (async (_id: string, prompt: string) => {
      sent.push(prompt);
    }) as typeof orchestrator.sendUserMessage;

    const upBroken = await app.request("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "a.jpg", dataBase64: "data:;base64,!!!" }),
    });
    assert.equal(upBroken.status, 400);
    const upEmptyType = await app.request("/api/uploads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "shot.png", dataBase64: `data:;base64,${png1x1}` }),
    });
    assert.equal(upEmptyType.status, 200);
    const stored = (await upEmptyType.json()) as { path: string };
    tmpFiles.push(stored.path);
    assert.deepEqual(fs.readFileSync(stored.path), raw);

    const projects = ((await (await app.request("/api/projects")).json()) as { projects: Array<{ id: string }> }).projects;
    const threadRes = await app.request("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ project_id: projects[0].id, title: "dedupe", mode: "single", primary_provider: "claude" }),
    });
    const { thread } = (await threadRes.json()) as { thread: { id: string } };
    const send = (body: Record<string, unknown>) =>
      app.request(`/api/threads/${thread.id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const first = await send({ prompt: "hello", clientMessageId: "draft-aaaa-1111" });
    assert.equal(first.status, 202);
    const again = await send({ prompt: "hello", clientMessageId: "draft-aaaa-1111" });
    assert.equal(again.status, 202);
    assert.equal(((await again.json()) as { duplicate?: boolean }).duplicate, true);
    const other = await send({ prompt: "hello", clientMessageId: "draft-bbbb-2222" });
    assert.equal(((await other.json()) as { duplicate?: boolean }).duplicate, undefined);
    // No id (MCP senders, older clients): every send goes through as before
    await send({ prompt: "plain" });
    await send({ prompt: "plain" });
    assert.deepEqual(sent, ["hello", "hello", "plain", "plain"]);
  });
});
