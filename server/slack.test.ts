import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { describe, it } from "node:test";
import { APP_TOKEN, FakeSlack, PERSON, TEAM } from "../scripts/fake-slack.js";
import { slackClient } from "./connectors/slack/api.js";
import { SlackSocket } from "./connectors/slack/socket.js";
import { DAY, settle, setup, STRANGER, waitFor } from "./slack-test-kit.js";

describe("Slack conversations", () => {
  it("runs a whole conversation: DM, answer in the thread, reply, approval button", async () => {
    const s = await setup();
    try {
      await s.connect();
      const { ts } = s.slack.say("상태 알려줘");
      await waitFor(() => s.replies(ts).length === 1, "first answer");
      assert.equal(s.replies(ts)[0], "받았습니다: 상태 알려줘");
      assert.deepEqual(s.slack.reactions[0], { channel: s.slack.dm(), timestamp: ts, name: "eyes" });
      const [thread] = s.threads();
      assert.equal(thread.project_id, s.project.id);
      assert.equal(thread.claude_perm_mode, "acceptEdits");
      assert.equal(s.db.listTurns(thread.id)[0].source_kind, "slack");
      assert.equal(s.db.getBot(s.bot.id)!.home_thread_id, null, "a Slack thread does not replace the bot's own conversation");

      const long = `echo ${"a".repeat(90)} && rm -rf build`;
      s.slack.say(`허용 물어봐: ${long}`, { thread_ts: ts });
      await waitFor(() => s.slack.fromBot().some((m) => s.slack.buttons(m).length > 0), "approval request");
      const ask = s.slack.fromBot().find((m) => m.blocks)!;
      assert.equal(ask.thread_ts, ts);
      assert.ok(JSON.stringify(ask.blocks).includes("rm -rf build"), "the whole command is shown, not a shortened title");
      assert.deepEqual(s.slack.buttons(ask).map((b) => b.text!.text), ["이번만 허용", "거부", "이 턴 bash 모두 허용"]);
      s.slack.press(ask, "이번만 허용");
      await waitFor(() => s.replies(ts).some((t) => t.startsWith("실행했습니다")), "answer after approval");
      await waitFor(() => ask.text.includes("허용했습니다."), "buttons replaced");
      assert.equal(s.slack.buttons(ask).length, 0);
      assert.equal(s.threads().length, 1, "still the same session");
      assert.ok(s.slack.acks.length >= 3, "every envelope was acknowledged");
    } finally {
      await s.close();
    }
  });

  it("answers each message in its own thread when a reply comes while an answer is being written", async () => {
    const s = await setup();
    try {
      await s.connect();
      const { ts } = s.slack.say("천천히: 700 첫 글");
      await waitFor(() => s.threads().length === 1 && s.orchestrator.isRunning(s.threads()[0].id), "running");
      await settle(300);
      s.slack.say("둘째 글", { thread_ts: ts });
      const other = s.slack.say("다른 스레드");
      await waitFor(() => s.replies(ts).length === 2 && s.replies(other.ts).length === 1, "three answers");
      await s.idle();
      await settle();
      assert.deepEqual(s.replies(ts), ["받았습니다: 천천히: 700 첫 글", "받았습니다: 둘째 글"]);
      assert.deepEqual(s.replies(other.ts), ["받았습니다: 다른 스레드"]);
    } finally {
      await s.close();
    }
  });

  it("handles a redelivered event once, and never its own messages", async () => {
    const s = await setup();
    try {
      await s.connect();
      const { ts, event } = s.slack.say("한 번만");
      const again = s.slack.push(event);
      s.slack.push({ ...event, payload: { ...event.payload, event_id: "EvOTHER" } });
      await waitFor(() => s.replies(ts).length > 0, "answer");
      await s.idle();
      await settle();
      assert.equal(s.threads().length, 1);
      assert.deepEqual(s.db.listTurns(s.threads()[0].id).map((t) => t.role), ["user", "primary"]);
      assert.equal(s.replies(ts).length, 1, "its own answer came back as an event and was ignored");
      assert.ok(s.slack.acks.includes(again), "the duplicate is acknowledged too");
    } finally {
      await s.close();
    }
  });

  it("does nothing at all for someone who is not on the list, live or after a gap", async () => {
    const s = await setup();
    try {
      await s.connect();
      s.slack.say("나도 써도 돼?", { from: STRANGER });
      s.slack.say("채널 글", { channel_type: "channel" });
      s.slack.drop();
      s.slack.say("끊긴 사이에", { from: STRANGER });
      await waitFor(() => s.slack.connections === 2, "reconnect");
      await settle();
      assert.equal(s.threads().length, 0);
      assert.equal(s.slack.fromBot(STRANGER).length + s.slack.fromBot().length, 0);
      const dump = fs.readFileSync(`${s.dbFile}-wal`).toString("latin1") + fs.readFileSync(s.dbFile).toString("latin1");
      assert.ok(dump.includes(PERSON), "the check can see stored ids");
      assert.ok(!dump.includes(STRANGER), "not even the id is stored");
    } finally {
      await s.close();
    }
  });

  it("picks up messages and thread replies sent while disconnected, in order, once", async () => {
    const s = await setup();
    try {
      await s.connect();
      const first = s.slack.say("첫 대화");
      await waitFor(() => s.replies(first.ts).length === 1, "first answer");
      s.slack.failNext.set("apps.connections.open", { status: 503 });
      s.slack.drop();
      s.slack.say("끊긴 사이 답글", { thread_ts: first.ts });
      const second = s.slack.say("끊긴 사이 새 글");
      await waitFor(() => s.replies(first.ts).length === 2 && s.replies(second.ts).length === 1, "answers after the gap");
      s.slack.drop();
      await waitFor(() => s.slack.connections === 3, "another reconnect");
      await s.idle();
      await settle();
      assert.equal(s.replies(first.ts)[1], "받았습니다: 끊긴 사이 답글");
      assert.equal(s.slack.fromBot().length, 3, "nothing ran twice");
    } finally {
      await s.close();
    }
  });

  it("does not run what waited more than a day, and says so once", async () => {
    const s = await setup();
    try {
      await s.connect();
      s.slack.drop();
      // The Mac was away for three days.
      const row = s.db.connectors.channelOf("slack", TEAM, PERSON)!;
      const raw = (s.db as unknown as { db: { prepare: (q: string) => { run: (...a: unknown[]) => void } } }).db;
      raw.prepare("UPDATE connector_channels SET since_ts = ?, last_ts = ? WHERE channel = ?").run(s.slack.ts(Date.now() - 3 * DAY), s.slack.ts(Date.now() - 3 * DAY), row.channel);
      s.slack.list().push({ ts: s.slack.ts(Date.now() - 2 * DAY), user: PERSON, text: "이틀 전 부탁" }, { ts: s.slack.ts(Date.now() - 1.5 * DAY), user: PERSON, text: "어제 부탁" });
      const fresh = s.slack.say("방금 부탁", { silent: true });
      await waitFor(() => s.replies(fresh.ts).length === 1, "the fresh one runs");
      await s.idle();
      const notes = s.slack.fromBot().filter((m) => /하루가 넘게/.test(m.text));
      assert.equal(notes.length, 1);
      assert.match(notes[0].text, /메시지 2건은/);
      assert.equal(s.threads().length, 1);
    } finally {
      await s.close();
    }
  });

  it("does not pick up messages written while it was switched off", async () => {
    const s = await setup();
    try {
      await s.connect();
      await s.patch({ enabled: false });
      await waitFor(() => !s.slack.connected, "socket closed");
      s.slack.say("꺼진 사이에", { silent: true });
      await s.connect();
      await settle();
      assert.equal(s.threads().length, 0);
    } finally {
      await s.close();
    }
  });

  it("splits a long answer into the thread and masks credentials", async () => {
    const s = await setup();
    try {
      await s.connect();
      const long = s.slack.say("길게: 20000");
      await waitFor(() => s.replies(long.ts).length === 3, "three parts");
      assert.ok(s.replies(long.ts).every((t) => t.length <= 12_000));
      const key = `ghp_${"q7W8".repeat(9)}`;
      const leak = s.slack.say(`키는 ${key} 그리고 ${os.homedir()}/메모.md`);
      await waitFor(() => s.replies(leak.ts).length === 1, "masked answer");
      assert.equal(s.replies(leak.ts)[0], "받았습니다: 키는 [가림] 그리고 ~/메모.md");
    } finally {
      await s.close();
    }
  });
});

describe("Socket Mode connection", () => {
  it("reconnects after sleep, when Slack goes quiet, and when Slack asks; stops when Socket Mode is off", async () => {
    const slack = new FakeSlack();
    const base = await slack.listen();
    const dropped: string[] = [];
    let fatal = "";
    const socket = new SlackSocket({
      open: slackClient(APP_TOKEN, base),
      base,
      onConnected: () => {},
      onDropped: (r) => dropped.push(r),
      onEnvelope: () => {},
      onFatal: (e) => (fatal = (e as Error).message),
      log: () => {},
    });
    const inner = socket as unknown as { lastTick: number; lastPing: number; check: () => void };
    try {
      socket.start();
      await waitFor(() => slack.connections === 1, "first connection");
      inner.lastTick = Date.now() - 60_000;
      inner.check();
      await waitFor(() => slack.connections === 2, "after sleep");
      inner.check();
      await settle(50);
      assert.equal(slack.connections, 2, "silence means nothing before the first ping");
      slack.ping();
      await waitFor(() => inner.lastPing > 0, "ping seen");
      inner.lastPing = Date.now() - 61_000;
      inner.check();
      await waitFor(() => slack.connections === 3, "after silence");
      await settle(30);
      slack.send({ type: "disconnect", reason: "refresh_requested" });
      await waitFor(() => slack.connections === 4, "after a refresh");
      await settle(30);
      assert.deepEqual(dropped, ["잠자기에서 깨어남", "응답 없음", "Slack이 연결을 바꿈"]);
      slack.send({ type: "disconnect", reason: "link_disabled" });
      await waitFor(() => fatal !== "", "switched off");
      assert.match(fatal, /Socket Mode가 꺼져/);
    } finally {
      socket.stop();
      await slack.close();
    }
  });
});
