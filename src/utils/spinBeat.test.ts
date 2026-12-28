import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { keepSpinnersInStep } from "./spinBeat.js";

const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");

class FakeElement extends EventTarget {
  constructor(readonly animations: { animationName: string; startTime: number }[]) {
    super();
  }
  getAnimations() {
    return this.animations;
  }
}

function start(doc: EventTarget, target: unknown, animationName: string) {
  const event = new Event("animationstart");
  Object.defineProperties(event, { target: { value: target }, animationName: { value: animationName } });
  doc.dispatchEvent(event);
}

describe("spinners on one beat", () => {
  const original = (globalThis as { Element?: unknown }).Element;
  beforeEach(() => void ((globalThis as { Element?: unknown }).Element = FakeElement));
  afterEach(() => void ((globalThis as { Element?: unknown }).Element = original));

  it("moves a new spinner onto the shared beat and leaves other animations alone", () => {
    const doc = new EventTarget();
    const stop = keepSpinnersInStep(doc as Document);
    const el = new FakeElement([
      { animationName: "bridge-spin", startTime: 731 },
      { animationName: "fade", startTime: 731 },
    ]);
    start(doc, el, "fade");
    assert.deepEqual(el.animations.map((a) => a.startTime), [731, 731]);
    start(doc, el, "bridge-spin");
    assert.deepEqual(el.animations.map((a) => a.startTime), [0, 731]);
    stop();
    el.animations[0].startTime = 5;
    start(doc, el, "bridge-spin");
    assert.equal(el.animations[0].startTime, 5);
  });

  it("gives every spinner the same length and steps, or the beat would not match", () => {
    const uses = [...css.matchAll(/animation:\s*(bridge-spin[^;]*);/g)].map((m) => m[1]);
    assert.ok(uses.length >= 4);
    assert.deepEqual([...new Set(uses)], ["bridge-spin 1.1s steps(12) infinite"]);
  });
});
