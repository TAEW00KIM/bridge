import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseInlineCodeUrl } from "./inlineLink";

describe("parseInlineCodeUrl", () => {
  it("accepts clean http and https URLs including localhost and paths", () => {
    assert.equal(parseInlineCodeUrl("https://kimtaewoo.dev/lab/"), "https://kimtaewoo.dev/lab/");
    assert.equal(parseInlineCodeUrl("https://kimtaewoo.dev/en/#work"), "https://kimtaewoo.dev/en/#work");
    assert.equal(parseInlineCodeUrl("http://localhost:4173/api/health"), "http://localhost:4173/api/health");
    assert.equal(parseInlineCodeUrl("http://127.0.0.1:5173/"), "http://127.0.0.1:5173/");
  });

  it("rejects relative paths, placeholders, non-http schemes, and multiline code", () => {
    assert.equal(parseInlineCodeUrl("/lab/"), null);
    assert.equal(parseInlineCodeUrl("3cbeb6d"), null);
    assert.equal(parseInlineCodeUrl("https://..."), null);
    assert.equal(parseInlineCodeUrl("https://<host>/path"), null);
    assert.equal(parseInlineCodeUrl("javascript:alert(1)"), null);
    assert.equal(parseInlineCodeUrl("https://kimtaewoo.dev\nsecond line"), null);
    assert.equal(parseInlineCodeUrl("curl https://kimtaewoo.dev"), null);
  });
});
