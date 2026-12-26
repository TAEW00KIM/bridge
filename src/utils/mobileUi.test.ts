import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canStartSidebarSwipe,
  classifySwipe,
  computeViewportState,
  isPasteableFile,
  pickClipboardFiles,
  sidebarOpenAfterSwipe,
  usageLevel,
  usedPctFromRemaining,
} from "./mobileUi.js";

describe("computeViewportState", () => {
  it("detects the keyboard when innerHeight shrinks together with the visual viewport", () => {
    // iOS 27 Safari (simulator, 402pt wide): keyboard open -> innerHeight 384, vv 384 tall at offsetTop 330.
    const s = computeViewportState({ vvHeight: 384, vvOffsetTop: 330, baselineHeight: 714 });
    assert.deepEqual(s, { height: 384, top: 330, kbOpen: true });
  });

  it("rounds fractional viewport values", () => {
    const s = computeViewportState({ vvHeight: 380.4, vvOffsetTop: 291.6, baselineHeight: 714 });
    assert.deepEqual(s, { height: 380, top: 292, kbOpen: true });
  });

  it("treats Safari toolbar collapse as no keyboard and still follows the visible height", () => {
    const s = computeViewportState({ vvHeight: 790, vvOffsetTop: 0, baselineHeight: 874 });
    assert.deepEqual(s, { height: 790, top: 0, kbOpen: false });
  });
});

describe("computeViewportState, bar above the keyboard", () => {
  const at = (vvHeight: number, vvOffsetTop: number, keyboardHeight: number) =>
    computeViewportState({ vvHeight, vvOffsetTop, baselineHeight: 812, keyboardHeight });

  it("keeps the composer above the bar when iOS leaves the bar out of the height", () => {
    assert.deepEqual(at(484, 328, 416), { height: 416, top: 328, kbOpen: true });
  });

  it("follows every other height: another keyboard, a closed one, and the first one seen", () => {
    assert.equal(at(450, 362, 416).height, 450);
    assert.equal(at(812, 0, 416).height, 812);
    assert.equal(at(484, 328, 0).height, 484);
  });
});

describe("sidebar swipe", () => {
  it("starts anywhere in the left half, away from the Safari back-gesture edge", () => {
    assert.equal(canStartSidebarSwipe({ x: 60, viewportWidth: 402, standalone: false }), true);
    assert.equal(canStartSidebarSwipe({ x: 190, viewportWidth: 402, standalone: false }), true);
    assert.equal(canStartSidebarSwipe({ x: 10, viewportWidth: 402, standalone: false }), false);
    assert.equal(canStartSidebarSwipe({ x: 10, viewportWidth: 402, standalone: true }), true);
    assert.equal(canStartSidebarSwipe({ x: 260, viewportWidth: 402, standalone: true }), false);
  });

  it("separates horizontal swipes from vertical scrolling", () => {
    assert.equal(classifySwipe(4, 3), "pending");
    assert.equal(classifySwipe(30, 8), "horizontal");
    assert.equal(classifySwipe(12, 40), "vertical");
    assert.equal(classifySwipe(14, 12), "pending");
    assert.equal(classifySwipe(-26, 6), "horizontal");
  });

  it("opens past 30% or on a quick flick, closes below 70% or on a quick flick back", () => {
    assert.equal(sidebarOpenAfterSwipe({ wasOpen: false, progress: 0.35, vx: 0 }), true);
    assert.equal(sidebarOpenAfterSwipe({ wasOpen: false, progress: 0.1, vx: 0.5 }), true);
    assert.equal(sidebarOpenAfterSwipe({ wasOpen: false, progress: 0.2, vx: 0.1 }), false);
    assert.equal(sidebarOpenAfterSwipe({ wasOpen: true, progress: 0.6, vx: 0 }), false);
    assert.equal(sidebarOpenAfterSwipe({ wasOpen: true, progress: 0.9, vx: -0.5 }), false);
    assert.equal(sidebarOpenAfterSwipe({ wasOpen: true, progress: 0.9, vx: 0 }), true);
  });
});

describe("isPasteableFile", () => {
  const f = (name: string, type: string) => ({ name, size: 10, type, lastModified: 0 });

  it("accepts spreadsheets and office documents pasted from Finder", () => {
    assert.equal(isPasteableFile(f("budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")), true);
    assert.equal(isPasteableFile(f("report.hwp", "application/x-hwp")), true);
    assert.equal(isPasteableFile(f("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation")), true);
  });

  it("still refuses shell scripts and executables", () => {
    assert.equal(isPasteableFile(f("run.sh", "application/x-sh")), false);
    assert.equal(isPasteableFile(f("tool.exe", "application/x-msdownload")), false);
  });
});

describe("pickClipboardFiles", () => {
  const f = (name: string, size: number, type: string, lastModified = 0) => ({ name, size, type, lastModified });

  it("adds a pasted image once when files and items expose it as separate File objects", () => {
    // Chromium: same bytes through files and items, different lastModified per File object
    const out = pickClipboardFiles([f("image.png", 324018, "image/png", 1000)], [f("image.png", 324018, "image/png", 1003)]);
    assert.equal(out.length, 1);
  });

  it("keeps one image when the clipboard holds png and jpeg variants of the same picture", () => {
    const out = pickClipboardFiles([], [f("image.jpeg", 210000, "image/jpeg"), f("image.png", 324018, "image/png")]);
    assert.deepEqual(out.map((x) => x.type), ["image/png"]);
  });

  it("still pastes every file of a multi-file Finder copy", () => {
    const files = [f("a.png", 10, "image/png"), f("b.png", 20, "image/png"), f("c.pdf", 30, "application/pdf")];
    const out = pickClipboardFiles(files, files.map((x) => ({ ...x, lastModified: 9 })));
    assert.deepEqual(out.map((x) => x.name), ["a.png", "b.png", "c.pdf"]);
  });

  it("ignores empty files and non-pasteable item types", () => {
    const out = pickClipboardFiles([f("empty.png", 0, "image/png")], [f("notes.txt", 5, "text/plain")]);
    assert.deepEqual(out, []);
  });
});

describe("usage display", () => {
  it("shows used percent from the remaining percent the server reports", () => {
    assert.equal(usedPctFromRemaining(91), 9);
    assert.equal(usedPctFromRemaining(0), 100);
    assert.equal(usedPctFromRemaining(120), 0);
    assert.equal(usedPctFromRemaining(Number.NaN), 0);
  });

  it("warns as usage approaches the limit", () => {
    assert.equal(usageLevel(9), "ok");
    assert.equal(usageLevel(75), "warn");
    assert.equal(usageLevel(92), "danger");
  });
});
