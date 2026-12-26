import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { inspectProjectEnv } from "./env-inspect.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-env-"));
const saved = process.env.HOME;
process.env.HOME = home;
after(() => {
  process.env.HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});

it("lists rule files only some people keep where they exist, and the usual ones always", () => {
  const labels = () => {
    const env = inspectProjectEnv(home);
    return [...env.claude.rules, ...env.agy.rules].map((r) => r.label);
  };
  const usual = ["전역 CLAUDE.md", "프로젝트 CLAUDE.md", "프로젝트 CLAUDE.local.md", "전역 ~/.gemini/GEMINI.md", "프로젝트 GEMINI.md"];
  assert.deepEqual(labels(), usual);
  fs.mkdirSync(path.join(home, ".claude/refs"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude/refs/tool-ops.md"), "x");
  assert.ok(labels().includes("도구 매뉴얼 tool-ops.md"));
});
