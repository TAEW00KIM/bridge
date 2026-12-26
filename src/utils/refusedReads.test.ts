import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RefusedReads } from "./refusedReads.js";

class Refused extends Error {}
const named = (name: string) => Object.assign(new Error(name), { name });

describe("reads the server refused because it could not tell who asks", () => {
  const make = (answers: Array<Error | null>) => {
    const told: boolean[] = [];
    let probes = 0;
    const reads = new RefusedReads({
      probe: async () => {
        const next = answers[probes++];
        if (next) throw next;
      },
      isRefusal: (e) => e instanceof Refused,
      onWaiting: (w) => void told.push(w),
      delaysMs: [2],
    });
    return { reads, told, probes: () => probes };
  };

  it("wait together behind one question and then come back with the answer", async () => {
    const s = make([new Refused(), named("NetworkError"), null]);
    let open = false;
    let asked = 0;
    const ask = async () => {
      asked += 1;
      if (!open) throw new Refused();
      return "내용";
    };
    const all = Array.from({ length: 5 }, (_, i) => s.reads.run(ask, { key: `/api/${i}` }));
    // The same question from a timer joins the one that waits.
    await new Promise((r) => setTimeout(r, 1));
    const again = s.reads.run(ask, { key: "/api/0" });
    assert.equal(asked, 5);
    open = true;
    assert.deepEqual(await Promise.all([...all, again]), Array(6).fill("내용"));
    assert.equal(s.probes(), 3);
    assert.equal(asked, 10);
    assert.deepEqual(s.told, [true, false]);
  });

  it("is refused again and waits again, but passes other errors on at once", async () => {
    const s = make([null, null]);
    let n = 0;
    assert.equal(await s.reads.run(async () => { if (++n < 3) throw new Refused(); return n; }), 3);
    assert.deepEqual(s.told, [true, false, true, false]);
    await assert.rejects(s.reads.run(async () => { throw new Error("없음"); }), /없음/);
    assert.equal(s.told.length, 4);
  });

  it("stops waiting when the reader has gone", async () => {
    const s = make([new Refused(), new Refused(), new Refused(), null]);
    const ac = new AbortController();
    const p = s.reads.run(async () => { throw new Refused(); }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 1);
    await assert.rejects(p, { name: "AbortError" });
  });
});
