// What a bot's schedule looks at before the bot is woken: sessions that wait for something, a GitHub repository, or a
// web page. The server reads these itself, in fixed ways. So a check that finds nothing costs no model run, and the bot
// needs no tools and no wider view for it: it gets what was found as quoted material.
//
// Nobody can put code here. A schedule only names one of the three and, for a page, its address.

import { execFile } from "node:child_process";
import type { BridgeDB } from "./db.js";
import type { Orchestrator } from "./orchestrator.js";
import { readPage, WatchError } from "./page-read.js";
import type { ScheduleRecord } from "./types.js";
import { oneLine, quoteForwarded, quoteMarkers } from "./untrusted.js";

/** What a look came to. */
export interface Look {
  /** Something to tell the bot. */
  news: boolean;
  text: string;
  /** What is known from now on, once the bot has told of it. */
  seen: string;
  /** For the user, when there is no news. */
  note: string | null;
}

export interface WatchDeps {
  page: (url: string) => Promise<string[]>;
  /** Output of the GitHub CLI in a folder. Throws with what it said. */
  gh: (args: string[], cwd: string) => Promise<string>;
}

const MAX_TEXT = 8_000;
const MAX_ITEMS = 30;
/** Asked of GitHub at most. */
const LIMIT = 200;
/** Of a page, kept to compare with. */
const MAX_KEPT = 300_000;
const MAX_KEYS = 2_000;

/** Put behind the words of the schedule. */
export const material = (text: string) => `Bridge가 방금 읽은 것입니다. 이것만 보고 답하고, 같은 곳을 다시 읽지 않습니다. 길면 새것부터 일부만 담으며, 그것은 실패가 아닙니다.\n${quoteForwarded(quoteMarkers(text))}`;

function clip(lines: string[]): string {
  const out: string[] = [];
  let size = 0;
  for (const l of lines) {
    if (size + l.length > MAX_TEXT) return [...out, `(뒤의 ${lines.length - out.length}줄은 길어서 뺐습니다)`].join("\n");
    size += l.length + 1;
    out.push(l);
  }
  return out.join("\n");
}

interface Seen {
  /** What it was read from: after a change of folder or address, nothing of it counts. */
  of: string;
  items: string[];
}
function readSeen(raw: string | null, of: string): string[] | null {
  try {
    const s = JSON.parse(raw ?? "null") as Seen | null;
    return s?.of === of && Array.isArray(s.items) ? s.items : null;
  } catch {
    return null;
  }
}
const writeSeen = (of: string, items: string[]) => JSON.stringify({ of, items } satisfies Seen);

export async function look(s: ScheduleRecord, seen: string | null, db: BridgeDB, orchestrator: Orchestrator, deps: WatchDeps = realDeps): Promise<Look> {
  if (s.watch === "page") return lookAtPage(s, seen, deps);
  if (s.watch === "repo") return lookAtRepo(s, seen, db, deps);
  return lookAtSessions(s, seen, db, orchestrator);
}

// ---- lists of things: a page of its own for each kind, one line for each thing

interface Item {
  key: string;
  line: string;
}
type Group = { title: string; items: Item[] };

function lookAtList(of: string, groups: Group[], seen: string | null, always: boolean, keep: boolean, extra: string[] = []): Look {
  const before = readSeen(seen, of);
  const known = new Set(before ?? []);
  const all = groups.flatMap((g) => g.items);
  const fresh = all.filter((i) => !known.has(i.key));
  const lines: string[] = [];
  for (const g of groups) {
    if (g.items.length === 0) continue;
    // New ones first, so that a long list does not cut them off.
    const sorted = [...g.items].sort((a, b) => Number(known.has(a.key)) - Number(known.has(b.key)));
    lines.push(`${g.title} ${g.items.length}개${g.items.length >= LIMIT ? " 이상" : ""}`);
    for (const i of sorted.slice(0, MAX_ITEMS)) lines.push(`- ${!before || known.has(i.key) ? "" : "(새로 생김) "}${i.line}`);
    if (sorted.length > MAX_ITEMS) lines.push(`- 그 밖에 ${sorted.length - MAX_ITEMS}개`);
  }
  if (lines.length === 0) lines.push("지금은 아무것도 없습니다.");
  else if (!before) lines.unshift("처음 읽었습니다. 다음부터는 새로 생긴 것에 표시합니다.");
  const now = all.map((i) => i.key);
  // "pr:3:APPROVED" takes the place of the earlier word on number 3: when that comes back, it is news again.
  const about = (key: string) => key.split(":").slice(0, 2).join(":");
  const current = new Set(now.map(about));
  return {
    news: always || fresh.length > 0,
    text: clip([...lines, ...extra]),
    // A list cut by its length may show an old thing again: what was told once stays told.
    seen: writeSeen(of, keep ? [...now, ...[...known].filter((k) => !current.has(about(k)))].slice(0, MAX_KEYS) : now),
    note: null,
  };
}

// ---- sessions

const DAY = 86_400_000;
/** Without a word this long, a session counts as left behind; much later nobody wants to hear of it any more. */
const IDLE_DAYS = [3, 30];

function lookAtSessions(s: ScheduleRecord, seen: string | null, db: BridgeDB, orchestrator: Orchestrator): Look {
  const waiting: Item[] = [];
  const cut: Item[] = [];
  const failed: Item[] = [];
  const idle: Item[] = [];
  const projects = new Map(db.listProjects().map((p) => [p.id, p.name]));
  // What a bot hears it may tell elsewhere: company work only goes to a bot of the company's.
  const workBot = Boolean(s.bot_id && db.isWorkBot(s.bot_id));
  let hidden = 0;
  for (const t of db.listThreads()) {
    if (t.archived || t.bot_id) continue;
    const asks = orchestrator.getPendingPermissions(t.id);
    const latest = db.getLatestTurnPreview(t.id);
    const stop = db.resume.view(t.id);
    const days = latest ? (Date.now() - Date.parse(latest.created_at)) / DAY : 0;
    let to: Item[];
    let key: string;
    let what: string;
    if (asks.length > 0) [to, key, what] = [waiting, `ask:${asks[0].id}`, asks[0].kind === "question" ? "질문에 답을 기다림" : "승인을 기다림"];
    else if (orchestrator.isRunning(t.id) || stop?.state === "waiting" || !latest) continue;
    else if (stop?.state === "offered") [to, key, what] = [cut, `cut:${stop.turn_id}`, "하던 일이 끊겨 이어 갈지 정해야 함"];
    else if (latest.status === "error") [to, key, what] = [failed, `error:${latest.id}`, "오류로 멈춤"];
    else if (!t.pinned && days >= IDLE_DAYS[0] && days < IDLE_DAYS[1]) [to, key, what] = [idle, `idle:${latest.id}`, `${Math.floor(days)}일째 움직임 없음`];
    else continue;
    if (!workBot && db.isWorkThread(t.id)) {
      hidden++;
      continue;
    }
    to.push({ key, line: `${oneLine(t.title, 80)} (${oneLine(projects.get(t.project_id) ?? "", 40)}): ${what}` });
  }
  const groups = [
    { title: "내 답을 기다리는 세션", items: waiting },
    { title: "끊긴 세션", items: cut },
    { title: "오류로 멈춘 세션", items: failed },
    { title: "오래 멈춘 세션", items: idle },
  ];
  return lookAtList("sessions", groups, seen, Boolean(s.watch_always), false, hidden > 0 ? [`회사 프로젝트의 세션 ${hidden}개는 여기에 적지 않았습니다.`] : []);
}

// ---- a repository on GitHub

interface Issue { number: number; title: string }
interface Pull extends Issue { isDraft: boolean; reviewDecision: string }
interface CiRun { databaseId: number; workflowName: string; headBranch: string; conclusion: string; displayTitle: string }

/** The repository has its issues switched off. */
export class NoIssues extends Error {}

const FAILED_CI = new Set(["failure", "timed_out", "startup_failure"]);

async function lookAtRepo(s: ScheduleRecord, seen: string | null, db: BridgeDB, deps: WatchDeps): Promise<Look> {
  const cwd = db.getProject(s.project_id)?.cwd;
  if (!cwd) throw new WatchError("프로젝트 폴더를 찾지 못했습니다.");
  const list = async <T>(args: string[]): Promise<T[]> => {
    const out = await deps.gh(args, cwd);
    try {
      const v = JSON.parse(out || "[]") as T[];
      if (Array.isArray(v)) return v;
    } catch {
      // told below
    }
    throw new WatchError("gh의 답을 읽지 못했습니다.");
  };
  const [runs, pulls, issues] = await Promise.all([
    list<CiRun>(["run", "list", "--status", "completed", "--limit", "100", "--json", "databaseId,workflowName,headBranch,conclusion,displayTitle"]),
    list<Pull>(["pr", "list", "--state", "open", "--limit", String(LIMIT), "--json", "number,title,isDraft,reviewDecision"]),
    list<Issue>(["issue", "list", "--state", "open", "--limit", String(LIMIT), "--json", "number,title"]).catch((err) => {
      if (err instanceof NoIssues) return [];
      throw err;
    }),
  ]);
  // Newest first: the last finished run of each workflow on each branch tells how it stands.
  const last = new Map<string, CiRun>();
  for (const r of runs) {
    const k = `${r.workflowName}\n${r.headBranch}`;
    if (r.conclusion !== "cancelled" && r.conclusion !== "skipped" && !last.has(k)) last.set(k, r);
  }
  const groups = [
    {
      title: "실패한 CI",
      items: [...last.values()].filter((r) => FAILED_CI.has(r.conclusion)).map((r) => ({ key: `ci:${r.databaseId}`, line: `${oneLine(r.workflowName, 60)}, ${oneLine(r.headBranch, 60)} 브랜치: ${oneLine(r.displayTitle)}` })),
    },
    {
      title: "열린 PR",
      items: pulls.map((p) => ({
        key: `pr:${p.number}:${p.isDraft ? "draft" : p.reviewDecision}`,
        line: `#${p.number} ${oneLine(p.title)}${p.isDraft ? " (초안)" : p.reviewDecision === "APPROVED" ? " (승인됨)" : p.reviewDecision === "CHANGES_REQUESTED" ? " (수정 요청)" : ""}`,
      })),
    },
    { title: "열린 이슈", items: issues.map((i) => ({ key: `issue:${i.number}`, line: `#${i.number} ${oneLine(i.title)}` })) },
  ];
  return lookAtList(cwd, groups, seen, Boolean(s.watch_always), true);
}

function runGh(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
    execFile("gh", args, { cwd, env, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const said = String(stderr);
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return reject(new WatchError("프로젝트 폴더나 깃허브 CLI(gh)를 찾지 못했습니다."));
      if (err.killed) return reject(new WatchError("깃허브가 제때 답하지 않았습니다."));
      if (/gh auth login|HTTP 401/i.test(said)) return reject(new WatchError("gh에 로그인되어 있지 않습니다. 터미널에서 gh auth login을 실행해 주세요."));
      if (/no git remotes|not a git repository|none of the git remotes/i.test(said)) return reject(new WatchError("깃허브에 연결된 폴더가 아닙니다. 봇 설정에서 프로젝트를 확인해 주세요."));
      // Not to the user's words: the reason goes out with the notice, and this may name private repositories.
      console.warn(`[watch] gh ${args.slice(0, 2).join(" ")}: ${oneLine(said, 300)}`);
      reject(/disabled issues/i.test(said) ? new NoIssues() : new WatchError("깃허브를 읽지 못했습니다. 이 폴더에서 gh issue list가 되는지 터미널에서 확인해 주세요."));
    });
  });
}

// ---- a web page

async function lookAtPage(s: ScheduleRecord, seen: string | null, deps: WatchDeps): Promise<Look> {
  if (!s.watch_url) throw new WatchError("살필 페이지의 주소가 없습니다. 예약을 고쳐 적어 주세요.");
  const lines = await deps.page(s.watch_url);
  const before = readSeen(seen, s.watch_url);
  let size = 0;
  const kept = lines.filter((l) => (size += l.length + 1) <= MAX_KEPT);
  const next = writeSeen(s.watch_url, kept);
  const where = `페이지: ${s.watch_url}`;
  if (!before) {
    return s.watch_always
      ? { news: true, text: clip([where, "처음 읽었습니다. 지금 내용:", ...kept]), seen: next, note: null }
      : { news: false, text: "", seen: next, note: "지금 내용을 저장했습니다. 다음부터 바뀐 부분을 알려 드립니다." };
  }
  // Lines that only moved are no news.
  const left = new Map<string, number>();
  for (const l of before) left.set(l, (left.get(l) ?? 0) + 1);
  const added = kept.filter((l) => {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    return n === 0;
  });
  const removed = before.filter((l) => {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    return n > 0;
  });
  if (added.length + removed.length === 0) {
    return { news: Boolean(s.watch_always), text: [where, "지난번과 같습니다."].join("\n"), seen: next, note: null };
  }
  const half = (list: string[]) => clip(list).slice(0, MAX_TEXT / 2);
  const text = [where, ...(added.length > 0 ? ["새로 나온 줄:", half(added)] : []), ...(removed.length > 0 ? ["없어진 줄:", half(removed)] : [])].join("\n");
  return { news: true, text, seen: next, note: null };
}

const realDeps: WatchDeps = { page: (url) => readPage(url), gh: runGh };
