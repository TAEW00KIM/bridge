import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Provider } from "./types.js";

const execFileAsync = promisify(execFile);

export interface ModelOption {
  id: string;
  label: string;
  desc: string;
}

export interface ProviderInfo {
  id: Provider;
  name: string;
  installed: boolean;
  version: string;
  desc: string;
  models: ModelOption[];
}

const CLAUDE_MODELS: ModelOption[] = [
  { id: "opus", label: "Claude Opus 5.5", desc: "Main 및 기본 구현, 아키텍처 설계와 정밀 디버깅" },
  { id: "sonnet", label: "Claude Sonnet 5.5", desc: "빠른 구현, 코딩 하위 작업, 교차 검증" },
  { id: "haiku", label: "Claude Haiku", desc: "단순 반복 수정과 가벼운 조회" },
];

const CODEX_MODELS: ModelOption[] = [
  { id: "gpt-6.1-sol", label: "Codex GPT-6.1 Sol", desc: "독립 코드 리뷰, 버그 사냥, 테스트 검증" },
  { id: "gpt-5.4", label: "Codex GPT-5.4", desc: "안정적인 범용 구현 및 리뷰" },
  { id: "o3", label: "OpenAI o3", desc: "복잡한 알고리즘과 추론 문제" },
];

const FALLBACK_AGY_MODELS: ModelOption[] = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", desc: "기본 구현, 계획 검토, 경계 조건 분석" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", desc: "균형 잡힌 속도와 품질" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", desc: "빠른 요약, 단순 탐색, 테스트" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", desc: "고난도 디버깅과 깊은 설계(High 실패 시)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)", desc: "빠른 응답과 한국어 윤문 보조" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", desc: "긴 컨텍스트 분석" },
];

function describeAgyModel(id: string): string {
  if (id.includes("neon-xhigh")) return "고난도 디버깅과 깊은 설계";
  if (id.includes("neon-high")) return "기본 구현, 계획 검토, 경계 조건 분석";
  if (id.includes("neon-medium")) return "균형 잡힌 속도와 품질";
  if (id.includes("neon-low")) return "빠른 요약과 가벼운 탐색";
  if (id.includes("hydrogen")) return "빠른 응답과 윤문 보조";
  if (id.includes("carbon")) return "긴 컨텍스트 분석";
  if (id.includes("orchestrator")) return "복합 작업 오케스트레이션";
  if (id.includes("claude")) return "Antigravity 경유 Claude 모델";
  return "Antigravity 지원 모델";
}

async function checkVersion(bin: string, args = ["--version"]): Promise<{ ok: boolean; version: string }> {
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: 5000 });
    return { ok: true, version: stdout.trim().split("\n")[0] || "installed" };
  } catch {
    return { ok: false, version: "" };
  }
}

let cachedProviders: { at: number; data: ProviderInfo[] } | null = null;

export async function getProvidersCatalog(force = false): Promise<ProviderInfo[]> {
  if (!force && cachedProviders && Date.now() - cachedProviders.at < 5 * 60_000) {
    return cachedProviders.data;
  }

  const home = os.homedir();
  const claudeBin = path.join(home, ".local/bin/claude");
  const agyBin = path.join(home, ".local/bin/agy");
  const codexBin = process.env.CODEX_BIN || "codex";

  const [claudeVer, agyVer, codexVer] = await Promise.all([
    fs.existsSync(claudeBin) ? checkVersion(claudeBin) : checkVersion("claude"),
    fs.existsSync(agyBin) ? checkVersion(agyBin) : checkVersion("agy"),
    checkVersion(codexBin),
  ]);

  let agyModels = FALLBACK_AGY_MODELS;
  if (agyVer.ok) {
    try {
      const bin = fs.existsSync(agyBin) ? agyBin : "agy";
      const { stdout } = await execFileAsync(bin, ["models"], { timeout: 8000 });
      const parsed: ModelOption[] = [];
      for (const line of stdout.split("\n")) {
        const m = line.match(/^([a-z0-9._-]+)\t+(.+)$/i);
        if (m) {
          parsed.push({
            id: m[1].trim(),
            label: m[2].trim(),
            desc: describeAgyModel(m[1].trim()),
          });
        }
      }
      if (parsed.length > 0) agyModels = parsed;
    } catch {
      // fallback 유지
    }
  }

  const data: ProviderInfo[] = [
    {
      id: "agy",
      name: "Antigravity (Neon)",
      installed: agyVer.ok,
      version: agyVer.version,
      desc: "기존 ~/.gemini 규칙, MCP, Notion/Figma ask 보호 규칙을 그대로 사용합니다.",
      models: agyModels,
    },
    {
      id: "claude",
      name: "Claude Code",
      installed: claudeVer.ok,
      version: claudeVer.version,
      desc: "기존 CLAUDE.md, 프로젝트 MEMORY.md, 로컬 및 claude.ai MCP를 그대로 사용합니다.",
      models: CLAUDE_MODELS,
    },
    {
      id: "codex",
      name: "Codex CLI",
      installed: codexVer.ok,
      version: codexVer.version,
      desc: "기존 ~/.codex/config.toml 설정으로 독립 리뷰와 구현을 실행합니다.",
      models: CODEX_MODELS,
    },
  ];

  cachedProviders = { at: Date.now(), data };
  return data;
}
