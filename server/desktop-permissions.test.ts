import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

const { mediaAllowed } = createRequire(import.meta.url)("../electron/permissions.cjs") as {
  mediaAllowed: (q: { permission: string; isMainFrame?: boolean; url: string; mediaTypes: string[] }, origin: string) => boolean;
};

describe("the microphone in the desktop app", () => {
  const origin = "http://127.0.0.1:4173";
  const ask = (over: Record<string, unknown> = {}) => mediaAllowed({ permission: "media", isMainFrame: true, url: `${origin}/`, mediaTypes: ["audio"], ...over }, origin);

  it("is for Bridge's own page only, and never comes with the camera", () => {
    assert.equal(ask(), true);
    for (const over of [
      { isMainFrame: false }, { isMainFrame: undefined }, { url: "https://evil.example/" }, { url: "http://127.0.0.1:5173/" }, { url: `${origin}/api/files/raw?path=x.html` },
      { url: "" }, { mediaTypes: ["audio", "video"] }, { mediaTypes: ["video"] }, { mediaTypes: [] },
    ]) assert.equal(ask(over), false, JSON.stringify(over));
    assert.equal(ask({ permission: "notifications", isMainFrame: false }), true, "everything else stays as it was");
  });

  it("comes along when the app is installed or packaged", () => {
    const used = [...fs.readFileSync("electron/main.cjs", "utf8").matchAll(/require\("\.\/([\w-]+\.cjs)"\)/g)].map((m) => m[1]);
    assert.ok(used.includes("permissions.cjs"));
    for (const script of ["scripts/install-app.mjs", "scripts/build-dmg.mjs"]) {
      const text = fs.readFileSync(script, "utf8");
      for (const file of used) assert.ok(text.includes(`"electron/${file}"`), `${script} copies ${file}`);
      assert.match(text, /NSMicrophoneUsageDescription/);
    }
    assert.match(fs.readFileSync("electron/entitlements.mac.plist", "utf8"), /com\.apple\.security\.device\.audio-input/);
  });
});
