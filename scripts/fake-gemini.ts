// A local stand-in for the one Gemini call Bridge makes. "Hears" the bytes it is given as UTF-8 text.
//
//   npx tsx scripts/fake-gemini.ts 4196    then start Bridge with BRIDGE_GEMINI_API_BASE=http://127.0.0.1:4196/

import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

export const GEMINI_KEY = ["FAKE", "gemini", "KEYforTESTS", "0123456789"].join("-");

export class FakeGemini {
  readonly calls: Array<{ body: Record<string, any>; heard: string }> = [];
  /** What it says it heard, instead of the bytes. */
  hears: string | null = null;
  /** Answer the next calls with these instead; status 0 cuts the connection. */
  readonly failNext: Array<{ code: number; message?: string }> = [];
  delayMs = 0;
  private server = http.createServer((req, res) => void this.handle(req, res));

  async listen(port = 0): Promise<string> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
  }

  async close() {
    this.server.closeAllConnections();
    await new Promise((r) => this.server.close(r));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/v1beta/interactions") return reply(404, { error: { message: "not found" } });
    if (req.headers["x-goog-api-key"] !== GEMINI_KEY) return reply(400, { error: { code: 400, message: "API key not valid. Please pass a valid API key." } });
    const body = JSON.parse(raw);
    const heard = Buffer.from(body.input[0].data, "base64").toString("utf8");
    this.calls.push({ body, heard });
    const fail = this.failNext.shift();
    if (fail) return fail.code === 0 ? void req.socket.destroy() : reply(fail.code, { error: { message: fail.message ?? "failed" } });
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    const text = this.hears ?? heard;
    reply(200, { id: "x", status: "completed", steps: [{ type: "model_output", content: text ? [{ type: "text", text }] : [] }] });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fake = new FakeGemini();
  fake.hears = process.argv[3] ?? "브릿지 코어의 최근 커밋을 요약해 줘.";
  void fake.listen(Number(process.argv[2] ?? 4196)).then((base) => console.log(`fake Gemini on ${base} (key ${GEMINI_KEY})`));
}
