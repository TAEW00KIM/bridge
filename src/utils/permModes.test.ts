import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PERM_MODES } from "../../server/settings";
import { CLAUDE_PERM_MODE_OPTIONS } from "./permModes";

describe("Claude permission mode labels", () => {
  it("lists every mode the server accepts, once, starting with the default", () => {
    assert.deepEqual([...CLAUDE_PERM_MODE_OPTIONS.map((o) => o.id)].sort(), [...PERM_MODES].sort());
    assert.equal(CLAUDE_PERM_MODE_OPTIONS[0].id, "auto");
  });

  it("says what each mode does, so 'dontAsk' cannot be mistaken for skipping checks", () => {
    const byId = Object.fromEntries(CLAUDE_PERM_MODE_OPTIONS.map((o) => [o.id, o]));
    assert.match(byId.dontAsk.ko, /거부/);
    assert.match(byId.dontAsk.en, /denies/i);
    assert.match(byId.bypassPermissions.ko, /권한 무시/);
    assert.match(byId.bypassPermissions.en, /no checks/i);
    for (const o of CLAUDE_PERM_MODE_OPTIONS) {
      assert.ok(!/[—·]/.test(o.ko + o.en), `no em dash or middle dot in ${o.id}`);
    }
  });
});
