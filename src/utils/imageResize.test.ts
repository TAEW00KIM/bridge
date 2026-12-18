import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fitWithin, isResizableType } from "./imageResize.js";

describe("fitWithin", () => {
  it("scales a landscape photo to a 2048 long edge", () => {
    assert.deepEqual(fitWithin(5712, 4284), { width: 2048, height: 1536 });
  });
  it("scales a portrait photo to a 2048 long edge", () => {
    assert.deepEqual(fitWithin(3024, 4032), { width: 1536, height: 2048 });
  });
  it("leaves images at or below the limit alone", () => {
    assert.equal(fitWithin(2048, 1536), null);
    assert.equal(fitWithin(800, 600), null);
  });
  it("ignores invalid sizes", () => {
    assert.equal(fitWithin(0, 5000), null);
  });
});

describe("isResizableType", () => {
  it("accepts JPEG and HEIC, not screenshots or other files", () => {
    assert.equal(isResizableType("image/jpeg", "a.jpg"), true);
    assert.equal(isResizableType("image/heic", "a.heic"), true);
    assert.equal(isResizableType("", "IMG_1.HEIC"), true);
    assert.equal(isResizableType("image/png", "shot.png"), false);
    assert.equal(isResizableType("application/pdf", "a.pdf"), false);
    assert.equal(isResizableType("", "note.md"), false);
  });
});
