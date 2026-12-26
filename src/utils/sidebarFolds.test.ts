import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { loadFolds, parseFolds, withFold } from "./sidebarFolds";

const NONE = { groups: [], projects: [], empties: [] };

describe("what is folded in the sidebar", () => {
  it("comes back as it was left", () => {
    const left = withFold(withFold(withFold(NONE, "groups", "개발", true), "projects", "p1", true), "empties", "생활", true);
    assert.deepEqual(parseFolds(JSON.stringify(left)), { groups: ["개발"], projects: ["p1"], empties: ["생활"] });
    assert.deepEqual(withFold(left, "projects", "p1", false).projects, []);
  });

  it("is nothing when the kept value is missing or broken", () => {
    for (const raw of [null, "", "{", "null", "7", '"개발"', "[]", '["개발"]', "{}", '{"groups":"개발","projects":{"p1":true},"empties":null}']) {
      assert.deepEqual(parseFolds(raw), NONE, String(raw));
    }
  });

  it("keeps the good part of a value that is broken in part", () => {
    assert.deepEqual(parseFolds('{"groups":["개발",3,null,"","개발"],"projects":5,"more":["x"]}'), { ...NONE, groups: ["개발"] });
  });

  it("does not grow without end", () => {
    let folds = parseFolds(JSON.stringify({ projects: Array.from({ length: 1000 }, (_, i) => `p${i}`) }));
    folds = withFold(folds, "projects", "last", true);
    assert.equal(folds.projects.length, 300);
    assert.equal(folds.projects.at(-1), "last");
  });

  it("stays the same object when nothing changes", () => {
    assert.equal(withFold(NONE, "groups", "개발", false), NONE);
  });

  it("is nothing where there is no storage", () => {
    assert.deepEqual(loadFolds(), NONE);
  });
});
