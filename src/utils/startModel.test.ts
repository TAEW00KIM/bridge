import assert from "node:assert/strict";
import { it } from "node:test";
import type { AppSettings, Provider, ProviderInfo } from "../types";
import { startModel } from "./startModel";

const info = (id: Provider, models: string[], defaultModel?: string) => ({ id, name: id, installed: true, desc: "", models: models.map((m) => ({ id: m, label: m })), defaultModel }) as unknown as ProviderInfo;
const providers = [info("claude", ["opus", "sonnet"]), info("agy", ["neon-old", "neon-new"], "neon-new"), info("codex", ["sol", "astra"], "sol")];
const settings = (claude: string, agy: string, codex: string) => ({ models: { claude, agy, codex } }) as unknown as AppSettings;
const all = (list: ProviderInfo[], s: AppSettings | null) => (["claude", "agy", "codex"] as const).map((p) => startModel(p, list, s));

it("starts with the model chosen in the settings", () => {
  assert.deepEqual(all(providers, settings("sonnet", "neon-old", "astra")), ["sonnet", "neon-old", "astra"]);
  assert.equal(startModel("codex", [], settings("opus", "auto", "astra")), "astra", "also before the catalog is there");
});

it("takes what the catalog names on auto, and while the settings are not there yet", () => {
  assert.deepEqual(all(providers, settings("opus", "auto", "auto")), ["opus", "neon-new", "sol"]);
  assert.deepEqual(all(providers, null), ["opus", "neon-new", "sol"]);
  assert.ok(all([], null).every(Boolean));
});
