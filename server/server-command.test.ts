// scripts/server/bridge, the command for a Mac without a window. Never as root here: what needs root has to stop.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const SCRIPT = path.resolve("scripts/server/bridge");
const source = fs.readFileSync(SCRIPT, "utf8");
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-command-")));
const home = path.join(dir, "installed");
/** The same script, looking for its servers in a folder of this test. */
const copy = path.join(dir, "bridge");
const sh = (file: string, args: string[], env: Record<string, string> = {}) => {
  const res = spawnSync("/bin/sh", [file, ...args], { encoding: "utf8", timeout: 20_000, env: { ...process.env, ...env } });
  return { status: res.status, text: res.stdout + res.stderr };
};
const user = os.userInfo().username;
const data = path.join(dir, "data");
const app = path.join(dir, "app");

before(() => {
  fs.writeFileSync(copy, source.replace("HOME_DIR=/Library/BridgeServer", `HOME_DIR=${home}`).replace("sleep 5; done", "sleep 0.2; done"));
  fs.mkdirSync(path.join(home, "work"), { recursive: true });
  fs.mkdirSync(path.join(app, "dist-server"), { recursive: true });
  fs.writeFileSync(path.join(app, "dist-server/index.mjs"), "console.log(JSON.stringify({ cwd: process.cwd(), env: process.env }));\n");
  fs.writeFileSync(path.join(home, "work/config"), `user=${user}\nport=4999\napp=${app}\ndata=${data}\nnode=${process.execPath}\nowner=me@example.com\nhttps=0\n`);
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("the bridge command", () => {
  it("is valid shell and stops without root before it does anything", { skip: process.getuid!() === 0 }, () => {
    assert.equal(spawnSync("/bin/sh", ["-n", SCRIPT]).status, 0);
    for (const args of [["install", "work", "--user", user], ["uninstall", "work"], ["allow", "work", "123456"], ["remove", "work", "phone"], ["cert"]]) {
      const res = sh(copy, args);
      assert.equal(res.status, 1, args[0]);
      assert.match(res.text, /sudo/, args[0]);
    }
    assert.ok(fs.existsSync(path.join(home, "work/config")));
  });

  it("deletes only by names that cannot be empty, and never the data folder", () => {
    const deletes = source.split("\n").filter((l) => /\brm\b|\brmdir\b|-delete/.test(l) && !l.trim().startsWith("#"));
    assert.ok(deletes.length >= 5);
    for (const line of deletes) {
      assert.match(line, /"\$\{(?:HOME_DIR|DAEMONS):\?\}\//, line);
      assert.doesNotMatch(line, /rm -[a-z]*r|\$\{?DATA/, line);
    }
  });

  it("takes no name that leads out of its folder", () => {
    for (const name of ["", "../work", "a/b", "-x", "A", "x".repeat(21)]) assert.equal(sh(copy, ["logs", name]).status, 1, name);
    assert.match(sh(copy, ["logs", "other"]).text, /'other' 서버가 없습니다/);
    assert.match(sh(copy, ["list"]).text, /^work: 답 없음, 계정 /);
  });

  it("writes job files launchd can read", () => {
    const body = source.slice(0, source.indexOf("\ncmd=${1:-}"));
    for (const call of ["server_plist work someone", "cert_plist"]) {
      const file = path.join(dir, "job.sh");
      fs.writeFileSync(file, `${body}\n${call}\n`);
      const plist = spawnSync("/bin/sh", [file], { encoding: "utf8" }).stdout;
      assert.equal(spawnSync("/usr/bin/plutil", ["-lint", "-"], { input: plist }).status, 0, call);
      assert.match(plist, /<string>\/Library\/BridgeServer\/bridge<\/string>/);
    }
  });

  it("starts the server only once its data folder is there, with settings the user's files cannot change", async () => {
    const job = spawn("/bin/sh", [copy, "run", "work"], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", BRIDGE_TRUST_LOCAL: "1" } });
    const ended = new Promise<number | null>((r) => job.once("exit", r));
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(fs.existsSync(data), false, "no new data folder while the volume is not open");
    fs.mkdirSync(data);
    fs.writeFileSync(path.join(data, "server.env"), "MY_TOKEN=a=b c\nBRIDGE_TRUST_LOCAL=1\nBRIDGE_OWNER_NOTES=/tmp\nBRIDGE_SUPERVISED=0\nnot a line\n");
    fs.writeFileSync(path.join(data, ".bridge-server"), "work\n");
    assert.equal(await ended, 0);
    const { cwd, env } = JSON.parse(fs.readFileSync(path.join(data, "logs/server.log"), "utf8")) as { cwd: string; env: Record<string, string> };
    assert.equal(cwd, app);
    assert.equal(env.MY_TOKEN, "a=b c");
    assert.equal(env.BRIDGE_TRUST_LOCAL, undefined);
    assert.deepEqual(
      [env.PORT, env.BRIDGE_DATA_DIR, env.BRIDGE_SUPERVISED, env.BRIDGE_SERVER_NAME, env.BRIDGE_OWNER_NOTES, env.BRIDGE_TAILSCALE_OWNER, env.HOME],
      ["4999", data, "1", "work", `${home}/work/notes`, "me@example.com", os.userInfo().homedir]
    );
  });
});
