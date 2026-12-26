import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { APP_TOKEN, BOT_TOKEN, PERSON } from "../scripts/fake-slack.js";
import { settle, setup, STRANGER, waitFor } from "./slack-test-kit.js";

describe("Slack settings", () => {
  it("does not go on with the conversation of a deleted bot", async () => {
    const s = await setup();
    try {
      await s.connect();
      const { ts } = s.slack.say("첫 글");
      await waitFor(() => s.replies(ts).length === 1, "answer");
      const [thread] = s.threads();
      await s.idle();
      await s.call("DELETE", `/api/bots/${s.bot.id}`);
      s.slack.say("이어서", { thread_ts: ts });
      await waitFor(() => s.replies(ts).length === 2, "told");
      assert.match(s.replies(ts)[1], /봇이 지워졌습니다/);
      assert.equal(s.db.getThread(thread.id)!.archived, 1);
    } finally {
      await s.close();
    }
  });

  it("stays off without a socket, keeps tokens out of every response, and says what is missing", async () => {
    const s = await setup();
    try {
      const off = await s.call<{ connectors: Array<{ state: string }> }>("GET", "/api/connectors");
      assert.equal(off.connectors[0].state, "off");
      const res = [await s.patch({ botToken: BOT_TOKEN, appToken: APP_TOKEN, enabled: true }), await s.call("GET", "/api/settings"), await s.call("GET", "/api/connectors")];
      for (const body of res) assert.ok(!JSON.stringify(body).includes(BOT_TOKEN) && !JSON.stringify(body).includes(APP_TOKEN));
      const slackPart = (res[1] as { settings: { slack: Record<string, unknown> } }).settings.slack;
      assert.deepEqual([slackPart.hasBotToken, slackPart.hasAppToken, slackPart.botToken, slackPart.appToken], [true, true, "", ""]);
      const setupState = await s.call<{ connectors: Array<{ state: string; detail: string }> }>("GET", "/api/connectors");
      assert.equal(setupState.connectors[0].state, "setup");
      assert.match(setupState.connectors[0].detail, /허용할 사람/);
      assert.equal(s.slack.calls.length, 0, "nothing was called while the settings were unfinished");
      await s.patch({ botToken: "not-a-token", allowedUsers: ["everyone", PERSON] });
      const kept = await s.call<{ settings: { slack: { hasBotToken: boolean; allowedUsers: string[] } } }>("GET", "/api/settings");
      assert.deepEqual([kept.settings.slack.hasBotToken, kept.settings.slack.allowedUsers], [true, [PERSON]]);
    } finally {
      await s.close();
    }
  });

  it("stops at a wrong token and explains it", async () => {
    const s = await setup();
    try {
      await s.patch({ enabled: true, botToken: `${BOT_TOKEN}x`, appToken: APP_TOKEN, allowedUsers: [PERSON], botId: s.bot.id });
      let state = { state: "", detail: "" };
      for (let i = 0; i < 100 && state.state !== "error"; i++) {
        await settle(20);
        state = (await s.call<{ connectors: Array<{ state: string; detail: string }> }>("GET", "/api/connectors")).connectors[0];
      }
      assert.match(state.detail, /봇 토큰\(xoxb-\).*invalid_auth/);
      assert.equal(s.slack.calls.length, 1, "no retries with a token that cannot work");
      const test = await s.call<{ ok: boolean; message: string }>("POST", "/api/connectors/slack/test");
      assert.equal(test.ok, false);
    } finally {
      await s.close();
    }
  });
});

describe("Slack buttons and limits", () => {
  it("ignores a button pressed by someone else, or after the person was removed", async () => {
    const s = await setup();
    try {
      await s.connect();
      const { ts } = s.slack.say("허용 물어봐: rm -rf build");
      await waitFor(() => s.slack.fromBot().some((m) => m.blocks), "request");
      const ask = s.slack.fromBot().find((m) => m.blocks)!;
      const threadId = s.threads()[0].id;
      s.slack.press(ask, "이번만 허용", { by: STRANGER });
      await settle();
      assert.equal(s.orchestrator.hasPendingPermission(threadId), true);
      await s.patch({ allowedUsers: ["U0SOMEONE"] });
      s.slack.press(ask, "이번만 허용");
      await settle();
      assert.equal(s.orchestrator.hasPendingPermission(threadId), true);
      await s.patch({ allowedUsers: [PERSON] });
      s.slack.press(ask, "거부");
      await waitFor(() => s.replies(ts).some((t) => /거부되어/.test(t)), "denied");
      // Too late now: the buttons are gone from the message, but an old client could still send one.
      s.slack.push({ type: "interactive", payload: { type: "block_actions", user: { id: PERSON }, container: { message_ts: ask.ts, channel_id: s.slack.dm() }, actions: [{ action_id: "bridge_pick_1", value: JSON.stringify({ r: "gone", o: 1 }) }] } });
      await waitFor(() => /이미 끝났거나/.test(ask.text), "late press explained");
    } finally {
      await s.close();
    }
  });

  it("answers questions with a button, with several choices, and by writing in the thread", async () => {
    const s = await setup();
    try {
      await s.connect();
      const asked = () => s.slack.fromBot().filter((m) => s.slack.buttons(m).length > 0);
      const one = s.slack.say("질문해");
      await waitFor(() => asked().length === 1, "question");
      s.slack.press(asked()[0], "새 브랜치");
      await waitFor(() => s.replies(one.ts).some((t) => t.includes('"어느 브랜치에서 할까요?":"새 브랜치"')), "picked");

      s.slack.say("여러 질문해", { thread_ts: one.ts });
      await waitFor(() => asked().length === 1, "two questions");
      s.slack.press(asked()[0], "답 보내기", { picks: { q0: ["0"], q1: [] } });
      await waitFor(() => s.replies(one.ts).some((t) => /모든 질문에/.test(t)), "incomplete answer");
      s.slack.press(asked()[0], "답 보내기", { picks: { q0: ["0"], q1: ["0", "1"] } });
      await waitFor(() => s.replies(one.ts).some((t) => t.includes('"무엇을 확인할까요?":"타입 검사, 테스트"')), "both answered");

      s.slack.say("질문해", { thread_ts: one.ts });
      await waitFor(() => asked().length === 1, "third question");
      s.slack.say("release 브랜치", { thread_ts: one.ts });
      await waitFor(() => s.replies(one.ts).some((t) => t.includes('"release 브랜치"')), "written answer");
    } finally {
      await s.close();
    }
  });

  it("keeps company projects out unless allowed, including work handed to them", async () => {
    const s = await setup();
    try {
      await s.connect();
      const asked = s.slack.say("@secret-work 상태 알려줘");
      await waitFor(() => s.replies(asked.ts).length === 1, "refusal");
      const [, names] = /찾지 못했습니다\. 쓸 수 있는 이름: (.+)$/.exec(s.replies(asked.ts)[0])!;
      assert.ok(names.includes("alpha") && !names.includes("secret-work"), "the company project is not offered");
      assert.equal(s.threads().length, 0);

      const other = s.slack.say("@beta 느리게: 400 일");
      await waitFor(() => s.threads().length === 1, "session in beta");
      const [thread] = s.threads();
      assert.equal(thread.project_id, s.beta.id);
      s.db.createThread({ project_id: s.secret.id, title: "맡긴 회사 일", mode: "single", primary_provider: "claude", parent_thread_id: thread.id });
      await waitFor(() => s.replies(other.ts).length === 1, "withheld answer");
      assert.match(s.replies(other.ts)[0], /회사 프로젝트에서 한 일이 들어온 대화라/);

      s.db.updateBot(s.bot.id, { project_id: s.secret.id });
      const blocked = s.slack.say("안녕");
      await waitFor(() => s.replies(blocked.ts).length === 1, "bot in a company project");
      assert.match(s.replies(blocked.ts)[0], /회사 프로젝트/);
      await s.patch({ allowCompany: true });
      const allowed = s.slack.say("이제는");
      await waitFor(() => s.replies(allowed.ts)[0] === "받았습니다: 이제는", "allowed");
    } finally {
      await s.close();
    }
  });

  it("does not send what the user does in Bridge to Slack", async () => {
    const s = await setup();
    try {
      await s.connect();
      const { ts } = s.slack.say("시작");
      await waitFor(() => s.replies(ts).length === 1, "answer");
      const id = s.threads()[0].id;
      await s.call("POST", `/api/threads/${id}/messages`, { prompt: "Bridge에서 이어서" });
      await s.idle();
      await settle();
      assert.equal(s.replies(ts).length, 1);
      s.slack.say("다시 슬랙에서", { thread_ts: ts });
      await waitFor(() => s.replies(ts).length === 2, "back in Slack");
      assert.equal(s.replies(ts)[1], "받았습니다: 다시 슬랙에서");
    } finally {
      await s.close();
    }
  });

  it("queues a reply behind a running turn when set to queue, and answers each", async () => {
    const s = await setup();
    try {
      await s.connect();
      await s.call("PATCH", "/api/settings", { general: { busySendMode: "queue" } });
      const { ts } = s.slack.say("느리게: 500 첫 일");
      await waitFor(() => s.orchestrator.getActiveThreadIds().length === 1, "running");
      const next = s.slack.say("둘째 일", { thread_ts: ts });
      await waitFor(() => s.replies(ts).length === 2, "two answers");
      assert.deepEqual(s.replies(ts), ["받았습니다: 느리게: 500 첫 일", "받았습니다: 둘째 일"]);
      assert.equal(s.slack.reactions.find((r) => r.timestamp === next.ts)?.name, "hourglass_flowing_sand");
      assert.deepEqual(s.db.listTurns(s.threads()[0].id).filter((t) => t.role === "user").map((t) => t.source_kind), ["slack", "slack"]);
    } finally {
      await s.close();
    }
  });

  it("keeps an answer that could not be sent, and explains a run lost to a restart", async () => {
    const s = await setup();
    try {
      await s.connect();
      s.slack.failNext.set("chat.postMessage", { status: 429, retryAfter: 1 });
      const { ts } = s.slack.say("늦게 가는 답");
      await waitFor(() => s.slack.calls.filter((c) => c.method === "chat.postMessage").length === 1, "first try");
      assert.equal(s.replies(ts).length, 0);
      await waitFor(() => s.replies(ts).length === 1, "sent after the wait");

      const lost = s.slack.say("느리게: 60000 오래 걸리는 일");
      await waitFor(() => s.orchestrator.getActiveThreadIds().length === 1, "running");
      s.restart();
      await settle(300);
      assert.equal(s.replies(lost.ts).length, 0, "it goes on by itself: the answer still comes");
      await s.call("PATCH", "/api/settings", { runs: { autoResume: false } });
      await waitFor(() => s.replies(lost.ts).length === 1, "it does not go on after all");
      assert.match(s.replies(lost.ts)[0], /끝나기 전에 멈췄습니다/);

      const again = s.slack.say("느리게: 60000 또 오래 걸리는 일");
      await waitFor(() => s.orchestrator.getActiveThreadIds().length === 1, "running");
      s.restart();
      await waitFor(() => s.replies(again.ts).length === 1, "explained");
      assert.match(s.replies(again.ts)[0], /다시 시작되어/);
    } finally {
      await s.close();
    }
  });

  it("says when a run failed, without the error text", async () => {
    const s = await setup();
    try {
      await s.connect();
      const { ts } = s.slack.say("실패해");
      await waitFor(() => s.replies(ts).length === 1, "failure note");
      assert.match(s.replies(ts)[0], /오류로 끝내지 못했습니다/);
      assert.ok(!s.replies(ts)[0].includes("시험용"));
    } finally {
      await s.close();
    }
  });
});
