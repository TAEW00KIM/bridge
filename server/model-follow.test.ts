import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { BridgeDB } from "./db.js";
import { followNewModels, newestByFamily, splitModelId } from "./model-follow.js";
import { pickDefaultAgyModel } from "./providers.js";

const ids = (...list: string[]) => list.map((id) => ({ id, label: id, desc: "" }));
const tmpDb = () => new BridgeDB(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-follow-")), "b.sqlite"));

describe("model follow", () => {
  it("splits the version out of every id style the CLIs use", () => {
    assert.deepEqual(splitModelId("gemini-4-neon-high"), { family: "gemini-neon-high", version: [4] });
    assert.deepEqual(splitModelId("gpt-6.10-sol"), { family: "gpt-sol", version: [6, 10] });
    assert.deepEqual(splitModelId("claude-opus-5-5-high"), { family: "claude-opus-high", version: [5, 5] });
    assert.deepEqual(splitModelId("claude-sonnet-4-20250514"), { family: "claude-sonnet-20250514", version: [4] });
    assert.deepEqual(newestByFamily(ids("gpt-6.9-sol", "gpt-6.10-sol", "gemini-helium-high")), { "gpt-sol": "gpt-6.10-sol" });
  });

  it("picks the newest Neon High for new sessions", () => {
    assert.equal(pickDefaultAgyModel(ids("gemini-4-neon-high", "gemini-4.5-neon-high", "gemini-5-carbon-high")), "gemini-4.5-neon-high");
    assert.equal(pickDefaultAgyModel(ids("gemini-9-other")), "gemini-9-other");
  });

  it("moves sessions on the newest model, leaves older picks and other providers alone", () => {
    const db = tmpDb();
    const project = db.createProject({ name: "p", cwd: os.tmpdir() });
    const make = (primary_provider: "agy" | "codex", primary_model: string, verifier_model = "gpt-6.2-sol") =>
      db.createThread({ project_id: project.id, primary_provider, primary_model, verifier_provider: "codex", verifier_model }).id;
    const newest = make("codex", "gpt-6.2-sol");
    const pinnedOld = make("codex", "gpt-6.1-sol", "gpt-6.1-sol");
    const neon = make("agy", "gemini-4-neon-high");
    const before = db.getThread(newest)!.updated_at;
    const catalog = ids("gpt-6.2-sol", "gpt-6.1-sol");
    const moved: string[] = [];
    const run = (models: ReturnType<typeof ids>, enabled = true) =>
      followNewModels(db, "codex", models, { enabled, moveDefault: (m) => moved.push(m.to) });

    assert.deepEqual(run(catalog), [], "first read only records");
    assert.deepEqual(run([]), []);
    assert.deepEqual(run([...ids("gpt-7-sol"), ...catalog]), [{ from: "gpt-6.2-sol", to: "gpt-7-sol", threads: 2 }]);
    assert.deepEqual(moved, ["gpt-7-sol"]);
    assert.equal(db.getThread(newest)!.primary_model, "gpt-7-sol");
    assert.equal(db.getThread(newest)!.verifier_model, "gpt-7-sol");
    assert.equal(db.getThread(newest)!.updated_at, before, "the sidebar order does not change");
    assert.equal(db.getThread(pinnedOld)!.primary_model, "gpt-6.1-sol");
    assert.equal(db.getThread(neon)!.primary_model, "gemini-4-neon-high");
    assert.equal(db.getThread(neon)!.verifier_model, "gpt-7-sol");

    // a catalog that briefly loses the new model must not move anything back or repeat the move
    assert.deepEqual(run(catalog), []);
    assert.deepEqual(run([...ids("gpt-7-sol"), ...catalog]), []);

    // switched off: records the new model without touching sessions, and does not catch up later
    assert.deepEqual(run(ids("gpt-8-sol"), false), []);
    assert.deepEqual(run(ids("gpt-8-sol")), []);
    assert.equal(db.getThread(newest)!.primary_model, "gpt-7-sol");
  });
});
