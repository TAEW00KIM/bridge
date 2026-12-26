import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PERSON, TEAM } from "../scripts/fake-slack.js";
import { takeProject } from "./connectors/hub.js";
import { assertSlackAddress, slackApiBase } from "./connectors/slack/api.js";
import { splitAnswer } from "./connectors/shared.js";
import { PART_LIMIT, readAction, readMessage, readText, requestBlocks } from "./connectors/slack/format.js";
import type { ProjectRecord } from "./types.js";

describe("Slack text and blocks", () => {
  it("reads what the person typed out of Slack's markup", () => {
    assert.equal(readText("<@U0BRIDGE1> a &lt;b&gt; &amp;&amp; <https://x.dev/a|x.dev/a> <https://x.dev|문서>", "U0BRIDGE1"), "a <b> && https://x.dev/a 문서 (https://x.dev)");
  });

  it("takes only direct messages written by a person", () => {
    const ctx = { team: TEAM, botUserId: "U0BRIDGE1" };
    const base = { type: "message", channel: "D1", channel_type: "im", user: PERSON, ts: "1700000000.000100", text: "hi" };
    assert.equal(readMessage(base, ctx)?.rootTs, base.ts);
    assert.equal(readMessage({ ...base, subtype: "thread_broadcast", thread_ts: "1699999999.000100" }, ctx)?.rootTs, "1699999999.000100");
    for (const [why, over] of Object.entries({
      "a channel": { channel_type: "channel" },
      "a group": { channel_type: "mpim" },
      "any bot": { bot_id: "B1" },
      itself: { user: "U0BRIDGE1" },
      "an edit": { subtype: "message_changed" },
      "a deletion": { subtype: "message_deleted" },
      "a bot subtype": { subtype: "bot_message" },
      "no author": { user: undefined },
    })) {
      assert.equal(readMessage({ ...base, ...over }, ctx), null, why);
    }
  });

  it("splits a long answer within the limit, losing nothing and closing code blocks", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `줄 ${i} ${"가".repeat(30)}`);
    const text = `앞\n\n\`\`\`ts\n${lines.join("\n")}\n\`\`\`\n\n끝`;
    const parts = splitAnswer(text, 4000);
    assert.ok(parts.length > 3);
    for (const p of parts) {
      assert.ok(p.length <= 4000, String(p.length));
      assert.equal((p.match(/^```/gm) ?? []).length % 2, 0, "code blocks are closed");
    }
    const seen = parts.join("\n");
    for (const l of lines) assert.ok(seen.includes(l));
    assert.deepEqual(splitAnswer("짧은 답", PART_LIMIT), ["짧은 답"]);
    const endless = splitAnswer("😀".repeat(60_000), 4000);
    assert.equal(endless.length, 8);
    assert.match(endless[7], /전체는 Bridge에 있습니다/);
    assert.ok(endless.every((p) => p.length <= 4000 && !/[\ud800-\udbff]$/.test(p)), "no half emoji");
  });

  it("does not offer to allow a command it cannot show whole", () => {
    const req = { id: "r", threadId: "t", turnId: "u", provider: "claude" as const, toolName: "Bash", title: "Bash: x", createdAt: "", command: "x".repeat(3000) };
    const { blocks } = requestBlocks({ ...req, options: [{ optionId: "allow", label: "허용", kind: "hidden" }, { optionId: "deny", label: "거부", kind: "reject_once" }] });
    const labels = JSON.stringify(blocks);
    assert.ok(!labels.includes('"허용"') && labels.includes('"거부"') && labels.includes("Bridge에서 해 주세요"));
  });

  it("ignores payloads that are not its own buttons", () => {
    const base = { type: "block_actions", user: { id: PERSON }, container: { message_ts: "1.1", channel_id: "D1" } };
    assert.equal(readAction({ ...base, actions: [{ action_id: "pick" }] }), null, "choosing a radio button");
    assert.equal(readAction({ ...base, actions: [{ action_id: "bridge_pick_0", value: "not json" }] }), null);
    assert.equal(readAction({ ...base, type: "view_submission", actions: [{ action_id: "bridge_pick_0", value: '{"r":"x","o":0}' }] }), null);
  });

  it("picks a project from the first word, longest name first", () => {
    const projects = ["app", "app server", "문서"].map((name) => ({ name }) as ProjectRecord);
    assert.deepEqual([takeProject("@app server 고쳐줘", projects).project?.name, takeProject("@app server 고쳐줘", projects).rest], ["app server", "고쳐줘"]);
    assert.equal(takeProject("@app\n고쳐줘", projects).project?.name, "app");
    assert.equal(takeProject("@apps 고쳐줘", projects).unknown, "apps");
    assert.equal(takeProject("메일은 a@app 으로", projects).project, undefined);
  });

  it("never reaches the real Slack from a test, and sends tokens only to Slack or this machine", () => {
    assert.throws(() => assertSlackAddress("https://slack.com/api/auth.test", "https://slack.com/api/"), /테스트에서는/);
    assert.throws(() => slackApiBase({ BRIDGE_SLACK_API_BASE: "https://evil.example/api/" }), /이 컴퓨터/);
    const ctx = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    try {
      assertSlackAddress("wss://wss-primary.slack.com/link/?ticket=1", "https://slack.com/api/");
      for (const bad of ["wss://slack.com.evil.example/", "ws://wss.slack.com/", "ws://127.0.0.1:9/", "https://evilslack.com/"]) {
        assert.throws(() => assertSlackAddress(bad, "https://slack.com/api/"), /Slack 주소가 아닌/, bad);
      }
    } finally {
      process.env.NODE_TEST_CONTEXT = ctx;
    }
  });
});
