import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatDiagnosticsForVerify,
  parseGoVetDiagnostics,
  parseRuffDiagnostics,
  parseTscDiagnostics,
  runProjectDiagnostics,
} from "./diagnostics.js";
import { createApp } from "./index.js";

const tmpPaths: string[] = [];

afterEach(() => {
  for (const p of tmpPaths.splice(0)) {
    fs.rmSync(p, { recursive: true, force: true });
    fs.rmSync(`${p}-wal`, { force: true });
    fs.rmSync(`${p}-shm`, { force: true });
  }
});

describe("lightweight static diagnostics", () => {
  it("parses tsc, go vet, and ruff diagnostic output", () => {
    const tsc = parseTscDiagnostics(
      [
        "server/index.ts(1685,45): error TS2353: Object literal may only specify known properties.",
        "src/App.tsx(12,3): warning TS6133: 'x' is declared but its value is never read.",
      ].join("\n")
    );
    assert.equal(tsc.length, 2);
    assert.deepEqual(tsc[0], {
      file: "server/index.ts",
      line: 1685,
      col: 45,
      severity: "error",
      code: "TS2353",
      message: "Object literal may only specify known properties.",
      tool: "tsc",
    });
    assert.equal(tsc[1].severity, "warn");

    const govet = parseGoVetDiagnostics("./pkg/api.go:42:10: unreachable code");
    assert.equal(govet.length, 1);
    assert.equal(govet[0].file, "pkg/api.go");
    assert.equal(govet[0].line, 42);

    const ruff = parseRuffDiagnostics("app/main.py:12:5: F401 `os` imported but unused");
    assert.equal(ruff.length, 1);
    assert.equal(ruff[0].code, "F401");
    assert.equal(ruff[0].severity, "error");
  });

  it("formats clean and failing diagnostic reports for verifier prompts", () => {
    const clean = formatDiagnosticsForVerify({
      cwd: "/tmp/demo",
      ranTools: ["tsc"],
      items: [],
      errorCount: 0,
      warnCount: 0,
      durationMs: 420,
      checkedAt: "2026-12-16T00:00:00.000Z",
      truncated: false,
    });
    assert.match(clean, /오류 0건 \(통과\)/);

    const failing = formatDiagnosticsForVerify({
      cwd: "/tmp/demo",
      ranTools: ["tsc"],
      items: [
        {
          file: "src/a.ts",
          line: 10,
          col: 2,
          severity: "error",
          code: "TS2322",
          message: "Type 'string' is not assignable to type 'number'.",
          tool: "tsc",
        },
      ],
      errorCount: 1,
      warnCount: 0,
      durationMs: 500,
      checkedAt: "2026-12-16T00:00:00.000Z",
      truncated: false,
    });
    assert.match(failing, /오류 1건/);
    assert.match(failing, /src\/a\.ts:10 \[TS2322\]/);
  });

  it("runs real tsc diagnostics on the current repo and serves POST /api/threads/:id/diagnostics/run", async () => {
    const direct = await runProjectDiagnostics(process.cwd(), [" M server/diagnostics.ts"]);
    assert.ok(direct);
    assert.ok(direct.ranTools.includes("tsc"));
    assert.equal(direct.errorCount, 0);

    const dbPath = path.join(os.tmpdir(), `bridge-diag-${Date.now()}.sqlite`);
    tmpPaths.push(dbPath);
    const { app, db } = createApp(dbPath);
    const proj = db.createProject({
      name: "bridge",
      cwd: process.cwd(),
      default_mode: "single",
      default_provider: "claude",
    });
    const thread = db.createThread({ project_id: proj.id, title: "Diag Test" });

    const runRes = await app.request(`/api/threads/${thread.id}/diagnostics/run`, { method: "POST" });
    assert.equal(runRes.status, 200);
    const runJson = (await runRes.json()) as { ok: boolean; diagnostics: { ranTools: string[]; errorCount: number } | null };
    assert.equal(runJson.ok, true);
    assert.ok(runJson.diagnostics?.ranTools.includes("tsc"));
    assert.equal(runJson.diagnostics?.errorCount, 0);

    const detailRes = await app.request(`/api/threads/${thread.id}`);
    const detailJson = (await detailRes.json()) as { diagnostics: { errorCount: number } | null };
    assert.equal(detailJson.diagnostics?.errorCount, 0);
  });
});
