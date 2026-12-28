import assert from "node:assert/strict";
import { test } from "node:test";
import { CLOSE_MARK, OPEN_MARK, pairRows, type PairRow, type PairTurn } from "./pairRows";

const turn = (id: string, role: PairTurn["role"], over: Partial<PairTurn> = {}): PairTurn =>
  ({ id, thread_id: "t", role, provider: null, model: null, prompt: id, response: "", thinking_text: "", tool_events_json: "[]", usage_json: null, status: "done", round: 0, created_at: "", ...over }) as PairTurn;
const user = (id: string) => turn(id, "user");
const claude = (id: string, response: string) => turn(id, "primary", { response });
const ask = (id: string, by: string, at: number) => turn(id, "verifier", { asked_by: by, asked_at: at });
const tell = (id: string, by?: string, at?: number) => turn(id, "user", { to_role: "verifier", asked_by: by, asked_at: at });
const mark = (id: string, prompt: string) => turn(id, "system", { prompt });

/** One line a row: left | right. */
const draw = (rows: PairRow[]) =>
  rows.map((r) => {
    if (r.kind === "wide" || r.kind === "user") return `${r.kind} ${r.turn.id}`;
    if (r.kind === "mark") return r.open ? "=== open" : "=== close";
    if (r.kind === "talk") {
      const l = r.left;
      return `${l ? `${l.waits ? "(waits)" : ""}${l.turn.response.slice(l.from, l.to)}${l.last ? "$" : ""}` : ""} | ${r.right.map((t) => t.id).join(" ")}`.trim();
    }
    return `${r.kind} | ${r.answer.id}`;
  });

test("a question stands beside its answer, between what was said before and after", () => {
  const rows = pairRows([user("u"), claude("c", "앞뒤끝"), ask("n1", "c", 1), ask("n2", "c", 2)], "pair");
  assert.deepEqual(draw(rows), ["user u", "앞 |", "ask | n1", "뒤 |", "ask | n2", "끝$ |"]);
});

test("questions right after each other leave no empty row, and a turn without words still has its tools and buttons", () => {
  assert.deepEqual(draw(pairRows([claude("c", ""), ask("n1", "c", 0), ask("n2", "c", 0)], "pair")), ["ask | n1", "ask | n2", "$ |"]);
});

test("while Claude waits for the answer, the row for what it has not said yet says so", () => {
  const at = (n: PairTurn["status"], text = "앞") => draw(pairRows([{ ...claude("c", text), status: "running" }, { ...ask("n", "c", 1), status: n }], "pair"));
  assert.deepEqual(at("running"), ["앞 |", "ask | n", "(waits)$ |"]);
  assert.deepEqual(at("done"), ["앞 |", "ask | n", "$ |"]);
  assert.deepEqual(at("running", "앞뒤"), ["앞 |", "ask | n", "뒤$ |"]);
});

test("words to Neon in the middle of a paragraph stay one row while it is being written", () => {
  const key = (text: string) => pairRows([{ ...claude("c", text), status: "running" }, tell("u", "c", 2)], "pair")[1].key;
  assert.equal(new Set(["문단이", "문단이 자", "문단이 자란다.\n\n다음"].map(key)).size, 1);
});

test("what the user says to Neon stands beside what Claude writes from there on", () => {
  const rows = pairRows([claude("c", "먼저\n\n나중"), tell("u1", "c", 2), turn("n1", "verifier"), user("u2")], "pair");
  assert.deepEqual(draw(rows), ["먼저\n\n |", "나중$ | u1 n1", "user u2"]);
  // Claude rested.
  assert.deepEqual(draw(pairRows([claude("c", "말"), tell("u1"), turn("n1", "verifier"), tell("u2")], "pair")), ["말$ |", "| u1 n1", "| u2"]);
});

test("a single session is one column before Neon came and after it left", () => {
  const rows = pairRows([user("a"), claude("b", "x"), mark("m1", OPEN_MARK), user("c"), claude("d", "y"), ask("n", "d", 1), mark("m2", CLOSE_MARK), user("e")], "single");
  assert.deepEqual(draw(rows), ["wide a", "wide b", "=== open", "user c", "y |", "ask | n", "$ |", "=== close", "wide e"]);
  assert.deepEqual(draw(pairRows([user("a"), mark("m", CLOSE_MARK), user("b")], "single")), ["user a", "=== close", "wide b"]);
  // Opened and closed before the first word: no lines for that.
  assert.deepEqual(draw(pairRows([mark("m1", OPEN_MARK), mark("m2", CLOSE_MARK), user("a")], "single")), ["wide a"]);
  assert.deepEqual(draw(pairRows([mark("m1", OPEN_MARK), user("a")], "pair")), ["user a"]);
});

test("opened in the middle of a turn, the columns begin with what the user said, and nothing said in that turn is lost", () => {
  const open = (id: string, by: string) => ({ ...mark(id, OPEN_MARK), asked_by: by });
  const start = [user("a"), claude("b", "x"), user("c"), claude("d", "열고끝")];
  assert.deepEqual(draw(pairRows([...start, open("m", "d"), ask("n", "d", 2), user("e")], "pair")), ["wide a", "wide b", "=== open", "user c", "열고 |", "ask | n", "끝$ |", "user e"]);
  // Closed and opened again in the same turn: that turn has its columns already.
  const again = [...start, open("m1", "d"), ask("n", "d", 2), mark("m2", CLOSE_MARK), open("m3", "d"), user("e")];
  assert.deepEqual(draw(pairRows(again, "pair")).slice(2), ["=== open", "user c", "열고 |", "ask | n", "끝$ |", "=== close", "=== open", "user e"]);
  // A record that does not say in which turn: the question stands where it was asked.
  assert.deepEqual(draw(pairRows([...start, mark("m", OPEN_MARK), ask("n", "d", 2)], "pair")).slice(-3), ["wide d", "=== open", "ask | n"]);
  // In a conversation's first turn it is a pair from the start.
  assert.deepEqual(draw(pairRows([user("c"), claude("d", "끝"), open("m", "d")], "pair")), ["user c", "끝$ |"]);
});

test("a question asked again after Neon left is shown once, where it belongs", () => {
  const rows = pairRows([claude("c", "앞뒤"), ask("n1", "c", 1), tell("u1"), mark("m", CLOSE_MARK), ask("n2", "c", 1), turn("a1", "verifier"), user("x")], "single");
  assert.deepEqual(draw(rows), ["앞 |", "ask | n1", "ask | n2", "뒤$ |", "| u1 a1", "=== close", "wide x"]);
});

test("an answer stands beside the words it answers, not beside earlier ones that were stopped", () => {
  assert.deepEqual(draw(pairRows([tell("u1"), tell("u2"), turn("n2", "verifier"), tell("u3"), turn("n3", "verifier")], "pair")), ["| u1", "| u2 n2", "| u3 n3"]);
});

test("words to Neon and then a question, all in one paragraph: what comes after the question stays after it, in one row", () => {
  const rows = (text: string) => pairRows([{ ...claude("c", text), status: "running" }, tell("u", "c", 2), ask("n", "c", 4)], "pair");
  assert.deepEqual(draw(rows("하나둘셋넷")), ["하나둘셋 |", "| u", "ask | n", "넷$ |"]);
  assert.deepEqual(rows("하나둘셋넷다섯").map((r) => r.key), rows("하나둘셋넷").map((r) => r.key));
});

test("pairs from before: reviews beside the turn they read, words to the verifier whose side nobody noted on the left", () => {
  const rows = pairRows([user("a"), claude("b", "고침"), turn("r", "verifier", { round: 1 }), user("old"), turn("n", "verifier")], "pair");
  assert.deepEqual(draw(rows), ["user a", "고침$ |", "review | r", "user old", "| n"]);
});

test("nothing is lost or shown twice when the start of the conversation is not loaded", () => {
  const rows = pairRows([ask("n1", "gone", 5), turn("n2", "verifier"), mark("clear", "/clear"), claude("c", "z")], "pair");
  assert.deepEqual(draw(rows), ["ask | n1", "| n2", "wide clear", "z$ |"]);
});

test("a question past the end of the text (an answer cut off by a restart) keeps its place", () => {
  assert.deepEqual(draw(pairRows([claude("c", "짧"), ask("n", "c", 99)], "pair")), ["짧 |", "ask | n", "$ |"]);
});

test("words to Neon never cut a code block or a paragraph in two", () => {
  const text = "앞 문단입니다.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n뒤 문단.";
  for (const [said, tail] of [[3, "```ts"], [text.indexOf("a = 1"), "뒤 문단."], [text.length - 2, ""]] as const) {
    const [, second] = pairRows([claude("c", text), tell("u", "c", said)], "pair");
    assert.ok(second.kind === "talk" && second.left && second.right[0].id === "u");
    assert.ok(text.slice(second.left.from).startsWith(tail) && (tail !== "" || second.left.from === text.length), `${said}: ${text.slice(second.left.from)}`);
  }
});

test("a row keeps its key when older turns are loaded, when the answer grows, and when it is split", () => {
  const keys = (turns: PairTurn[]) => pairRows(turns, "pair").map((r) => r.key);
  const now = [claude("c", "앞\n\n뒤"), ask("n", "c", 3)];
  const before = keys(now);
  assert.equal(new Set(before).size, before.length);
  assert.deepEqual(keys([user("old"), claude("older", "x"), ...now]).slice(-before.length), before);
  assert.deepEqual(keys([claude("c", "앞\n\n뒤 더"), ask("n", "c", 3)]), before);
  assert.deepEqual(keys([claude("c", "앞\n\n뒤 더 끝"), ask("n", "c", 3), ask("n2", "c", 7)]).slice(0, before.length), before);
  const empty = keys([claude("e", ""), ask("n1", "e", 0), ask("n2", "e", 0)]);
  assert.equal(new Set(empty).size, empty.length);
});
