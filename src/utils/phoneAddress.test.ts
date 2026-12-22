import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { phoneAddress } from "./phoneAddress.js";

const health = {
  remoteUrl: "http://100.64.0.1:4173",
  remoteDnsUrl: "http://mac.tail0.ts.net:4173",
  remoteHttpsUrl: "https://mac.tail0.ts.net:4174",
  remoteListening: true,
};

describe("phoneAddress", () => {
  it("puts the https address first when it is ready", () => {
    assert.deepEqual(phoneAddress(health), {
      primary: "https://mac.tail0.ts.net:4174",
      secure: true,
      others: ["http://mac.tail0.ts.net:4173", "http://100.64.0.1:4173"],
    });
  });

  it("falls back to the http name, then the IP, without https", () => {
    assert.equal(phoneAddress({ ...health, remoteHttpsUrl: null })?.primary, "http://mac.tail0.ts.net:4173");
    assert.equal(phoneAddress({ ...health, remoteHttpsUrl: null, remoteDnsUrl: null })?.primary, "http://100.64.0.1:4173");
    assert.equal(phoneAddress({ ...health, remoteHttpsUrl: null })?.secure, false);
  });

  it("shows nothing while remote access is off", () => {
    assert.equal(phoneAddress({ ...health, remoteListening: false }), null);
    assert.equal(phoneAddress(health, false), null);
    assert.equal(phoneAddress(null), null);
  });
});
