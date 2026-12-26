import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clock, insertSpoken, micBlocker, micProblem, recorderType } from "./recorder.js";

describe("the microphone in the message box", () => {
  it("puts spoken words at the caret and keeps what was typed", () => {
    assert.deepEqual(insertSpoken("", 0, 0, " 커밋 요약해 줘. "), { value: "커밋 요약해 줘.", caret: 9 });
    assert.deepEqual(insertSpoken("먼저", 2, 2, "커밋"), { value: "먼저 커밋", caret: 5 });
    assert.deepEqual(insertSpoken("앞 뒤", 2, 2, "가운데"), { value: "앞 가운데 뒤", caret: 6 });
    assert.deepEqual(insertSpoken("앞\n", 2, 2, "다음"), { value: "앞\n다음", caret: 4 });
    assert.deepEqual(insertSpoken("이것.", 2, 2, "저것."), { value: "이것 저것.", caret: 5 });
  });

  it("records what the browser can, and says why it cannot", () => {
    assert.equal(recorderType((t) => t === "audio/mp4"), "audio/mp4");
    assert.equal(recorderType(() => true), "audio/webm;codecs=opus");
    const ok = { isSecureContext: true, navigator: { mediaDevices: {} }, MediaRecorder: {} };
    assert.equal(micBlocker(ok), null);
    assert.equal(micBlocker({ ...ok, isSecureContext: false, navigator: {} }), "insecure");
    assert.equal(micBlocker({ ...ok, navigator: {} }), "unsupported");
    const named = (name: string) => Object.assign(new Error("x"), { name });
    assert.deepEqual(["NotAllowedError", "NotFoundError", "AbortError"].map((n) => micProblem(named(n))), ["denied", "missing", "failed"]);
    assert.deepEqual([0, 9.9, 65, 300].map(clock), ["0:00", "0:09", "1:05", "5:00"]);
  });
});
