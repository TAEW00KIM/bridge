// Two Bridges on one Mac, each with its own port: a browser keeps cookies by host name alone, whatever the port.
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { HERE, isolate, MAC2, startBridge } from "./device-kit.js";

const REG = "/api/device-registration";
const dir = isolate("two");
type Bridge = Awaited<ReturnType<typeof startBridge>>;

/** One browser: what a server sets replaces what another set under the same name. */
async function register(b: Bridge, browser: Record<string, string>) {
  const asked = await b.ask(MAC2, "POST", REG, { body: {}, cookies: browser });
  Object.assign(browser, asked.cookies);
  const req = (await b.ask(HERE, "GET", "/api/devices")).json.requests[0];
  assert.equal((await b.ask(HERE, "POST", `/api/devices/requests/${req.id}/allow`, { body: { code: req.code } })).status, 200);
  const got = await b.ask(MAC2, "GET", REG, { cookies: browser });
  assert.equal(got.json.state, "registered");
  Object.assign(browser, got.cookies);
}
const reads = async (b: Bridge, cookies: Record<string, string>) => (await b.ask(MAC2, "GET", "/api/threads", { cookies })).status;

describe("two servers on one Mac", () => {
  it("keep a browser registered with both, and a secret of one is worth nothing to the other", async () => {
    const work = await startBridge(path.join(dir, "work.sqlite"));
    const home = await startBridge(path.join(dir, "home.sqlite"));
    try {
      const browser: Record<string, string> = {};
      await register(work, browser);
      assert.equal(await reads(home, browser), 401, "registered with one is not registered with the other");
      await register(home, browser);
      assert.deepEqual([await reads(work, browser), await reads(home, browser)], [200, 200]);
    } finally {
      await work.stop();
      await home.stop();
    }
  });
});
