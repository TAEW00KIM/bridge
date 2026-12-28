import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { homeFile, openDefault, openInEditor, runsWhenOpened, type OpenResult } from "../electron/open-file.cjs";
import { findFile, homePathsIn, type FindInput } from "./find-file.js";
import { createApp } from "./index.js";

const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bridge-find-")));
const home = path.join(top, "home");
const at = (...p: string[]) => path.join(home, ...p);
const put = (file: string, body = "x", mode = 0o644) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, mode);
  return file;
};
const site = at("Projects/site");
const shared = at("Projects/shared");
const studio = at("Studio/cut");

before(() => {
  put(path.join(site, "media/hero.mp4"));
  put(path.join(site, "public/clips/intro.mp4"));
  put(path.join(shared, "renders/loop.mp4"));
  put(path.join(studio, "renders/loop.mp4"));
  put(path.join(studio, "renders/final.mp4"), "12345");
  put(path.join(studio, "renders", "예고편.mp4".normalize("NFD")));
  put(path.join(studio, "renders/a #1 50%.mp4"));
  put(path.join(studio, "secret.key"));
});
after(() => fs.rmSync(top, { recursive: true, force: true }));

const find = (wanted: string, over: Partial<FindInput> = {}) =>
  findFile({
    wanted, base: site, project: site, extras: [shared], texts: ["컷은 `~/Studio/cut/renders/other.mp4`에 있습니다."], home,
    isSecret: (f) => f.endsWith(".key"), mayTell: () => true, ...over,
  });
const paths = async (...a: Parameters<typeof find>) => {
  const res = await find(...a);
  return [res.state, ...res.files.map((f) => f.path)];
};

describe("finding a file named by the end of its path", () => {
  it("takes the project folder first, then the folders the conversation names", async () => {
    assert.deepEqual(await paths("media/hero.mp4"), ["found", path.join(site, "media/hero.mp4")]);
    // The page has already put the project folder in front of it.
    for (const wanted of ["renders/final.mp4", path.join(site, "renders/final.mp4")]) {
      const res = await find(wanted);
      assert.deepEqual([res.state, res.files], ["found", [{ path: path.join(studio, "renders/final.mp4"), shown: "~/Studio/cut/renders/final.mp4", size: 5 }]]);
    }
    assert.equal((await find("renders/final.mp4", { texts: [] })).state, "none");
  });

  it("finds an end inside a registered folder, and only a whole one", async () => {
    assert.deepEqual(await paths("clips/intro.mp4"), ["found", path.join(site, "public/clips/intro.mp4")]);
    for (const w of ["lips/intro.mp4", "clips/ntro.mp4", "other/intro.mp4"]) assert.equal((await find(w)).state, "none", w);
  });

  it("asks when there are several, and says where it looked when there is none", async () => {
    assert.deepEqual((await paths("renders/loop.mp4")).sort(), [path.join(shared, "renders/loop.mp4"), path.join(studio, "renders/loop.mp4"), "several"].sort());
    const none = await find("renders/old.mp4");
    assert.equal(none.state, "none");
    assert.deepEqual(none.searched, ["~/Projects/site", "~/Projects/shared", "~/Studio/cut/renders", "~/Studio/cut", "~/Studio"]);
  });

  it("reads Korean names in either form as the same", async () => {
    for (const form of ["NFC", "NFD"]) assert.equal((await find("renders/예고편.mp4".normalize(form))).state, "found", form);
    put(path.join(site, "public/영상/첫 화면.mp4".normalize("NFD")));
    assert.equal((await find("영상/첫 화면.mp4".normalize("NFC"))).state, "found");
  });

  it("keeps to the home folder, away from secrets, and to what the asker may hear of", async () => {
    put(path.join(top, "outside/renders/x.mp4"));
    fs.symlinkSync(path.join(top, "outside"), path.join(studio, "link"));
    assert.equal((await find("renders/x.mp4", { texts: [`${top}/outside/renders/a.mp4`, "`~/Studio/cut/link/a.mp4`"] })).state, "none");
    assert.equal((await find("link/renders/x.mp4")).state, "none");
    assert.equal((await find("../../../outside/renders/x.mp4")).state, "none");
    assert.equal((await find("cut/secret.key")).state, "secret");
    const phone = { mayTell: (f: string) => f.startsWith(site) || f.startsWith(shared) };
    const res = await find("renders/final.mp4", phone);
    assert.equal(res.state, "none");
    assert.ok(!res.searched.some((d) => d.includes("Studio")));
    assert.deepEqual(await paths("renders/loop.mp4", phone), ["found", path.join(shared, "renders/loop.mp4")]);
  });

  it("does not open the only one it met when it had to stop looking", async () => {
    const big = at("Projects/big");
    put(path.join(big, "a/clips/one.mp4"));
    for (let i = 0; i < 30; i++) put(path.join(big, `a/b/c/${i}.txt`));
    put(path.join(big, "a/b/c/d/e.txt"));
    const limited = (entries: number) => paths("clips/one.mp4", { base: big, project: big, extras: [], texts: [], limits: { entries, ms: 5000 } });
    assert.deepEqual(await limited(1000), ["found", path.join(big, "a/clips/one.mp4")]);
    assert.deepEqual(await limited(10), ["several", path.join(big, "a/clips/one.mp4")]);
  });

  it("means the session's own copy when the project folder has the same file", async () => {
    const tree = path.join(site, ".bridge-worktrees/t1");
    put(path.join(tree, "public/clips/intro.mp4"));
    assert.deepEqual(await paths("clips/intro.mp4", { base: tree, project: site }), ["found", path.join(tree, "public/clips/intro.mp4")]);
  });

  it("counts a same-named file of a registered folder, also of one inside another", async () => {
    put(path.join(shared, "public/clips/both.mp4"));
    put(path.join(site, "public/clips/both.mp4"));
    assert.equal((await find("clips/both.mp4")).state, "several");
    put(path.join(site, "a/b/c.mp4"));
    assert.deepEqual(await paths("b/c.mp4", { extras: [path.join(site, "a/b")] }), ["found", path.join(site, "a/b/c.mp4")]);
  });

  it("takes a bare name from the named folders only, not from those above", async () => {
    put(at("Studio/notes.md"));
    assert.equal((await find("notes.md")).state, "none");
    put(path.join(studio, "renders/list.md"));
    assert.equal((await find("list.md")).state, "found");
  });

  it("does not touch the data of other apps", async () => {
    put(at("Library/Containers/app/renders/box.mp4"));
    assert.equal((await find("renders/box.mp4", { texts: ["`~/Library/Containers/app/renders/a.mp4`"] })).state, "none");
  });

  it("reads whole paths out of a text", () => {
    const got = homePathsIn(`\`~/내 문서/a b.md:12\`, [x](${home}/c%20d/e.mp4), ${home}/f/g.mp4. https://x.dev${home}/no src/a.ts /etc/hosts`, [home]);
    for (const p of ["~/내 문서/a b.md", `${home}/c d/e.mp4`, `${home}/f/g.mp4`]) assert.ok(got.includes(p), p);
    assert.ok(!got.some((p) => p.includes("etc") || p.includes("/no")));
  });
});

describe("opening a file", () => {
  const opened: string[][] = [];
  const open = async (args: string[]): Promise<OpenResult> => (opened.push(args), { ok: true });

  it("never runs one", async () => {
    const runs = [
      put(at("x/a.command"), "echo"), put(at("x/a.sh"), "echo"), put(at("x/b.PY"), "1"), put(at("x/tool"), "\xcf\xfa", 0o755), put(at("x/notes.txt"), "#!/bin/sh\n", 0o755),
      put(at("x/a.webloc"), "<plist/>"), put(at("x/alias.txt"), "book\0\0\0\0mark\0\0\0\0"),
    ];
    fs.mkdirSync(at("x/Demo.app/Contents"), { recursive: true });
    fs.symlinkSync(at("x/a.command"), at("x/film.mp4"));
    for (const f of [...runs, at("x/Demo.app"), homeFile("~/x/film.mp4", home).path!]) {
      assert.equal(runsWhenOpened(f), true, f);
      assert.deepEqual(await openDefault(f, open), { ok: false, reason: "runs" }, f);
    }
    assert.deepEqual(opened, []);
    // A copied film often has the x bit; it is still a film.
    for (const f of [put(at("x/film2.mp4"), "\0\0\0 ftyp", 0o755), put(at("x/tool-notes"), "a"), put(at("x/a.html")), at("x")]) assert.deepEqual(await openDefault(f, open), { ok: true }, f);
    assert.equal(opened.length, 4);
    opened.length = 0;
    // Without an editor a script goes to the text editor, not to the app that would run it.
    await openInEditor(runs[0], undefined, open);
    assert.deepEqual(opened, [["-t", runs[0]]]);
  });

  it("says why it cannot", async () => {
    assert.equal(homeFile("~/none.mp4", home).reason, "missing");
    for (const p of ["/etc/hosts", "/none/a.mp4", "~/../outside/renders/x.mp4"]) assert.equal(homeFile(p, home).reason, "outside_home", p);
    const odd = path.join(studio, "renders/a #1 50%.mp4");
    for (const p of [odd, `file://${encodeURI(odd).replace("#", "%23")}`]) assert.equal(homeFile(p, home).path, odd, p);
    assert.equal(homeFile(`${path.join(studio, "renders/final.mp4")}#L3`, home).path, path.join(studio, "renders/final.mp4"));
    if (process.platform === "darwin") assert.deepEqual(await openDefault(put(at("x/a.zzunknownext"))), { ok: false, reason: "no_app" });
  });
});

describe("the route", () => {
  it("tells of files outside the readable folders to the window of this Mac only, and reading stays as it was", async () => {
    const kept = { HOME: process.env.HOME, trust: process.env.BRIDGE_TRUST_LOCAL };
    process.env.HOME = home;
    try {
      for (const window of [true, false]) {
        if (window) process.env.BRIDGE_TRUST_LOCAL = "1";
        else delete process.env.BRIDGE_TRUST_LOCAL;
        const { app, db } = createApp(path.join(top, `db-${window}.sqlite`));
        const proj = db.createProject({ name: "site", cwd: site, group_name: "개발", default_mode: "single", default_provider: "claude" });
        const th = db.createThread({ project_id: proj.id, title: "t", mode: "single", primary_provider: "claude", verifier_provider: "codex" });
        db.createTurn({ thread_id: th.id, role: "primary", provider: "claude", model: null, prompt: "", response: "`~/Studio/cut/renders`", status: "done", round: 0 });
        const ask = async (url: string, body?: unknown) => {
          const res = await app.request(url, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined);
          return { status: res.status, ...((await res.json()) as { state?: string; code?: string }) };
        };
        const look = (p: string) => ask(`/api/threads/${th.id}/find-file?path=${encodeURIComponent(p)}`);
        assert.equal((await look("renders/final.mp4")).state, window ? "found" : "none");
        assert.equal((await look("clips/intro.mp4")).state, "found");
        const read = (p: string) => ask(`/api/files/read?path=${encodeURIComponent(p)}`);
        assert.deepEqual([(await read(path.join(studio, "renders/final.mp4"))).code, (await read(path.join(site, "none.mp4"))).code], ["not_allowed", "missing"]);
        const open = async (p: string) => (await ask("/api/files/open", { path: p })).code;
        assert.deepEqual([await open(put(path.join(site, "go.command"))), await open("/etc/hosts"), await open(path.join(site, "none.mp4"))], ["runs", "outside_home", "missing"]);
        db.close();
      }
    } finally {
      process.env.HOME = kept.HOME;
      if (kept.trust === undefined) delete process.env.BRIDGE_TRUST_LOCAL;
      else process.env.BRIDGE_TRUST_LOCAL = kept.trust;
    }
  });
});
