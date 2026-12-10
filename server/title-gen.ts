import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SYSTEM_PROMPT =
  "You output ONLY a concise Korean sidebar session title (6 to 22 characters, single line). " +
  "Summarize the core intent clearly like an app conversation title. " +
  "No quotes, no markdown, no bullets, no trailing period, no preamble, no explanation.";

export function buildFallbackTitle(prompt: string): string {
  const cleaned = prompt
    .replace(/https?:\/\/\S+/g, "")
    .replace(/```[\s\S]*?```/g, "")
    .replace(/[`*_#>\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const base = cleaned || prompt.replace(/\s+/g, " ").trim();
  return base.slice(0, 30);
}

export function sanitizeGeneratedTitle(raw: string): string | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const candidate = lines[lines.length - 1]
    .replace(/^[-*•\d.)\s]+/, "")
    .replace(/^["'`「『\[【]+|["'`」』\]】]+$/g, "")
    .replace(/[.!?。]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!candidate || candidate.length < 2) return null;
  return candidate.slice(0, 32);
}

export function generateSmartSessionTitle(prompt: string, assistantSnippet?: string): Promise<string | null> {
  if (process.env.NODE_TEST_CONTEXT) return Promise.resolve(null);
  const claudeBin = path.join(os.homedir(), ".local/bin/claude");
  const bin = fs.existsSync(claudeBin) ? claudeBin : "claude";
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;

  const trimmedPrompt = prompt.trim().slice(0, 700);
  const trimmedReply = (assistantSnippet || "").trim().slice(0, 350);
  const userInput = trimmedReply
    ? `사용자 요청:\n${trimmedPrompt}\n\n에이전트 응답 요약:\n${trimmedReply}`
    : `사용자 요청:\n${trimmedPrompt}`;

  return new Promise((resolve) => {
    execFile(
      bin,
      [
        "-p",
        "--model",
        "haiku",
        "--no-session-persistence",
        "--tools",
        "",
        "--setting-sources",
        "",
        "--system-prompt",
        SYSTEM_PROMPT,
        "--output-format",
        "text",
        userInput,
      ],
      { env, timeout: 15_000, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        resolve(sanitizeGeneratedTitle(stdout));
      }
    );
  });
}
