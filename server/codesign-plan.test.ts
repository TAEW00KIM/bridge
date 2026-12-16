import { describe, it } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain .mjs installer helper without type declarations
import { codesignAttempts, signWithPlan } from "../scripts/codesign-plan.mjs";

type Attempt = { args: string[]; label: string };

const fakeCodesign = (statuses: number[]) => {
  const calls: string[][] = [];
  return {
    calls,
    run: (args: string[]) => {
      calls.push(args);
      return statuses[calls.length - 1] ?? 1;
    },
  };
};

describe("Bridge.app signing order", () => {
  it("never falls back to ad-hoc when a certificate exists", () => {
    const attempts = codesignAttempts("ABC123") as Attempt[];
    assert.ok(attempts.every((a) => a.args.includes("ABC123") && !a.args.includes("-")));
    assert.deepEqual(attempts.at(-1)?.args, ["--force", "--deep", "--timestamp=none", "--sign", "ABC123"]);
  });

  it("retries a timestamp failure, then signs without the timestamp under the same identity", () => {
    const cs = fakeCodesign([1, 1, 1, 0]);
    const slept: number[] = [];
    const out = signWithPlan({ identityId: "ABC123", appPath: "/tmp/B.app", runCodesign: cs.run, sleep: (ms: number) => slept.push(ms) });
    assert.deepEqual(out, { label: "certificate, no timestamp", tries: 4 });
    assert.equal(slept.length, 2);
    assert.ok(cs.calls.every((c) => c.includes("ABC123") && c.at(-1) === "/tmp/B.app"));
  });

  it("stops the install when every certificate attempt fails, instead of installing an ad-hoc build", () => {
    const cs = fakeCodesign([1, 1, 1, 1]);
    assert.throws(
      () => signWithPlan({ identityId: "ABC123", appPath: "/tmp/B.app", runCodesign: cs.run }),
      /keeping the installed app/
    );
    assert.equal(cs.calls.length, 4);
    assert.ok(!cs.calls.some((c) => c.includes("-") && !c.includes("ABC123")));
  });

  it("signs ad-hoc once when there is no certificate", () => {
    const cs = fakeCodesign([0]);
    assert.deepEqual(signWithPlan({ identityId: "-", appPath: "/tmp/B.app", runCodesign: cs.run }), { label: "ad-hoc", tries: 1 });
    assert.deepEqual(cs.calls, [["--force", "--deep", "--sign", "-", "/tmp/B.app"]]);
  });
});
