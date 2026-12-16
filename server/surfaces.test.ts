import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  findSurfaceAction,
  formatSurfaceActionPrompt,
  sanitizeSurfaceId,
  sanitizeSurfaceNodes,
} from "./surfaces.js";
import { createApp } from "./index.js";

const tmpFiles: string[] = [];

afterEach(() => {
  for (const f of tmpFiles.splice(0)) {
    fs.rmSync(f, { force: true });
    fs.rmSync(`${f}-wal`, { force: true });
    fs.rmSync(`${f}-shm`, { force: true });
  }
});

describe("Bridge Surface Block Protocol", () => {
  it("sanitizes declarative nodes, drops unknown types, and caps nesting depth", () => {
    assert.equal(sanitizeSurfaceId("review-card:1.0_a"), "review-card:1.0_a");
    assert.equal(sanitizeSurfaceId("bad id with space"), null);
    assert.equal(sanitizeSurfaceId("../escape"), null);

    const nodes = sanitizeSurfaceNodes([
      { type: "script", code: "alert(1)" },
      { type: "metric", items: [{ label: "Latency", value: "120ms", delta: "-30ms", tone: "ok" }] },
      {
        type: "table",
        columns: ["File", "Status"],
        rows: [["server/surfaces.ts", "new", "extra-ignored"]],
      },
      {
        type: "checklist",
        items: [
          { id: "c1", label: "Check API", checked: false },
          { id: "c1", label: "Duplicate id dropped", checked: true },
          { id: "c2", label: "Run tests", checked: true },
        ],
      },
      {
        type: "diff",
        file: "server/index.ts",
        lines: ["@@ -1,2 +1,3 @@", "+added line", "-removed line", " context"],
      },
      {
        type: "section",
        title: "L1",
        children: [
          {
            type: "section",
            title: "L2",
            children: [
              {
                type: "section",
                title: "L3",
                children: [{ type: "section", title: "L4-dropped", children: [{ type: "text", text: "too deep" }] }],
              },
              { type: "text", text: "kept at depth 2" },
            ],
          },
        ],
      },
    ]);

    assert.equal(nodes.length, 5);
    assert.equal(nodes[0].type, "metric");
    assert.equal(nodes[1].type, "table");
    if (nodes[1].type === "table") {
      assert.deepEqual(nodes[1].rows, [["server/surfaces.ts", "new"]]);
    }
    assert.equal(nodes[2].type, "checklist");
    if (nodes[2].type === "checklist") {
      assert.equal(nodes[2].items.length, 2);
    }
    assert.equal(nodes[3].type, "diff");
    if (nodes[3].type === "diff") {
      assert.deepEqual(
        nodes[3].lines.map((l) => l.kind),
        ["hunk", "add", "del", "ctx"]
      );
    }
    assert.equal(nodes[4].type, "section");
    if (nodes[4].type === "section") {
      assert.equal(nodes[4].children.length, 1);
      const l2 = nodes[4].children[0];
      assert.equal(l2.type, "section");
      if (l2.type === "section") {
        // L3 had only L4-dropped so L3 itself became empty and was pruned, leaving only the depth-2 text node.
        assert.deepEqual(l2.children, [{ type: "text", text: "kept at depth 2" }]);
      }
    }
  });

  it("formats structured action prompts with checklist state and payload", () => {
    const nodes = sanitizeSurfaceNodes([
      {
        type: "checklist",
        items: [
          { id: "a", label: "타입체크", checked: false },
          { id: "b", label: "문서 갱신", checked: true },
        ],
      },
      {
        type: "actions",
        items: [{ id: "apply", label: "적용 진행", payload: { mode: "squash" } }],
      },
    ]);
    const action = findSurfaceAction(nodes, "apply");
    assert.ok(action);
    const prompt = formatSurfaceActionPrompt({
      surface: {
        surface_id: "merge-plan",
        title: "병합 계획",
        nodes_json: JSON.stringify(nodes),
        state_json: JSON.stringify({ checked: { a: true, b: false } }),
      },
      action,
      note: "테스트 통과 후 진행",
    });
    assert.match(prompt, /\[Surface 액션: 병합 계획\]/);
    assert.match(prompt, /"mode":"squash"/);
    assert.match(prompt, /- \[x\] 타입체크/);
    assert.match(prompt, /- \[ \] 문서 갱신/);
    assert.match(prompt, /추가 메모: 테스트 통과 후 진행/);
  });

  it("persists upsert/patch/toggle/dismiss via HTTP API, includes surfaces in thread detail, and registers MCP tool", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-surface-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app, db, orchestrator } = createApp(dbPath);

    const proj = db.createProject({ name: "demo", cwd: os.tmpdir(), default_mode: "single", default_provider: "claude" });
    const thread = db.createThread({ project_id: proj.id, title: "Surface Test" });

    // Upsert surface
    const createRes = await app.request(`/api/threads/${thread.id}/surfaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        surfaceId: "plan-1",
        title: "리팩터 체크리스트",
        kind: "checklist",
        nodes: [
          {
            type: "checklist",
            items: [{ id: "step-1", label: "스키마 추가", checked: false }],
          },
          {
            type: "actions",
            items: [{ id: "go", label: "계속 진행", prompt: "체크된 항목 기준으로 진행해 주세요.", style: "primary" }],
          },
        ],
      }),
    });
    assert.equal(createRes.status, 201);

    // Patch surface (appendNodes preserves existing nodes and updates in place)
    const patchRes = await app.request(`/api/threads/${thread.id}/surfaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        surfaceId: "plan-1",
        mode: "patch",
        appendNodes: [{ type: "text", text: "추가 안내 문구", tone: "muted" }],
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchedJson = (await patchRes.json()) as { surface: { nodes_json: string } };
    assert.equal(JSON.parse(patchedJson.surface.nodes_json).length, 3);

    // Toggle checklist item persists state without triggering a run
    const toggleRes = await app.request(`/api/threads/${thread.id}/surfaces/plan-1/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "toggle_check", itemId: "step-1", checked: true }),
    });
    assert.equal(toggleRes.status, 200);

    // Thread detail includes active surface with updated state
    const detailRes = await app.request(`/api/threads/${thread.id}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as {
      surfaces: Array<{ surface_id: string; state_json: string }>;
    };
    assert.equal(detail.surfaces.length, 1);
    assert.equal(detail.surfaces[0].surface_id, "plan-1");
    assert.equal(JSON.parse(detail.surfaces[0].state_json).checked["step-1"], true);

    // Trigger action dispatches formatted prompt through orchestrator
    let dispatchedPrompt = "";
    orchestrator.sendUserMessage = (async (_tid: string, prompt: string) => {
      dispatchedPrompt = prompt;
    }) as typeof orchestrator.sendUserMessage;

    const triggerRes = await app.request(`/api/threads/${thread.id}/surfaces/plan-1/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "trigger", actionId: "go" }),
    });
    assert.equal(triggerRes.status, 202);
    assert.match(dispatchedPrompt, /체크된 항목 기준으로 진행해 주세요\./);
    assert.match(dispatchedPrompt, /- \[x\] 스키마 추가/);

    // Dismiss hides surface from active list
    const dismissRes = await app.request(`/api/threads/${thread.id}/surfaces/plan-1/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "dismiss" }),
    });
    assert.equal(dismissRes.status, 200);

    const detailAfter = (await (await app.request(`/api/threads/${thread.id}`)).json()) as {
      surfaces: unknown[];
    };
    assert.equal(detailAfter.surfaces.length, 0);

    // MCP tool registration check
    const mcpSource = fs.readFileSync(path.join(process.cwd(), "server/mcp-bridge.ts"), "utf8");
    assert.ok(mcpSource.includes('name: "bridge_render_surface"'));
    assert.ok(mcpSource.includes('if (name === "bridge_render_surface")'));
  });

  it("rejects invalid surfaceId, removes surface in remove mode, and queues action when thread is busy", async () => {
    const dbPath = path.join(os.tmpdir(), `bridge-surface-edge-${Date.now()}.sqlite`);
    tmpFiles.push(dbPath);
    const { app, db, orchestrator } = createApp(dbPath);

    const proj = db.createProject({ name: "demo", cwd: os.tmpdir(), default_mode: "single", default_provider: "claude" });
    const thread = db.createThread({ project_id: proj.id, title: "Busy Surface Test" });

    const badRes = await app.request(`/api/threads/${thread.id}/surfaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ surfaceId: "../bad", nodes: [{ type: "text", text: "hi" }] }),
    });
    assert.equal(badRes.status, 400);

    const okRes = await app.request(`/api/threads/${thread.id}/surfaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        surfaceId: "busy-card",
        title: "진행 카드",
        nodes: [{ type: "actions", items: [{ id: "next", label: "다음 단계" }] }],
      }),
    });
    assert.equal(okRes.status, 201);

    // Simulate busy thread that cannot steer: action must enqueue instead of throwing
    orchestrator.isRunning = () => true;
    orchestrator.canSteer = () => false;

    const triggerBusy = await app.request(`/api/threads/${thread.id}/surfaces/busy-card/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "trigger", actionId: "next" }),
    });
    assert.equal(triggerBusy.status, 202);
    const triggerJson = (await triggerBusy.json()) as { queued: boolean; position: number };
    assert.equal(triggerJson.queued, true);
    assert.equal(triggerJson.position, 1);

    const queueRes = await app.request(`/api/threads/${thread.id}/queue`);
    const queueJson = (await queueRes.json()) as { queue: Array<{ prompt: string }> };
    assert.equal(queueJson.queue.length, 1);
    assert.match(queueJson.queue[0].prompt, /\[Surface 액션: 진행 카드\]/);

    // Remove mode deletes the surface cleanly
    const removeRes = await app.request(`/api/threads/${thread.id}/surfaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ surfaceId: "busy-card", mode: "remove" }),
    });
    assert.equal(removeRes.status, 200);
    assert.equal(db.listSurfaces(thread.id, true).length, 0);
  });
});
