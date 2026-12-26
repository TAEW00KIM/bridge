import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import zlib from "node:zlib";
import { isPublicAddress, pageLines, pageUrl, readPage, type PageNet } from "./page-read.js";

describe("which addresses may be read", () => {
  it("takes public pages only", () => {
    for (const ok of ["https://example.com/a?b=1", "http://example.com", "https://1.1.1.1/", "https://한국.kr/길"]) assert.ok(pageUrl(ok), ok);
    assert.equal(pageUrl(" https://example.com/a#part "), "https://example.com/a");
    for (const bad of [
      "file:///etc/hosts", "ftp://example.com", "example.com", "", null, 5, "https://user:pw@example.com", "https://example.com:8443/", "http://localhost/", "http://localhost.localdomain.local/",
      "http://127.0.0.1/", "http://127.1/", "http://0x7f000001/", "http://2130706433/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://10.0.0.1/", "http://100.100.1.1/", "https://mac.tail1234.ts.net/",
      "http://localhost./", "http://nas./", "https://ts.net/", "http://printer.local/", "http://intranet/", "http://0.0.0.0/", "http://169.254.169.254/latest", `https://example.com/${"a".repeat(2_000)}`,
    ]) assert.equal(pageUrl(bad), null, String(bad));
  });

  it("knows the addresses that lead home, also when they are wrapped", () => {
    for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "100.64.0.1", "100.127.255.255", "169.254.1.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "::", "::1", "::ffff:8.8.8.8", "::127.0.0.1", "64:ff9b::7f00:1", "fe80::1", "fd7a:115c:a1e0::1", "ff02::1", "2002:7f00:1::", "2001::1", "2001:db8::1", "nonsense"]) assert.equal(isPublicAddress(ip), false, ip);
  });
});

describe("the text of a page", () => {
  it("is what a reader sees, line by line", () => {
    const html = `<!doctype html><html><head><title>채용 공고</title><style>p{}</style><script>var a = "<p>숨은 글</p>";</script></head>
      <body><!-- <p>주석</p> --><h1>열린   자리</h1><p>백엔드 <b>개발자</b>&nbsp;&amp; 디자이너<br>서울</p><ul><li>1 &lt; 2</li><li>둘</li></ul>
      <table><tr><td>이름</td><td>값</td></tr></table><noscript>켜세요</noscript><p>끝&#8203;</p></body></html>`;
    assert.deepEqual(pageLines(html), ["채용 공고", "열린 자리", "백엔드 개발자 & 디자이너", "서울", "1 < 2", "둘", "이름 값", "끝"]);
  });

  it("does not take long over a page made to be slow", () => {
    for (const bad of ["<script>".repeat(200_000), "<!--".repeat(400_000), "<".repeat(1_500_000), "<svg><p>".repeat(150_000), "&#".repeat(800_000), "<p title='".repeat(150_000)]) {
      const from = performance.now();
      pageLines(bad);
      assert.ok(performance.now() - from < 2_000, bad.slice(0, 8));
    }
  });
});

describe("reading", () => {
  let base: string;
  let asked: http.IncomingHttpHeaders[] = [];
  const body = `<p>${"글이 있는 페이지입니다. ".repeat(4)}</p>`;
  const server = http.createServer((req, res) => {
    asked.push(req.headers);
    const to = (code: number, headers: http.OutgoingHttpHeaders, b: string | Buffer = "") => (res.writeHead(code, headers), void res.end(b));
    const html = { "content-type": "text/html; charset=utf-8" };
    switch (req.url) {
      case "/ok": return to(200, html, body);
      case "/gzip": return to(200, { ...html, "content-encoding": "gzip" }, zlib.gzipSync(body));
      case "/bomb": return to(200, { ...html, "content-encoding": "gzip" }, zlib.gzipSync(Buffer.alloc(60_000_000, "a")));
      case "/euc": return to(200, { "content-type": "text/html" }, Buffer.concat([Buffer.from('<meta charset="euc-kr"><p>'), Buffer.from("b0a1b3aab4d9", "hex"), Buffer.from(` ${"text ".repeat(10)}</p>`)]));
      case "/move": return to(302, { location: "/ok" });
      case "/home": return to(302, { location: "http://127.0.0.1:1/secret" });
      case "/loop": return to(302, { location: "/loop" });
      case "/gone": return to(404, html, body);
      case "/empty": return to(200, html, "<div id=root></div><script>draw()</script>");
      case "/pdf": return to(200, { "content-type": "application/pdf" }, "%PDF");
      case "/big": return to(200, html, Buffer.alloc(3_000_000, "a"));
    }
  });
  /** The test server passes for a public one under this name. */
  const net: PageNet = {
    resolve: async (host) => [{ address: host === "page.test" ? "127.0.0.1" : host, family: 4 }],
    isPublic: () => true,
    accept: (u) => (new URL(u).hostname === "page.test" ? u : null),
  };
  before(async () => {
    await once(server.listen(0, "127.0.0.1"), "listening");
    base = `http://page.test:${(server.address() as AddressInfo).port}`;
  });
  after(() => (server.closeAllConnections(), void server.close()));

  it("reads, unpacks, decodes and follows, and sends nothing about the user", async () => {
    for (const p of ["/ok", "/gzip", "/move"]) assert.match((await readPage(base + p, net))[0], /^글이 있는/, p);
    assert.match((await readPage(`${base}/euc`, net))[0], /^가나다 text/);
    assert.ok(asked.every((h) => !h.cookie && !h.authorization && !h.referer));
  });

  it("says why it could not", async () => {
    const why = async (p: string, use = net) => readPage(p.startsWith("http") ? p : base + p, use).then(() => "", (e: Error) => e.message);
    assert.match(await why("/home"), /누구나 볼 수 있는/, "a page cannot send it home");
    assert.match(await why("/loop"), /계속 넘겨/);
    assert.match(await why("/gone"), /404/);
    assert.match(await why("/empty"), /글을 찾지 못했습니다/);
    assert.match(await why("/pdf"), /글로 된/);
    assert.match(await why("/big"), /너무 커서/);
    assert.match(await why("/bomb"), /풀지 못했습니다/);
    asked = [];
    assert.match(await why("/ok", { ...net, isPublic: (a) => a !== "127.0.0.1" }), /누구나 볼 수 있는/, "a name that leads home");
    assert.match(await why("/ok", { ...net, resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }], isPublic: isPublicAddress }), /누구나 볼 수 있는/, "one of several is enough");
    assert.match(await why("http://127.0.0.1:4173/api/health", undefined as never), /누구나 볼 수 있는/);
    assert.equal(asked.length, 0, "nothing was connected to");
  });
});
