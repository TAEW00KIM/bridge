import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyAutoReplaceRevert,
  applyInlineAutoFormat,
  applyListIndent,
  applySmartNewline,
  isInsideCodeContext,
} from "./chatAutoFormat.js";

describe("chatAutoFormat", () => {
  it("continues numbered, bullet, checkbox, and quote lists on Shift+Enter and exits on empty second line", () => {
    // 1. "1. 첫째" -> "1. 첫째\n2. "
    const n1 = applySmartNewline("1. 첫째", 5, 5);
    assert.deepEqual(n1, { value: "1. 첫째\n2. ", caret: 9 });

    // Immediate "1. " on first line -> "1. \n2. "
    const nFirstEmpty = applySmartNewline("1. ", 3, 3);
    assert.deepEqual(nFirstEmpty, { value: "1. \n2. ", caret: 7 });

    // Empty "2. " after "1. 첫째" -> exits list cleanly
    const nExit = applySmartNewline("1. 첫째\n2. ", 9, 9);
    assert.deepEqual(nExit, { value: "1. 첫째\n", caret: 6 });

    // Renumbers subsequent sibling items when inserting in the middle
    const mid = applySmartNewline("1. A\n2. B\n3. C", 4, 4);
    assert.deepEqual(mid, { value: "1. A\n2. \n3. B\n4. C", caret: 8 });

    // Bullet list "- item" and checkbox "- [x] done"
    const b1 = applySmartNewline("  - item", 8, 8);
    assert.deepEqual(b1, { value: "  - item\n  - ", caret: 13 });

    const t1 = applySmartNewline("- [x] done", 10, 10);
    assert.deepEqual(t1, { value: "- [x] done\n- [ ] ", caret: 17 });

    // Blockquote "> note"
    const q1 = applySmartNewline("> note", 6, 6);
    assert.deepEqual(q1, { value: "> note\n> ", caret: 9 });

    // Skips inside fenced code blocks
    const fenced = applySmartNewline("```md\n1. code", 13, 13);
    assert.equal(fenced, null);
  });

  it("indents and outdents list lines on Tab / Shift+Tab without affecting plain text", () => {
    assert.deepEqual(applyListIndent("1. item", 7, 7, false), { value: "  1. item", caret: 9 });
    assert.deepEqual(applyListIndent("  1. item", 9, 9, true), { value: "1. item", caret: 7 });
    assert.equal(applyListIndent("plain line", 5, 5, false), null);
  });

  it("replaces arrows and checkbox shorthand safely outside code and supports Backspace revert", () => {
    // "->" -> "→"
    const rArrow = applyInlineAutoFormat("로그인-", "로그인->", 5, "insertText");
    assert.ok(rArrow);
    assert.equal(rArrow.value, "로그인→");
    assert.equal(rArrow.caret, 4);

    // Backspace immediately reverts "→" back to "->"
    const reverted = applyAutoReplaceRevert(rArrow.value, rArrow.caret, rArrow.caret, rArrow.record ?? null);
    assert.deepEqual(reverted, { value: "로그인->", caret: 5 });

    // "<->" -> "↔", "==>" -> "⇒", "<- " -> "← "
    assert.equal(applyInlineAutoFormat("A <-", "A <->", 5, "insertText")?.value, "A ↔");
    assert.equal(applyInlineAutoFormat("A ==", "A ==>", 5, "insertText")?.value, "A ⇒");
    assert.equal(applyInlineAutoFormat("A <-", "A <- ", 5, "insertText")?.value, "A ← ");

    // Checkbox shorthand at line start
    assert.equal(applyInlineAutoFormat("[]", "[] ", 3, "insertText")?.value, "- [ ] ");
    assert.equal(applyInlineAutoFormat("  [x]", "  [x] ", 6, "insertText")?.value, "  - [x] ");

    // Preserves JS "=>", HTML "-->" / "<!--", inline code, fenced code, and pastes
    assert.equal(applyInlineAutoFormat("() =", "() =>", 5, "insertText"), null);
    assert.equal(applyInlineAutoFormat("--", "-->", 3, "insertText"), null);
    assert.equal(applyInlineAutoFormat("`a -", "`a ->", 5, "insertText"), null);
    assert.equal(applyInlineAutoFormat("```ts\na -", "```ts\na ->", 10, "insertText"), null);
    assert.equal(applyInlineAutoFormat("", "a ->", 4, "insertFromPaste"), null);
    assert.equal(isInsideCodeContext("`code` ->", 9), false);
    assert.equal(isInsideCodeContext("`code ->", 8), true);
  });
});
