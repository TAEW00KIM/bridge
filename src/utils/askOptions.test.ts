import assert from "node:assert/strict";
import { test } from "node:test";
import { askedFor, askOrder, askReach, commandLines, needsCancel } from "./askOptions";

const gemini = [
  { kind: "allow_turn" },
  { kind: "allow_once_secondary" },
  { kind: "allow_always" },
  { kind: "reject_once" },
  { kind: "reject_always" },
];

test("only the button that allows this once is the dark one", () => {
  assert.deepEqual(gemini.map((o) => askReach(o.kind)), ["turn", "once", "always", "no", "no"]);
  assert.equal(askReach("allow_once"), "once");
  assert.equal(askReach("deny"), "no");
  assert.equal(askReach(""), "other");
});

test("whatever allows more comes last", () => {
  assert.deepEqual(askOrder(gemini).map((o) => o.kind), ["allow_once_secondary", "reject_once", "reject_always", "allow_turn", "allow_always"]);
});

test("cancel stays where it means something else than refusing", () => {
  assert.equal(needsCancel("claude", gemini), false);
  assert.equal(needsCancel("claude", [{ kind: "allow_once" }]), true);
  assert.equal(needsCancel("agy", gemini), true);
  assert.equal(needsCancel("codex", gemini), true);
});

test("a command is broken into lines only between commands", () => {
  assert.equal(commandLines("npm test && git push"), "npm test &&\ngit push");
  assert.equal(commandLines("a 'x && y' && b || c; d"), "a 'x && y' &&\nb ||\nc;\nd");
});

test("a command that cannot be read safely is shown as it came", () => {
  for (const c of ["echo 'a && b'", 'node -e "a(); b()"', "find . -exec rm {} \\; -print", "cat <<EOF && ls", "a &&\nb", 'echo "x && y', "(cd a && ls)", "echo a\\ \\&\\& b", "echo `a; b`", "echo $(a; b)", 'echo "$(printf "a && b")"', "echo $'it\\'s && here\\'s'", "ls # check && rm -rf x"]) {
    assert.equal(commandLines(c), c);
  }
});

test("breaking the lines changes nothing but spaces", () => {
  const flat = (s: string) => s.replace(/\s+/g, " ");
  for (const c of ["a && b || c; d", "cd /x; ls -la && echo 'done; ok'", 'git commit -m "a; b" && git push origin main']) assert.equal(flat(commandLines(c)), flat(c));
});

test("the reason and the other fields of a request are shown too", () => {
  const got = askedFor("Bash: ls", '이유가 있습니다\n{\n  "command": "ls && pwd",\n  "description": "목록",\n  "timeout": 5\n}');
  assert.deepEqual(got, { command: "ls &&\npwd", rest: "이유가 있습니다\ndescription: 목록\ntimeout: 5" });
});

test("a request that was cut short, or is no command, is shown whole", () => {
  assert.deepEqual(askedFor("Bash: ls", '{"command": "ls'), { command: 'Bash: ls\n{"command": "ls', rest: "" });
  assert.deepEqual(askedFor("파일 쓰기: a.md", '{"file_path":"a.md","command":"x"}'), { command: '파일 쓰기: a.md\n{"file_path":"a.md","command":"x"}', rest: "" });
  assert.deepEqual(askedFor("Bash: ls"), { command: "Bash: ls", rest: "" });
});
