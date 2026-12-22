import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
// @ts-expect-error plain .mjs script without types
import { swapLiveDirs } from "../scripts/dist-swap.mjs";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-swap-"));
  const nextDir = path.join(root, ".build/next");
  const prevDir = path.join(root, ".build/prev");
  const put = (dir: string, text: string) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "v.txt"), text);
  };
  put(path.join(root, "dist"), "old web");
  put(path.join(root, "dist-server"), "old server");
  put(path.join(nextDir, "dist"), "new web");
  put(path.join(nextDir, "dist-server"), "new server");
  const read = (name: string) => fs.readFileSync(path.join(root, name, "v.txt"), "utf8");
  return { root, nextDir, prevDir, read, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("swap puts both new folders in place and commit removes the leftovers", () => {
  const s = setup();
  const swap = swapLiveDirs(s);
  assert.deepEqual([s.read("dist"), s.read("dist-server")], ["new web", "new server"]);
  swap.commit();
  assert.equal(fs.existsSync(s.nextDir) || fs.existsSync(s.prevDir), false);
  s.done();
});

test("rollback after a failed app swap restores the old pair", () => {
  const s = setup();
  swapLiveDirs(s).rollback();
  assert.deepEqual([s.read("dist"), s.read("dist-server")], ["old web", "old server"]);
  s.done();
});

test("a missing build leaves the live folders untouched", () => {
  const s = setup();
  fs.rmSync(path.join(s.nextDir, "dist-server"), { recursive: true });
  assert.throws(() => swapLiveDirs(s), /missing/);
  assert.deepEqual([s.read("dist"), s.read("dist-server")], ["old web", "old server"]);
  s.done();
});

test("a failure halfway puts the first folder back", () => {
  const s = setup();
  const rename = fs.renameSync;
  let calls = 0;
  fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
    calls += 1;
    if (calls === 4) throw new Error("disk full");
    return rename(a, b);
  }) as typeof fs.renameSync;
  try {
    assert.throws(() => swapLiveDirs(s), /disk full/);
  } finally {
    fs.renameSync = rename;
  }
  assert.deepEqual([s.read("dist"), s.read("dist-server")], ["old web", "old server"]);
  s.done();
});
