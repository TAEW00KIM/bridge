import assert from "node:assert/strict";
import { test } from "node:test";
import { askAgainText, lastExpired } from "./askAgain.js";

const turn = (id: string, role: string, prompt = "") => ({ id, role, prompt });

test("only an expired request after the user's last message can be asked for again", () => {
  assert.equal(lastExpired([turn("a", "user"), turn("b", "primary"), turn("c", "system", "/expired"), turn("d", "primary")]), "c");
  assert.equal(lastExpired([turn("c", "system", "/expired"), turn("e", "user")]), null);
  assert.equal(lastExpired([turn("c", "system", "/expired"), { ...turn("r", "user"), source_kind: "child_report" }]), "c", "a report is not the user's word");
  assert.equal(lastExpired([turn("a", "user"), turn("f", "system", "/compact")]), null);
  assert.equal(lastExpired([turn("c", "system", "/expired"), turn("f", "system", "/clear")]), null, "its context is gone");
  assert.match(askAgainText("30분 동안 답이 없어 실행하지 않았습니다: git push"), /다시 해 주세요.*git push/s);
});
