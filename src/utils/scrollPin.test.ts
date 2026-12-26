import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateScrollEvent } from "./scrollPin";

describe("evaluateScrollEvent", () => {
  it("stays pinned when content grows while stuck to bottom", () => {
    const res = evaluateScrollEvent({
      prev: { top: 3200, height: 4000, clientHeight: 800 },
      curr: { top: 3200, height: 4600, clientHeight: 800 },
      wasSticky: true,
      hasPrependAnchor: false,
      inPinGuard: false,
    });
    assert.equal(res.action, "repin");
    assert.equal(res.nextSticky, true);
    assert.equal(res.showJumpBtn, false);
    assert.equal(res.shouldExpandOlder, false);
  });

  it("stays pinned when viewport shrinks (composer/keyboard/banner) while stuck to bottom", () => {
    const res = evaluateScrollEvent({
      prev: { top: 3200, height: 4000, clientHeight: 800 },
      curr: { top: 3200, height: 4000, clientHeight: 620 },
      wasSticky: true,
      hasPrependAnchor: false,
      inPinGuard: false,
    });
    assert.equal(res.action, "repin");
    assert.equal(res.nextSticky, true);
    assert.equal(res.showJumpBtn, false);
    assert.equal(res.shouldExpandOlder, false);
  });

  it("unpins and shows jump button when user scrolls up", () => {
    const res = evaluateScrollEvent({
      prev: { top: 3200, height: 4000, clientHeight: 800 },
      curr: { top: 2600, height: 4000, clientHeight: 800 },
      wasSticky: true,
      hasPrependAnchor: false,
      inPinGuard: false,
    });
    assert.equal(res.action, "update");
    assert.equal(res.nextSticky, false);
    assert.equal(res.showJumpBtn, true);
    assert.equal(res.shouldExpandOlder, false);
  });

  it("expands older turns only when user actually scrolls near the top", () => {
    const res = evaluateScrollEvent({
      prev: { top: 400, height: 4000, clientHeight: 800 },
      curr: { top: 150, height: 4000, clientHeight: 800 },
      wasSticky: false,
      hasPrependAnchor: false,
      inPinGuard: false,
    });
    assert.equal(res.action, "update");
    assert.equal(res.nextSticky, false);
    assert.equal(res.shouldExpandOlder, true);
  });

  it("does not drop stickiness or expand older turns on stale scroll event during session-switch pin guard", () => {
    const res = evaluateScrollEvent({
      prev: { top: 0, height: 800, clientHeight: 800 },
      curr: { top: 0, height: 4500, clientHeight: 800 },
      wasSticky: true,
      hasPrependAnchor: false,
      inPinGuard: true,
    });
    assert.equal(res.action, "repin");
    assert.equal(res.nextSticky, true);
    assert.equal(res.showJumpBtn, false);
    assert.equal(res.shouldExpandOlder, false);
  });

  it("allows intentional upward scroll even during pin guard", () => {
    const res = evaluateScrollEvent({
      prev: { top: 3700, height: 4500, clientHeight: 800 },
      curr: { top: 3200, height: 4500, clientHeight: 800 },
      wasSticky: true,
      hasPrependAnchor: false,
      inPinGuard: true,
    });
    assert.equal(res.action, "update");
    assert.equal(res.nextSticky, false);
    assert.equal(res.showJumpBtn, true);
  });

  it("never triggers older-turn expansion while still pinned at bottom on short scrollable thread", () => {
    const res = evaluateScrollEvent({
      prev: { top: 100, height: 900, clientHeight: 800 },
      curr: { top: 100, height: 900, clientHeight: 800 },
      wasSticky: true,
      hasPrependAnchor: false,
      inPinGuard: false,
    });
    assert.equal(res.nextSticky, true);
    assert.equal(res.shouldExpandOlder, false);
  });
});
