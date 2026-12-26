import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildFolders, getOrderedVisibleThreads, projectNameBeside, reorderIds } from "./sidebarRows";
import type { ProjectGroup, ProjectRecord, ThreadRecord } from "../types";

const project = (name: string, group_name: ProjectGroup = "개발") =>
  ({ id: name, name, cwd: `/tmp/${name}`, group_name }) as ProjectRecord;
const session = (title: string, project_id: string, extra: Partial<ThreadRecord> = {}) =>
  ({ id: title, title, project_id, archived: 0, bot_id: null, parent_thread_id: null, ...extra }) as ThreadRecord;

/** "가계부:line(가계부)" for each line of the only folder, the empty ones behind a bar. */
function lines(projects: ProjectRecord[], threads: ThreadRecord[], matches?: Parameters<typeof buildFolders>[2]): string {
  const [folder] = buildFolders(projects, threads, matches);
  const words = (rows: typeof folder.rows) =>
    rows.map((r) => `${r.project.name}:${r.shape}(${r.threads.map((t) => t.title).join(",")})${r.allWaitingAbove ? "^" : ""}`).join(" ");
  return folder.empties.length ? `${words(folder.rows)} | ${words(folder.empties)}` : words(folder.rows);
}

describe("the lines of a folder", () => {
  const ledger = project("가계부");

  it("puts a project without a session behind the others", () => {
    assert.equal(lines([ledger, project("쇼핑몰")], [session("결제", "쇼핑몰")]), "쇼핑몰:line(결제) | 가계부:empty()");
  });

  it("puts the only session on one line with its project", () => {
    assert.equal(lines([ledger], [session("가계부", "가계부")]), "가계부:line(가계부)");
  });

  it("keeps the project line above two sessions, and above one with a session under it", () => {
    assert.equal(lines([ledger], [session("하나", "가계부"), session("둘", "가계부")]), "가계부:list(하나,둘)");
    assert.equal(
      lines([ledger], [session("하나", "가계부"), session("아래", "가계부", { parent_thread_id: "하나" })]),
      "가계부:list(하나,아래)"
    );
  });

  it("does not count archived sessions and conversations of a bot", () => {
    const gone = session("지난 일", "가계부", { archived: 1 });
    const bots = session("아침 정리", "가계부", { bot_id: "b" });
    assert.equal(lines([ledger], [gone, bots]), " | 가계부:empty()");
    assert.equal(lines([ledger], [gone, bots, session("하나", "가계부")]), "가계부:line(하나)");
  });

  it("counts a session as one of its project while it waits at the top", () => {
    const waits = session("하나", "가계부", { waitingApproval: true });
    assert.equal(lines([ledger], [waits]), "가계부:line(하나)^");
    assert.equal(lines([ledger], [waits, session("둘", "가계부")]), "가계부:list(하나,둘)");
    assert.equal(lines([ledger], [waits, session("둘", "가계부", { waitingApproval: true })]), "가계부:list(하나,둘)^");
  });

  it("keeps the shape in a search and leaves out what does not match", () => {
    const threads = [session("하나", "가계부", { waitingApproval: true }), session("둘", "가계부"), session("결제", "쇼핑몰")];
    const all = [ledger, project("쇼핑몰"), project("빈 곳")];
    assert.equal(lines(all, threads, (_, t) => t.title === "하나"), "가계부:list(하나)");
    assert.equal(lines(all, threads, (p) => p.name === "쇼핑몰"), "쇼핑몰:line(결제)");
    assert.equal(lines(all, threads, () => false), "");
  });

  it("leaves the projects of Main as headings, whatever they hold", () => {
    const desk = project("Main", "Main");
    assert.equal(lines([desk], []), "Main:folder()");
    assert.equal(lines([desk], [session("하나", "Main")]), "Main:folder(하나)");
  });

  it("counts all projects of a folder and leaves out folders without one", () => {
    const folders = buildFolders([ledger, project("산책", "생활"), project("빈 곳")], [session("하나", "가계부")]);
    assert.deepEqual(folders.map((f) => [f.group, f.projects.length]), [["개발", 2], ["생활", 1]]);
  });

  it("puts a project without a folder under 개발", () => {
    assert.deepEqual(buildFolders([project("옛것", "" as ProjectGroup)], []).map((f) => f.group), ["개발"]);
  });
});

describe("the name beside the title", () => {
  it("is left out when both are the same but for capitals and spaces", () => {
    assert.equal(projectNameBeside(project("Shop"), session("shop ", "Shop")), "");
    assert.equal(projectNameBeside(project("가계부".normalize("NFD")), session("가계부", "가계부")), "");
    assert.equal(projectNameBeside(project("Shop"), session("결제", "Shop")), "Shop");
  });
});

describe("the order", () => {
  it("counts sessions from top to bottom as they are drawn, also those that wait at the top", () => {
    const projects = [project("빈 곳"), project("쇼핑몰"), project("산책", "생활"), project("Main", "Main"), project("가계부")];
    const threads = [
      session("산책", "산책"),
      session("결제", "쇼핑몰"),
      session("배송", "쇼핑몰", { waitingApproval: true }),
      session("결제 시험", "쇼핑몰", { parent_thread_id: "결제" }),
      session("비서", "Main"),
      session("가계부", "가계부"),
      session("지난 일", "가계부", { archived: 1 }),
    ];
    assert.deepEqual(getOrderedVisibleThreads(projects, threads).map((t) => t.title), ["비서", "결제", "결제 시험", "배송", "가계부", "산책"]);
  });

  it("does not lose sessions that name each other as parent", () => {
    const loop = [session("하나", "가계부", { parent_thread_id: "둘" }), session("둘", "가계부", { parent_thread_id: "하나" })];
    assert.equal(getOrderedVisibleThreads([project("가계부")], loop).length, 2);
  });

  it("moves one before or after another", () => {
    assert.deepEqual(reorderIds(["a", "b", "c"], "a", "c", "after"), ["b", "c", "a"]);
    assert.deepEqual(reorderIds(["a", "b", "c"], "c", "a", "before"), ["c", "a", "b"]);
    assert.equal(reorderIds(["a", "b"], "a", "a", "before"), null);
    assert.equal(reorderIds(["a", "b"], "a", "x", "before"), null);
  });
});
