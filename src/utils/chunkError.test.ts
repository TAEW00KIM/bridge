import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  isChunkLoadError,
  shouldAutoReloadForChunkError,
} from "./chunkError.js";

describe("isChunkLoadError", () => {
  it("matches dynamic import and Vite/webpack chunk load errors", () => {
    assert.equal(isChunkLoadError(new TypeError("Failed to fetch dynamically imported module: https://app/assets/x.js")), true);
    assert.equal(isChunkLoadError(new Error("Importing a module script failed.")), true);
    assert.equal(isChunkLoadError(new Error("error loading dynamically imported module")), true);
    assert.equal(isChunkLoadError(new Error("Loading chunk 12 failed.")), true);
    const chunkErr = new Error("missing chunk");
    chunkErr.name = "ChunkLoadError";
    assert.equal(isChunkLoadError(chunkErr), true);
  });

  it("ignores ordinary runtime errors", () => {
    assert.equal(isChunkLoadError(new Error("Cannot read properties of undefined")), false);
    assert.equal(isChunkLoadError(null), false);
    assert.equal(isChunkLoadError("random error"), false);
  });
});

describe("shouldAutoReloadForChunkError", () => {
  it("allows reload when no recent reload timestamp exists or cooldown elapsed", () => {
    const now = 1_700_000_000_000;
    assert.equal(shouldAutoReloadForChunkError(null, now), true);
    assert.equal(shouldAutoReloadForChunkError("not-a-number", now), true);
    assert.equal(shouldAutoReloadForChunkError(String(now - CHUNK_RELOAD_COOLDOWN_MS), now), true);
    assert.equal(shouldAutoReloadForChunkError(String(now - CHUNK_RELOAD_COOLDOWN_MS - 1), now), true);
  });

  it("blocks reload inside cooldown window to prevent reload loops", () => {
    const now = 1_700_000_000_000;
    assert.equal(shouldAutoReloadForChunkError(String(now - 1_000), now), false);
    assert.equal(shouldAutoReloadForChunkError(String(now - CHUNK_RELOAD_COOLDOWN_MS + 1), now), false);
  });
});
