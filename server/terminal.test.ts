import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TerminalManager, normalizeZlePaste } from "./terminal.js";

const ZSH = ["/bin/zsh", "/usr/bin/zsh", "/opt/homebrew/bin/zsh"].find((p) => fs.existsSync(p));

// Runs one login shell in a throwaway HOME through the real PTY bridge and returns its scrollback.
async function runShell(opts: {
  home: string;
  zdotdir?: string;
  zlePaste: string | null;
  input: string[];
  until: (out: string) => boolean;
}): Promise<string> {
  const saved = { HOME: process.env.HOME, SHELL: process.env.SHELL, ZDOTDIR: process.env.ZDOTDIR };
  process.env.HOME = opts.home;
  process.env.SHELL = ZSH;
  if (opts.zdotdir) process.env.ZDOTDIR = opts.zdotdir;
  else delete process.env.ZDOTDIR;
  const terminals = new TerminalManager();
  try {
    const session = terminals.createOrGet(opts.home, 200, 30, true, opts.zlePaste);
    // Restore right away: the child already copied the environment
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    let out = "";
    for (let i = 0; i < 100 && !out.includes("BRIDGE_READY"); i++) {
      if (i % 10 === 0) terminals.write(session.id, "echo BRIDGE_READY\r");
      await new Promise((r) => setTimeout(r, 100));
      out = terminals.getScrollback(session.id);
    }
    for (const chunk of opts.input) {
      terminals.write(session.id, chunk);
      await new Promise((r) => setTimeout(r, 150));
    }
    for (let i = 0; i < 100; i++) {
      out = terminals.getScrollback(session.id);
      if (opts.until(out)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return out;
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    terminals.disposeAll();
  }
}

function makeHome(prefix: string, startupDir?: string): { home: string; dir: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = startupDir ? path.join(home, startupDir) : home;
  fs.mkdirSync(dir, { recursive: true });
  for (const name of [".zshenv", ".zprofile", ".zshrc", ".zlogin"]) {
    fs.writeFileSync(path.join(dir, name), `print -r -- ${name.slice(1)} >> "$HOME/order.log"\n`);
  }
  return { home, dir };
}

// The disposed zsh saves .zsh_history on its way out, which can land while rmSync is emptying the
// directory (ENOTEMPTY). Retrying lets that last write finish first.
function removeHome(home: string): void {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const RESULT = /RESULT H=(\S*) P=(\S*) Z=(\S*) END/;
const PRINT_RESULT = 'print -r -- "RES""ULT H=$HISTFILE P=${(j:|:)zle_highlight} Z=$ZDOTDIR END"\r';

describe("terminal zsh startup shim", () => {
  it("accepts only plain zle highlight specs", () => {
    assert.equal(normalizeZlePaste("bg=58"), "bg=58");
    assert.equal(normalizeZlePaste("bg=#ece4d6,underline"), "bg=#ece4d6,underline");
    assert.equal(normalizeZlePaste("bg=58; rm -rf ~"), null);
    assert.equal(normalizeZlePaste("bg=$(id)"), null);
    assert.equal(normalizeZlePaste(""), null);
    assert.equal(normalizeZlePaste(42), null);
  });

  it("reads the user's four startup files, keeps HISTFILE, and highlights pastes with the theme slot", { skip: !ZSH, timeout: 30_000 }, async () => {
    const { home } = makeHome("bridge-term-home-a-");
    try {
      const out = await runShell({
        home,
        zlePaste: "bg=58",
        input: [PRINT_RESULT, "\x1b[200~echo pasted\x1b[201~"],
        until: (o) => RESULT.test(o) && o.includes("pasted"),
      });
      const m = out.match(RESULT);
      assert.ok(m, `no result line in: ${out.slice(-400)}`);
      assert.deepEqual(fs.readFileSync(path.join(home, "order.log"), "utf8").trim().split("\n"), ["zshenv", "zprofile", "zshrc", "zlogin"]);
      const histfile = m[1];
      assert.ok(!histfile.startsWith(path.join(os.tmpdir(), "bridge-zsh-shim-")), `HISTFILE points into the shim dir: ${histfile}`);
      if (process.platform === "darwin") assert.equal(histfile, path.join(home, ".zsh_history"));
      assert.equal(m[2], "paste:bg=58");
      assert.equal(m[3], home);
      // zsh wraps the pasted text in the 256-color slot instead of reverse video
      assert.ok(out.includes("\x1b[48;5;58mecho pasted"), `expected slot 58 around the paste, got: ${JSON.stringify(out.slice(-200))}`);
      assert.ok(!out.includes("\x1b[7mecho pasted"));
    } finally {
      removeHome(home);
    }
  });

  it("lets the user's own paste highlight and ZDOTDIR win", { skip: !ZSH, timeout: 30_000 }, async () => {
    const { home, dir } = makeHome("bridge-term-home-b-", "zdot");
    fs.appendFileSync(path.join(dir, ".zshrc"), "zle_highlight=(paste:bold)\n");
    try {
      const out = await runShell({
        home,
        zdotdir: dir,
        zlePaste: "bg=58",
        input: [PRINT_RESULT],
        until: (o) => RESULT.test(o),
      });
      const m = out.match(RESULT);
      assert.ok(m, `no result line in: ${out.slice(-400)}`);
      assert.deepEqual(fs.readFileSync(path.join(home, "order.log"), "utf8").trim().split("\n"), ["zshenv", "zprofile", "zshrc", "zlogin"]);
      assert.equal(m[2], "paste:bold");
      assert.equal(m[3], dir);
      if (process.platform === "darwin") assert.equal(m[1], path.join(dir, ".zsh_history"));
    } finally {
      removeHome(home);
    }
  });
});
