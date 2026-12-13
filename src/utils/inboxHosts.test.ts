import { test } from "node:test";
import assert from "node:assert/strict";
import { mapInboxHosts } from "./inboxHosts";
import type { TurnRecord } from "../types";

type T = Pick<TurnRecord, "id" | "role" | "delivered_via">;
const user = (id: string): T => ({ id, role: "user", delivered_via: null });
const pulled = (id: string): T => ({ id, role: "user", delivered_via: "inbox" });
const agent = (id: string, role: TurnRecord["role"] = "primary"): T => ({ id, role, delivered_via: null });
const ids = (m: Map<string, T[]>) => Object.fromEntries([...m].map(([k, v]) => [k, v.map((t) => t.id)]));

test("pulled messages move into the agent turn that read them, in pull order", () => {
  const turns = [user("u1"), agent("a1"), pulled("i1"), pulled("i2"), user("u2"), agent("a2")];
  assert.deepEqual(ids(mapInboxHosts(turns)), { a1: ["i1", "i2"] });
});

test("a pull right after a verifier turn belongs to that verifier turn", () => {
  assert.deepEqual(ids(mapInboxHosts([user("u1"), agent("a1"), agent("v1", "verifier"), pulled("i1")])), { v1: ["i1"] });
});

test("a pulled message with no agent turn directly before it stays where it is", () => {
  const turns = [pulled("i0"), user("u1"), pulled("i1"), agent("a1"), agent("s1", "system"), pulled("i2")];
  assert.deepEqual(ids(mapInboxHosts(turns)), {});
});
