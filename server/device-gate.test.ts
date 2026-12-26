// A device of the same Tailscale account is not the user yet: programs run on it, too. Until it is registered it gets
// nothing. The addresses come from the router, so one added later is covered without touching this file.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { GUEST, HERE, isolate, MAC2, routesOf, startBridge } from "./device-kit.js";
import { updateSettings } from "./settings.js";

const dir = isolate("gate");
let b: Awaited<ReturnType<typeof startBridge>>;
/** What an unregistered device needs to register. */
const REGISTRATION = "/api/device-registration";
/** The name and icons of the Home Screen app, which browsers fetch without cookies. */
const MANIFEST = "/manifest.json";

before(async () => {
  b = await startBridge(path.join(dir, "t.sqlite"));
});
after(async () => {
  await b.stop();
});

describe("an unregistered device of the same account", () => {
  it("is refused at every address of the router", async () => {
    const all = routesOf(b.app).filter((r) => r.url !== REGISTRATION && r.url !== MANIFEST);
    assert.ok(all.length > 100, `only ${all.length} addresses found`);
    for (const must of ["GET /api/events", "GET /api/threads/x/stream", "GET /api/terminals/x/stream", "POST /api/terminals", "GET /api/files/raw", "POST /api/uploads", "GET /api/health", "PATCH /api/settings", "GET /api/bots", "POST /api/threads/x/messages"]) {
      assert.ok(all.some((r) => `${r.method} ${r.url}` === must), `${must} is not in the list`);
    }
    const open: string[] = [];
    for (const { method, url } of all) {
      const res = await b.ask(MAC2, method, url, method === "GET" ? {} : { body: {} });
      res.close();
      if (res.status !== 401) open.push(`${method} ${url} -> ${res.status}`);
    }
    assert.deepEqual(open, [], `${open.length} of ${all.length} addresses answered`);
  });

  it("is refused for the app's own files and for addresses that do not exist", async () => {
    for (const url of ["/", "/index.html", "/sw.js", "/assets/index.js", "/no/such/page", "/api/no-such", "/api/%65vents", "//api/events", "/API/events"]) {
      for (const method of ["GET", "HEAD", "POST", "OPTIONS"]) {
        const res = await b.ask(MAC2, method, url);
        res.close();
        assert.equal(res.status, 401, `${method} ${url}`);
      }
    }
  });
});

describe("the name of this Mac", () => {
  it("is all the Home Screen file tells besides what is in the source, and is escaped on the page", async (t) => {
    if (!fs.existsSync("dist/index.html")) return t.skip("no web build");
    updateSettings({ macs: { name: '<b>"집"', others: [{ name: "secret-mac", url: "https://secret.tail00000.ts.net" }] } });
    const res = await b.ask(MAC2, "GET", MANIFEST);
    assert.equal(res.json.short_name, '<b>"집"');
    assert.doesNotMatch(res.text, /secret/);
    const page = await b.ask(HERE, "GET", "/");
    assert.match(page.text, /<title>&#60;b&#62;&#34;집&#34; - Bridge<\/title>/);
    assert.match(page.text, /apple-mobile-web-app-title" content="&#60;b&#62;/);
    updateSettings({ macs: { name: "", others: [] } });
    assert.match((await b.ask(HERE, "GET", "/")).text, /<title>Bridge<\/title>/);
  });
});

describe("who was let in or kept out before", () => {
  it("stays so: this Mac in, another account out", async () => {
    assert.equal((await b.ask(HERE, "GET", "/api/threads")).status, 200);
    assert.equal((await b.ask(GUEST, "GET", "/api/threads")).status, 403);
    assert.equal((await b.ask(GUEST, "GET", REGISTRATION)).status, 403);
  });
});
