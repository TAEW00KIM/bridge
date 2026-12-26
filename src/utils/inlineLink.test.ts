import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseInlineCodePath, parseInlineCodeUrl } from "./inlineLink";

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

describe("parseInlineCodePath", () => {
  const plain = (raw: string) => assert.equal(parseInlineCodePath(raw), null, raw);
  const links = (raw: string, path = raw, lineHint?: string) =>
    assert.deepEqual(parseInlineCodePath(raw), lineHint ? { path, lineHint } : { path }, raw);

  it("accepts files under a home folder, with Korean names and spaces", () => {
    links("~/Desktop/md/demo-20260101/design-system.html");
    links("/Users/demo/Projects/app/src/a.ts");
    links("~/Desktop/내 문서/회의 노트 (1).md");
    links("~/Library/Application Support/Demo/state.json");
    links("~/notes/C# 50% & 정리.PDF");
    links("  ~/notes/a.md ", "~/notes/a.md");
  });

  it("accepts relative paths that have a folder and a file ending", () => {
    for (const p of ["src/a.ts", "docs/b.md", "./a.ts", "../other/a.ts", ".github/workflows/ci.yml", "문서/보고.md", "app/[id]/page.tsx"]) links(p);
  });

  it("takes the line number off the path", () => {
    links("src/a.ts:12", "src/a.ts", "L12");
    links("src/a.ts:12-20", "src/a.ts", "L12-L20");
    links("src/a.ts:12:3", "src/a.ts", "L12");
    links("src/a.ts:12:3-14:5", "src/a.ts", "L12");
    links("src/a.ts#L12", "src/a.ts", "L12");
    links("src/a.ts#L12-L20", "src/a.ts", "L12-L20");
    links("~/내 문서/a.md:7", "~/내 문서/a.md", "L7");
  });

  it("leaves commands plain", () => {
    for (const c of [
      "rm -rf /tmp/x", "rm docs/b.md", "node scripts/a.mjs", "cat ~/a.md", "~/run.sh out.txt", "~/bin/tool --out a.json",
      "~/bin/tool -v a.json", "~/bin/tool ~/a.md", "~/bin/tool ./a.md", "~/a.sh && ~/b.sh", "src/a.ts src/b.ts", "src/a.ts,src/b.ts",
      "~/bin/tool out.txt", "KEY=src/a.ts", "sh ./a.sh", "echo x > src/a.ts",
    ]) plain(c);
  });

  it("leaves routes, slash commands, branches, versions and folders plain", () => {
    for (const c of [
      "/api/files/raw", "/api/schema.json", "/sw.js", "/compact", "/btw", "/tmp/a.log", "feature/ios-app", "origin/release-1.2",
      "v1.2.3", "1.2/1.3", "2.1.400", "index.ts", "README.md", "~/Desktop/md", "~/Desktop/md/", "src/", "~/Applications/Demo.app",
      "~/.zshrc", "~/demo/.env", "src/.ts", "certs/a.pem", "and/or", "@scope/pkg/index.js", "@/components/a.tsx", "",
    ]) plain(c);
  });

  it("leaves globs, placeholders, addresses and several lines plain", () => {
    for (const c of [
      "src/**/*.ts", ".../a.ts", "src/.../a.ts", "src/…/a.ts", "src/{a,b}.ts", "raw/<id>.md", "$HOME/a.md", "`~/a.md", "\"src/a.ts\"",
      "https://example.com/a.html", "example.com/a.html", "file:///Users/demo/a.md", "host:~/a.log", "main:src/a.ts", "//cdn/a.js",
      "~/a.md\n~/b.md", "src/a.ts?raw=1", "~/\ud83d/a.md",
    ]) plain(c);
  });
});
