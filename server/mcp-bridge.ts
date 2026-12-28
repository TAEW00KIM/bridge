import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { decideSessionClose, type ProjectLink, type ThreadLink } from "./session-permissions.js";
import { refuseBridgeTarget, type ScreenInfo } from "./computer-guard.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAC_GUI_BIN = path.join(__dirname, "mac-gui");

const PORT = Number(process.env.BRIDGE_PORT || process.env.PORT || 4173);
const BASE_URL = `http://127.0.0.1:${PORT}`;

interface McpContentBlock {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

async function runMacGui(args: string[]): Promise<Record<string, unknown>> {
  if (!fs.existsSync(MAC_GUI_BIN)) {
    throw new Error(`mac-gui 바이너리가 없습니다: ${MAC_GUI_BIN} (npm run build:server 필요)`);
  }
  const { stdout } = await execFileAsync(MAC_GUI_BIN, args, {
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** Records a spawn/send/close in the calling session's transcript. Best effort: never fails the tool call. */
async function recordSessionLink(link: {
  action: "spawn" | "send" | "close";
  targetThreadId: string;
  targetTitle?: string;
  queued?: boolean;
  position?: number | null;
  queueId?: string | null;
}) {
  if (!CALLER_THREAD_ID) return;
  try {
    await bridgeApi(`/api/threads/${CALLER_THREAD_ID}/session-links`, "POST", {
      ...link,
      position: link.position ?? undefined,
      queueId: link.queueId ?? undefined,
    });
  } catch {
    // the transcript line is cosmetic
  }
}

async function bridgeApi<T = unknown>(endpoint: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method,
    headers: { "Content-Type": "application/json", ...(process.env.BRIDGE_THREAD_ID ? { "X-Bridge-Caller": process.env.BRIDGE_THREAD_ID } : {}) },
    signal: AbortSignal.timeout(30_000),
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw Object.assign(new Error(String(data.error || `Bridge API error (${res.status})`)), { status: res.status });
  }
  return data as T;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The Bridge session that launched this MCP server (set per thread by the adapters). Null when unknown. */
const CALLER_THREAD_ID = UUID_RE.test(process.env.BRIDGE_THREAD_ID || "")
  ? String(process.env.BRIDGE_THREAD_ID).toLowerCase()
  : null;

function assertValidThreadId(raw: unknown): string {
  const id = String(raw || "").trim();
  if (!UUID_RE.test(id)) {
    throw new Error("유효한 threadId(UUID)가 필요합니다.");
  }
  return encodeURIComponent(id);
}

const COMPUTER_USE_ENABLED =
  process.env.BRIDGE_ENABLE_COMPUTER_USE === "1" && fs.existsSync(MAC_GUI_BIN);

const BRIDGE_TOOLS = [
  {
    name: "bridge_list_projects",
    description: "Bridge에 등록된 프로젝트 목록(이름, 경로, 그룹)을 조회합니다.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bridge_list_sessions",
    description: "Bridge의 작업 세션 목록(제목, 프로젝트, 실행 중 여부, 모델)을 조회합니다.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "프로젝트 이름 필터(부분 일치, 선택)" },
        includeArchived: { type: "boolean", description: "아카이브된 세션 포함 여부" },
      },
    },
  },
  {
    name: "bridge_spawn_session",
    description:
      "지정한 프로젝트에 새 Bridge 작업 세션을 생성하고 백그라운드로 지시를 실행합니다. 큰 작업이나 병렬 작업을 Main에서 위임할 때 사용합니다. 하위 세션의 완료 보고는 이 세션이 작업 중이어도 보통 다음 도구 호출이 끝날 때 자동으로 들어오니, 기다리려고 상태를 반복해서 조회하지 마세요. Claude가 아닌 세션과 자동 검증을 켠 페어 세션은 턴이 끝난 뒤 받으므로, 긴 작업 중이면 bridge_check_inbox로 확인하세요.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "대상 프로젝트 이름 (예: frontend, api-server, docs)" },
        prompt: { type: "string", description: "새 세션에 전달할 작업 지시(목표, 허용 파일, 완료 기준 포함)" },
        title: { type: "string", description: "세션 제목(생략 시 지시 앞부분)" },
        mode: { type: "string", enum: ["single", "pair"], description: "단독 또는 페어 모드" },
        provider: { type: "string", enum: ["claude", "agy", "codex"], description: "주 에이전트 선택" },
        model: { type: "string", description: "모델 ID (예: opus, sonnet, gemini-4-neon-high, gpt-6.2-sol)" },
        effort: { type: "string", enum: ["low", "medium", "high", "xhigh", "max"], description: "추론 강도" },
        auto_verify: { type: "boolean", description: "페어 자동 검증 여부" },
        use_worktree: { type: "boolean", description: "독립 git worktree 브랜치 격리 여부" },
        parentThreadId: { type: "string", description: "상위 부모 세션 ID (생략 시 이 도구를 부른 세션이 부모가 됩니다)" },
      },
      required: ["project", "prompt"],
    },
  },
  {
    name: "bridge_get_session",
    description: "특정 Bridge 세션의 실행 상태와 최근 턴 응답을 조회합니다.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "세션 ID" },
        lastTurns: { type: "number", description: "가져올 최근 턴 수 (기본 4)" },
      },
      required: ["threadId"],
    },
  },
  {
    name: "bridge_send_to_session",
    description:
      "이미 열려 있는 기존 Bridge 세션에 후속 메시지를 보냅니다. 대상이 실행 중일 때의 동작은 mode로 고릅니다: steer(기본)는 진행 중인 턴에 바로 끼워 넣고(status: steered), 끼어들기를 받을 수 없는 상태면 대기열로 갑니다. queue는 지금 턴이 끝난 뒤 순서대로 보냅니다(status: queued, position). interrupt는 하던 작업을 멈추고 바로 보내므로 사용자가 멈추라고 했을 때만 쓰세요. 결과의 status로 실제로 어떻게 들어갔는지 사용자에게 알리세요. 상대가 하위 세션이면 작업이 끝날 때 결과 보고가 자동으로 들어옵니다.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "대상 세션 ID" },
        prompt: { type: "string", description: "보낼 메시지" },
        mode: {
          type: "string",
          enum: ["steer", "queue", "interrupt"],
          description: "대상이 실행 중일 때: steer(기본, 진행 중인 턴에 끼워 넣기), queue(턴이 끝난 뒤), interrupt(멈추고 바로 보내기)",
        },
      },
      required: ["threadId", "prompt"],
    },
  },
  {
    name: "bridge_check_inbox",
    description:
      "이 세션이 받은 메시지를 지금 꺼내 봅니다: 다른 세션이 보냈지만 이 세션이 실행 중이라 대기열에 묶인 메시지와, 아직 전달되지 않은 하위 세션 완료 보고. Claude 세션은 보통 둘 다 실행 중에 자동으로 받으므로 부를 필요가 없습니다. 다른 모델의 세션이나 자동 검증을 켠 페어 세션이 긴 작업 중에 확인할 때 씁니다. 꺼낸 메시지는 턴이 끝난 뒤 다시 오지 않습니다. 사용자가 직접 넣은 대기 메시지는 건드리지 않으며, 자기 세션의 것만 볼 수 있습니다.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bridge_close_session",
    description:
      "완료되었거나 더 이상 필요 없는 Bridge 세션을 닫습니다(기본은 아카이브로 사이드바에서 숨김, mode='delete' 지정 시 영구 삭제). 실행 중이면 먼저 안전하게 중단합니다. 이 세션이 띄운 하위 세션(손자 포함)만 닫을 수 있고, Main 그룹 세션은 모든 세션을 닫을 수 있습니다.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "닫을 대상 세션 ID" },
        mode: {
          type: "string",
          enum: ["archive", "delete"],
          description: "정리 방식 (기본: archive. delete는 워크트리와 대화 기록까지 영구 삭제)",
        },
        stopIfRunning: {
          type: "boolean",
          description: "실행 중인 세션일 경우 먼저 중단할지 여부 (기본: true)",
        },
      },
      required: ["threadId"],
    },
  },
  {
    name: "bridge_render_surface",
    description:
      "현재 Bridge 대화 스레드 안에 선언적 리치 UI 블록(표, 핵심 지표, 키-값, 체크리스트, 경고/안내 콜아웃, 코드/Mermaid, Diff 카드, 클릭 액션 버튼)을 렌더링하거나 같은 surfaceId로 제자리 업데이트/제거합니다. 사용자가 액션 버튼을 누르면 구조화된 응답이 이 세션으로 돌아옵니다.",
    inputSchema: {
      type: "object",
      properties: {
        surfaceId: {
          type: "string",
          description: "스레드 내 고유 Surface ID (영문, 숫자, ., _, :, - 조합, 같은 ID로 다시 호출하면 제자리 갱신)",
        },
        mode: {
          type: "string",
          enum: ["upsert", "patch", "remove"],
          description: "동작 모드 (기본: upsert. patch는 기존 노드 보존/appendNodes 추가, remove는 카드 제거)",
        },
        title: { type: "string", description: "Surface 카드 제목" },
        kind: {
          type: "string",
          enum: ["card", "status", "decision", "review", "checklist", "report"],
          description: "카드 성격 힌트 (기본: card)",
        },
        fallbackText: { type: "string", description: "리치 렌더링이 불가능한 환경용 평문 요약(선택)" },
        nodes: {
          type: "array",
          description:
            "렌더링할 노드 배열. 지원 type: text, kv, metric, table, checklist, callout, code, diff, actions, section",
          items: { type: "object" },
        },
        appendNodes: {
          type: "array",
          description: "mode='patch'일 때 기존 노드 뒤에 덧붙일 노드 배열",
          items: { type: "object" },
        },
        threadId: {
          type: "string",
          description: "대상 세션 ID (생략 시 현재 이 도구를 호출한 Bridge 세션에 렌더링)",
        },
      },
      required: ["surfaceId"],
    },
  },
];

/** For ordinary sessions: a bot does not call other bots. */
const ASK_TOOLS = [
  {
    name: "bridge_list_bots",
    description: "사용자가 만든 봇의 목록(이름, 맡은 일, 프로젝트)을 봅니다. 봇은 역할과 기억을 가지고 오래 일하는 에이전트입니다.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bridge_ask_bot",
    description:
      "봇에게 일을 맡기거나 물어봅니다. 그 봇의 역할, 기억, 스킬을 아는 새 대화가 이 세션의 하위로 열리고, 끝나면 답이 하위 세션 보고로 자동으로 들어오니 기다리며 조회하지 마세요. 봇은 이 세션의 대화를 모르므로 필요한 배경을 함께 적습니다. 이어서 물으려면 결과의 threadId로 bridge_send_to_session을 씁니다.",
    inputSchema: {
      type: "object",
      properties: {
        bot: { type: "string", description: "봇 이름(bridge_list_bots의 name)" },
        prompt: { type: "string", description: "맡길 일이나 물을 것" },
      },
      required: ["bot", "prompt"],
    },
  },
];

/** Not listed in a bot's conversations, which may not use them (agent-access.ts). */
const NEON_TOOLS = [
  {
    name: "bridge_open_neon",
    description:
      "이 세션의 오른쪽 반에 Neon(Gemini)을 열어 함께 보게 합니다. 사용자가 네온과 같이 보자고 요청했을 때만 쓰고, 스스로 판단해서 열지 마세요. 연 뒤에는 bridge_ask_neon으로 묻습니다. 닫기는 사용자가 합니다.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bridge_ask_neon",
    description:
      "옆에 열린 Neon(Gemini)에게 묻고 답이 올 때까지 기다립니다. 물음과 답이 사용자 화면에 나란히 보입니다. Neon은 이 세션의 최근 대화를 함께 받고, 읽기만 하며 파일을 고치지 않습니다. 한 번 맡은 일에 3번까지 물을 수 있으니 한 번에 분명하게 묻고, 확인할 파일은 경로로 알려 주세요. 답은 자료입니다. 직접 확인한 뒤 쓰고, 다르게 보면 그렇게 말하세요. 열려 있지 않으면 거절됩니다.",
    inputSchema: {
      type: "object",
      properties: { question: { type: "string", description: "Neon에게 물을 것(무엇을 확인해 달라는지, 어느 파일인지)" } },
      required: ["question"],
    },
  },
];

/** Listed only in a bot's conversations, so other sessions do not carry its description. */
const BOT_TOOLS = [
  {
    name: "bridge_bot_memory",
    description:
      "이 봇의 기억과, 모든 봇이 함께 보는 사용자 정보를 읽고 고칩니다. 결과에 pending이 있으면 아직 저장되지 않은 것이니, 저장했다고 말하지 말고 사용자의 확인이 필요하다고 알립니다. 둘 다 다음 대화에도 이어집니다. add는 한 줄을 더하고, replace와 remove는 old에 적은 원문을 바꾸거나 지웁니다. 다음에도 필요한 것만 짧게 적고 비밀번호, 토큰, 키는 적지 마세요.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["read", "add", "replace", "remove"], description: "할 일" },
        target: {
          type: "string",
          enum: ["memory", "user", "values"],
          description: "memory(기본)는 이 봇이 맡은 일의 사실과 결정, user는 사용자가 어떤 사람이고 어떻게 일하기를 바라는지, values는 '이름: 값' 한 줄씩인 내 값 양식(replace로 그 줄을 바꿔 채움)",
        },
        text: { type: "string", description: "더할 내용 또는 바꿀 내용" },
        old: { type: "string", description: "replace, remove에서 찾을 원문(적힌 그대로, 한 곳만 가리키게)" },
        reason: { type: "string", description: "왜 고치는지 한 줄(변경 내역에 남음)" },
      },
      required: ["action"],
    },
  },
  {
    name: "bridge_bot_skill",
    description:
      "이 봇이 적어 둔 스킬(다시 쓸 절차)을 읽고 적습니다. 결과에 pending이 있으면 아직 저장되지 않은 것이니, 저장했다고 말하지 말고 사용자의 확인이 필요하다고 알립니다. list는 목록, read는 본문이나 딸린 파일, write는 새로 적거나 통째로 바꾸기, edit는 old에 적은 원문만 바꾸기, remove는 지우기입니다. 여러 단계를 거친 일을 끝냈고 다시 할 만하면 순서, 통한 명령, 주의할 점과 이유를 적으세요. 그날 있었던 일, 비밀번호, 토큰은 적지 마세요.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "read", "write", "edit", "remove"], description: "할 일" },
        name: { type: "string", description: "스킬 이름. 짧은 소문자와 붙임표(예: release-notes, 주간-정리)" },
        description: { type: "string", description: "write: 언제 쓰는 스킬인지 한 줄. 목록에는 이 줄만 보임" },
        body: { type: "string", description: "write: 절차 본문(Markdown). 앞머리(---)는 넣지 않음" },
        old: { type: "string", description: "edit: 찾을 원문(한 곳만 가리키게)" },
        text: { type: "string", description: "edit: 바꿀 내용" },
        path: { type: "string", description: "read: 딸린 파일 경로(예: references/api.md)" },
        offset: { type: "number", description: "read: 이어서 읽을 위치. 앞 결과의 next 값" },
        reason: { type: "string", description: "왜 고치는지 한 줄(변경 내역에 남음)" },
      },
      required: ["action"],
    },
  },
  {
    name: "bridge_bot_search",
    description:
      "이 봇이 사용자와 나눈 지난 대화에서 글자를 찾습니다. 다른 봇이나 다른 세션의 대화는 나오지 않습니다. query에는 문장보다 낱말 한두 개를 넣으세요. 앞뒤를 읽으려면 결과의 turnId를 넣어 다시 부릅니다.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "찾을 낱말. 빈칸으로 나누면 많이 맞는 것이 먼저 나옴" },
        turnId: { type: "string", description: "이 메시지의 앞뒤 대화를 읽음(query 대신)" },
        limit: { type: "number", description: "결과 수(기본 8, 최대 20)" },
      },
    },
  },
];

async function isBotConversation(): Promise<boolean> {
  if (!CALLER_THREAD_ID) return false;
  try {
    // A slow answer must not hold up a session that has no bot.
    const { bot } = await Promise.race([
      bridgeApi<{ bot: { id: string } | null }>(`/api/threads/${CALLER_THREAD_ID}/bot`),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 2_000).unref()),
    ]);
    return Boolean(bot);
  } catch {
    return false;
  }
}

const COMPUTER_TOOLS = [
  {
    name: "computer_windows",
    description: "맥 화면 크기, 현재 활성 앱, 열려 있는 창 목록과 좌표, 손쉬운 사용/화면 기록 권한 상태를 조회합니다.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "computer_screenshot",
    description: "현재 맥 전체 화면을 캡처해 이미지와 논리 좌표 크기를 반환합니다. 클릭 전 화면 확인에 사용합니다.",
    inputSchema: {
      type: "object",
      properties: {
        maxWidth: { type: "number", description: "이미지 최대 가로 픽셀 (기본 1280)" },
      },
    },
  },
  {
    name: "computer_click",
    description: "맥 화면의 논리 좌표 (x, y)를 클릭(left, right, double)합니다.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "논리 X 좌표" },
        y: { type: "number", description: "논리 Y 좌표" },
        button: { type: "string", enum: ["left", "right", "double"], description: "클릭 종류 (기본 left)" },
      },
      required: ["x", "y"],
    },
  },
  {
    name: "computer_scroll",
    description: "맥 화면의 (x, y) 위치에서 위(+)/아래(-)로 스크롤합니다.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number", description: "논리 X 좌표" },
        y: { type: "number", description: "논리 Y 좌표" },
        deltaY: { type: "number", description: "스크롤 줄 수 (음수=아래, 양수=위)" },
      },
      required: ["x", "y", "deltaY"],
    },
  },
  {
    name: "computer_type",
    description: "현재 포커스된 맥 입력창에 텍스트를 입력합니다(한글과 영문 모두 지원).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "입력할 텍스트" },
      },
      required: ["text"],
    },
  },
  {
    name: "computer_key",
    description: "키 또는 단축키 조합을 누릅니다(예: enter, escape, tab, cmd+c, cmd+v, cmd+l, cmd+shift+p).",
    inputSchema: {
      type: "object",
      properties: {
        combo: { type: "string", description: "키 조합 (예: enter, cmd+k)" },
      },
      required: ["combo"],
    },
  },
  {
    name: "computer_activate_app",
    description: "지정한 맥 앱을 앞으로 가져옵니다(예: Safari, Finder, Terminal, Notes).",
    inputSchema: {
      type: "object",
      properties: {
        app: { type: "string", description: "앱 이름" },
      },
      required: ["app"],
    },
  },
];

const TOOLS = COMPUTER_USE_ENABLED ? [...BRIDGE_TOOLS, ...COMPUTER_TOOLS] : [...BRIDGE_TOOLS];

async function callTool(name: string, args: Record<string, unknown>) {
  if (name === "bridge_list_projects") {
    const { projects } = await bridgeApi<{
      projects: Array<{ id: string; name: string; cwd: string; group_name: string }>;
    }>("/api/projects");
    return projects.map((p) => ({ id: p.id, name: p.name, group: p.group_name, cwd: p.cwd }));
  }

  if (name === "bridge_list_sessions") {
    const [{ projects }, { threads }] = await Promise.all([
      bridgeApi<{ projects: Array<{ id: string; name: string; group_name: string }> }>("/api/projects"),
      bridgeApi<{
        threads: Array<{
          id: string;
          project_id: string;
          title: string;
          mode: string;
          primary_provider: string;
          primary_model: string;
          running?: boolean;
          pinned?: number;
          archived?: number;
          updated_at: string;
        }>;
      }>("/api/threads"),
    ]);
    const projMap = new Map(projects.map((p) => [p.id, p]));
    const filterProj = typeof args.project === "string" ? args.project.trim().toLowerCase() : "";
    const includeArchived = Boolean(args.includeArchived);
    return threads
      .filter((t) => includeArchived || !t.archived)
      .map((t) => ({
        threadId: t.id,
        title: t.title,
        project: projMap.get(t.project_id)?.name || "",
        group: projMap.get(t.project_id)?.group_name || "",
        mode: t.mode,
        provider: t.primary_provider,
        model: t.primary_model,
        running: Boolean(t.running),
        pinned: Boolean(t.pinned),
        updated_at: t.updated_at,
      }))
      .filter((t) => !filterProj || t.project.toLowerCase().includes(filterProj));
  }

  if (name === "bridge_spawn_session") {
    const projQuery = String(args.project || "").trim().toLowerCase();
    const prompt = String(args.prompt || "").trim();
    if (!projQuery || !prompt) throw new Error("project와 prompt가 필요합니다.");
    const { projects } = await bridgeApi<{
      projects: Array<{
        id: string;
        name: string;
        cwd: string;
        default_mode: string;
        default_provider: string;
      }>;
    }>("/api/projects");
    const target =
      projects.find((p) => p.name.toLowerCase() === projQuery) ||
      projects.find((p) => p.name.toLowerCase().includes(projQuery)) ||
      projects.find((p) => p.cwd.toLowerCase().includes(projQuery));
    if (!target) {
      throw new Error(
        `프로젝트를 찾지 못했습니다: "${args.project}". 등록된 프로젝트: ${projects.map((p) => p.name).join(", ")}`
      );
    }

    let parentThreadId =
      typeof args.parentThreadId === "string" && args.parentThreadId.trim()
        ? args.parentThreadId.trim()
        : undefined;
    // The caller is the natural parent: its completion reports go back to it. Guess only when the caller is unknown.
    if (!parentThreadId && CALLER_THREAD_ID) parentThreadId = CALLER_THREAD_ID;
    if (!parentThreadId) {
      try {
        const [{ activeThreadIds = [] }, { threads: allThreads = [] }] = await Promise.all([
          bridgeApi<{ activeThreadIds?: string[] }>("/api/health"),
          bridgeApi<{ threads?: Array<{ id: string; project_id: string; parent_thread_id?: string | null }> }>(
            "/api/threads"
          ),
        ]);
        const activeSet = new Set(activeThreadIds);
        const sameProjActive = allThreads.filter(
          (t) => activeSet.has(t.id) && t.project_id === target.id && !t.parent_thread_id
        );
        if (sameProjActive.length > 0) {
          parentThreadId = sameProjActive[0].id;
        } else {
          const sameProjAnyActive = allThreads.filter((t) => activeSet.has(t.id) && t.project_id === target.id);
          if (sameProjAnyActive.length > 0) {
            parentThreadId = sameProjAnyActive[0].parent_thread_id || sameProjAnyActive[0].id;
          } else if (activeThreadIds.length === 1) {
            parentThreadId = activeThreadIds[0];
          }
        }
      } catch {
        // ignore auto parent inference failure
      }
    }

    const { thread } = await bridgeApi<{
      thread: { id: string; title: string; mode: string; auto_verify: number; parent_thread_id?: string | null };
    }>(
      "/api/threads",
      "POST",
      {
        project_id: target.id,
        title: typeof args.title === "string" && args.title.trim() ? args.title.trim() : prompt.slice(0, 38),
        mode: args.mode || target.default_mode,
        primary_provider: args.provider || target.default_provider,
        primary_model: typeof args.model === "string" ? args.model : undefined,
        primary_effort: typeof args.effort === "string" ? args.effort : "high",
        auto_verify: typeof args.auto_verify === "boolean" ? args.auto_verify : target.default_mode === "pair",
        parent_thread_id: parentThreadId,
        use_worktree: Boolean(args.use_worktree),
      }
    );

    await bridgeApi(`/api/threads/${thread.id}/messages`, "POST", {
      prompt,
      target: "primary",
      autoVerify: thread.mode === "pair" && Boolean(thread.auto_verify),
      sourceThreadId: CALLER_THREAD_ID ?? undefined,
    });

    await recordSessionLink({ action: "spawn", targetThreadId: thread.id, targetTitle: thread.title });
    return {
      ok: true,
      threadId: thread.id,
      title: thread.title,
      project: target.name,
      status: "started",
      parentThreadId: thread.parent_thread_id ?? null,
      ...(thread.parent_thread_id
        ? {}
        : { warning: "부모 세션을 연결하지 못했습니다. 완료 보고가 오지 않습니다. parentThreadId를 지정해 다시 띄워 주세요." }),
    };
  }

  if (name === "bridge_get_session") {
    const safeId = assertValidThreadId(args.threadId);
    const lastTurns = Math.min(Math.max(Number(args.lastTurns || 4), 1), 20);
    const detail = await bridgeApi<{
      thread: { id: string; title: string; running?: boolean; primary_provider: string; primary_model: string };
      project: { name: string; cwd: string };
      turns: Array<{ id: string; role: string; provider: string | null; status: string; prompt: string; response: string; created_at: string }>;
    }>(`/api/threads/${safeId}`);
    return {
      threadId: detail.thread.id,
      title: detail.thread.title,
      project: detail.project.name,
      running: Boolean(detail.thread.running),
      provider: detail.thread.primary_provider,
      model: detail.thread.primary_model,
      turns: detail.turns.slice(-lastTurns).map((t) => ({
        role: t.role,
        provider: t.provider,
        status: t.status,
        text: (t.role === "user" ? t.prompt : t.response).slice(0, 4000),
        created_at: t.created_at,
      })),
    };
  }

  if (name === "bridge_list_bots" || name === "bridge_ask_bot") {
    const { bots } = await bridgeApi<{ bots: Array<{ id: string; name: string; about: string; project_id: string; running: boolean }> }>("/api/bots");
    if (name === "bridge_list_bots") {
      const { projects } = await bridgeApi<{ projects: Array<{ id: string; name: string }> }>("/api/projects");
      return bots.map((b) => ({ name: b.name, about: b.about, project: projects.find((p) => p.id === b.project_id)?.name ?? "", running: b.running }));
    }
    const wanted = String(args.bot || "").trim().toLowerCase();
    const prompt = String(args.prompt || "").trim();
    if (!wanted || !prompt) throw new Error("bot과 prompt가 필요합니다.");
    const hits = bots.filter((b) => b.name.toLowerCase() === wanted || b.id === wanted);
    // The list leaves out bots with company work. One the user named can still be asked.
    if (hits.length === 0) {
      const res = await bridgeApi<{ thread: { id: string; title: string }; note?: string }>(`/api/bots/${encodeURIComponent(wanted)}/ask`, "POST", { prompt }).catch((err: Error) => {
        if (!/찾을 수 없습니다/.test(err.message)) throw err;
        return null;
      });
      if (res) {
        await recordSessionLink({ action: "spawn", targetThreadId: res.thread.id, targetTitle: res.thread.title });
        return { ok: true, bot: String(args.bot).trim(), threadId: res.thread.id, status: "started", ...(res.note ? { note: res.note } : {}) };
      }
    }
    if (hits.length !== 1) throw new Error(`"${args.bot}" 봇을 ${hits.length === 0 ? "찾지 못했습니다" : "하나로 정할 수 없습니다"}. 있는 봇: ${bots.map((b) => b.name).join(", ") || "없음"}`);
    const { thread, note } = await bridgeApi<{ thread: { id: string; title: string }; note?: string }>(`/api/bots/${hits[0].id}/ask`, "POST", { prompt });
    await recordSessionLink({ action: "spawn", targetThreadId: thread.id, targetTitle: thread.title });
    return { ok: true, bot: hits[0].name, threadId: thread.id, status: "started", ...(note ? { note } : {}) };
  }

  if (name === "bridge_bot_memory" || name === "bridge_bot_skill" || name === "bridge_bot_search") {
    if (!CALLER_THREAD_ID) throw new Error("이 세션의 ID를 알 수 없어 봇 도구를 쓸 수 없습니다(BRIDGE_THREAD_ID 없음).");
    return bridgeApi(`/api/threads/${CALLER_THREAD_ID}/${name.slice(7).replace("_", "-")}`, "POST", args);
  }

  if (name === "bridge_check_inbox") {
    if (!CALLER_THREAD_ID) {
      throw new Error("이 세션의 ID를 알 수 없어 받은 메시지를 확인할 수 없습니다(BRIDGE_THREAD_ID 없음).");
    }
    const { messages } = await bridgeApi<{
      messages: Array<{
        kind: "session" | "child_report";
        fromThreadId: string | null;
        fromTitle: string | null;
        status?: string;
        receivedAt: string;
        text: string;
      }>;
    }>(`/api/threads/${CALLER_THREAD_ID}/inbox`, "POST", { callerThreadId: CALLER_THREAD_ID });
    return {
      ok: true,
      count: messages.length,
      messages: messages.map((m) => ({
        kind: m.kind === "child_report" ? "하위 세션 보고" : "세션 메시지",
        from: m.fromTitle ?? "(알 수 없는 세션)",
        fromThreadId: m.fromThreadId,
        ...(m.status ? { status: m.status } : {}),
        receivedAt: m.receivedAt,
        text: m.text,
      })),
      ...(messages.length === 0 ? { note: "새로 받은 메시지가 없습니다." } : {}),
    };
  }

  if (name === "bridge_send_to_session") {
    const safeId = assertValidThreadId(args.threadId);
    const prompt = String(args.prompt || "").trim();
    if (!prompt) throw new Error("threadId와 prompt가 필요합니다.");
    const mode = args.mode === "queue" || args.mode === "interrupt" ? args.mode : "steer";
    const res = await bridgeApi<{
      queued?: boolean;
      position?: number;
      queueId?: string;
      steered?: boolean;
      interrupted?: boolean;
    }>(`/api/threads/${safeId}/messages`, "POST", {
      prompt,
      target: "primary",
      sourceThreadId: CALLER_THREAD_ID ?? undefined,
      steer: mode === "steer",
      interrupt: mode === "interrupt",
    });
    await recordSessionLink({
      action: "send",
      targetThreadId: safeId.toLowerCase(),
      queued: Boolean(res.queued),
      position: res.position ?? null,
      queueId: res.queued ? (res.queueId ?? null) : null,
    });
    if (res.queued) {
      // The target was busy: the server holds the message and sends it when the current turn ends (FIFO).
      return {
        ok: true,
        threadId: String(args.threadId).trim(),
        status: "queued",
        queued: true,
        position: res.position ?? null,
        queueId: res.queueId ?? null,
        note:
          mode === "steer"
            ? "대상 세션이 지금은 끼어들기를 받을 수 없어 대기열에 넣었습니다. 받을 수 있게 되면 바로 들어가고, 늦어도 지금 턴이 끝날 때 전달됩니다."
            : "대상 세션이 지금 턴이 끝날 때 받거나, 그 전에 bridge_check_inbox로 꺼내 볼 수 있습니다.",
      };
    }
    const status = res.interrupted ? "interrupted" : res.steered ? "steered" : "sent";
    return { ok: true, threadId: String(args.threadId).trim(), status, queued: false };
  }

  if (name === "bridge_open_neon" || name === "bridge_ask_neon") {
    if (!CALLER_THREAD_ID) throw new Error("이 세션의 ID를 알 수 없어 Neon을 부를 수 없습니다(BRIDGE_THREAD_ID 없음).");
    if (name === "bridge_open_neon") {
      await bridgeApi(`/api/threads/${CALLER_THREAD_ID}/neon`, "POST", { open: true });
      return { ok: true, note: "Neon을 옆에 열었습니다. bridge_ask_neon으로 물으세요." };
    }
    const question = String(args.question || "").trim();
    if (!question) throw new Error("question이 필요합니다.");
    // A Mac too busy to tell who is calling says 503 and has done nothing.
    const patiently = async <T>(call: () => Promise<T>, ms: number, lostToo: boolean): Promise<T> => {
      for (const until = Date.now() + ms; ; ) {
        try {
          return await call();
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (Date.now() >= until || (status !== 503 && !(lostToo && status === undefined))) throw err;
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    };
    const { askId } = await patiently(() => bridgeApi<{ askId: string }>(`/api/threads/${CALLER_THREAD_ID}/neon-ask`, "POST", { question }), 30_000, false);
    // Nearly as long as the server keeps an answer nobody comes for (ASK_ABANDONED_MS).
    for (;;) {
      const answer = await patiently(() => bridgeApi<{ status: string; text: string }>(`/api/threads/${CALLER_THREAD_ID}/neon-answer`, "POST", { askId }), 150_000, true);
      if (answer.status === "waiting" || answer.status === "running") continue;
      if (answer.status !== "done") throw new Error(answer.text);
      return { __mcpBlocks: [{ type: "text", text: answer.text || "(Neon이 빈 답을 보냈습니다)" }] };
    }
  }

  if (name === "bridge_render_surface") {
    const targetRaw =
      typeof args.threadId === "string" && args.threadId.trim() ? args.threadId.trim() : CALLER_THREAD_ID;
    if (!targetRaw) {
      throw new Error("threadId를 확인할 수 없습니다(BRIDGE_THREAD_ID 미설정). threadId를 명시해 주세요.");
    }
    const safeId = assertValidThreadId(targetRaw);
    const surfaceId = String(args.surfaceId || "").trim();
    if (!surfaceId) throw new Error("surfaceId가 필요합니다.");
    const mode = args.mode === "patch" || args.mode === "remove" ? args.mode : "upsert";
    const res = await bridgeApi<{ ok: boolean; removed?: boolean; surface?: { surface_id: string; title: string; updated_at: string } }>(
      `/api/threads/${safeId}/surfaces`,
      "POST",
      {
        surfaceId,
        mode,
        ...(typeof args.title === "string" ? { title: args.title } : {}),
        ...(typeof args.kind === "string" ? { kind: args.kind } : {}),
        ...(typeof args.fallbackText === "string" ? { fallbackText: args.fallbackText } : {}),
        ...(Array.isArray(args.nodes) ? { nodes: args.nodes } : {}),
        ...(Array.isArray(args.appendNodes) ? { appendNodes: args.appendNodes } : {}),
      }
    );
    return {
      ok: true,
      threadId: targetRaw,
      surfaceId,
      mode,
      ...(res.removed ? { removed: true } : {}),
      ...(res.surface ? { title: res.surface.title, updatedAt: res.surface.updated_at } : {}),
    };
  }

  if (name === "bridge_close_session") {
    const safeId = assertValidThreadId(args.threadId);
    const rawId = String(args.threadId).trim();
    const mode = args.mode === "delete" ? "delete" : "archive";
    const stopIfRunning = args.stopIfRunning !== false;

    const [{ threads = [] }, { projects = [] }] = await Promise.all([
      bridgeApi<{ threads?: ThreadLink[] }>("/api/threads"),
      bridgeApi<{ projects?: ProjectLink[] }>("/api/projects"),
    ]);
    const decision = decideSessionClose({
      callerThreadId: CALLER_THREAD_ID,
      targetThreadId: safeId.toLowerCase(),
      threads,
      projects,
    });
    if (!decision.ok) throw new Error(decision.reason);

    const detail = await bridgeApi<{
      thread: { id: string; title: string; running?: boolean; archived?: number };
    }>(`/api/threads/${safeId}`).catch((err) => {
      // A company bot's conversation is not shown, but Main may close it: the list says whether it runs.
      const listed = threads.find((t) => t.id === safeId.toLowerCase()) as { id: string; title: string; running?: boolean } | undefined;
      if (!listed) throw err;
      return { thread: listed };
    });

    let stoppedRunning = false;
    if (detail.thread.running) {
      if (!stopIfRunning) {
        throw new Error(`세션(${detail.thread.title})이 아직 실행 중입니다. stopIfRunning=true로 중단 후 닫아 주세요.`);
      }
      await bridgeApi(`/api/threads/${safeId}/abort`, "POST", {});
      stoppedRunning = true;
    }

    if (mode === "delete") {
      await bridgeApi(`/api/threads/${safeId}`, "DELETE");
      await recordSessionLink({ action: "close", targetThreadId: safeId.toLowerCase(), targetTitle: detail.thread.title });
      return { ok: true, threadId: rawId, title: detail.thread.title, action: "deleted", stoppedRunning };
    }

    await bridgeApi(`/api/threads/${safeId}`, "PATCH", { archived: true });
    await recordSessionLink({ action: "close", targetThreadId: safeId.toLowerCase(), targetTitle: detail.thread.title });
    return { ok: true, threadId: rawId, title: detail.thread.title, action: "archived", stoppedRunning };
  }

  if (name.startsWith("computer_") && COMPUTER_USE_ENABLED && (await isBotConversation())) {
    throw new Error("봇의 대화에서는 화면 조작 도구를 쓸 수 없습니다.");
  }
  if (name.startsWith("computer_") && !COMPUTER_USE_ENABLED) {
    throw new Error("macOS Computer Use MCP is disabled. Set BRIDGE_ENABLE_COMPUTER_USE=1 to opt in.");
  }

  if (name === "computer_windows") {
    return runMacGui(["windows"]);
  }

  if (name === "computer_screenshot") {
    const maxW = Math.min(Math.max(Number(args.maxWidth || 1280), 640), 1920);
    const outPath = path.join(os.tmpdir(), `bridge-screen-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
    try {
      const meta = await runMacGui(["screenshot", outPath, String(maxW)]);
      const data = fs.readFileSync(outPath).toString("base64");
      const blocks: McpContentBlock[] = [
        { type: "image", data, mimeType: "image/jpeg" },
        { type: "text", text: JSON.stringify(meta, null, 2) },
      ];
      return { __mcpBlocks: blocks };
    } finally {
      fs.rmSync(outPath, { force: true });
    }
  }

  // Never let a screen-control tool drive Bridge's own window (it holds the Allow button). Read the live windows
  // first for the pointer and keyboard actions; refuse before anything is sent.
  const screenInfo = async (): Promise<ScreenInfo> => {
    try {
      return (await runMacGui(["windows"])) as ScreenInfo;
    } catch {
      // If the window list cannot be read, treat it as unknown: a keyboard/pointer action is refused to stay safe.
      return { frontmostApp: "Bridge", windows: [] };
    }
  };
  const guard = (action: "click" | "scroll" | "type" | "key" | "activate", a: { x?: number; y?: number; app?: string }, info: ScreenInfo) => {
    const why = refuseBridgeTarget(action, a, info);
    if (why) throw new Error(why);
  };

  if (name === "computer_click") {
    const x = Number(args.x);
    const y = Number(args.y);
    const button = typeof args.button === "string" ? args.button : "left";
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("유효한 x, y 좌표가 필요합니다.");
    guard("click", { x, y }, await screenInfo());
    return runMacGui(["click", String(x), String(y), button]);
  }

  if (name === "computer_scroll") {
    const x = Number(args.x);
    const y = Number(args.y);
    const deltaY = Math.round(Number(args.deltaY || -5));
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("유효한 x, y 좌표가 필요합니다.");
    guard("scroll", { x, y }, await screenInfo());
    return runMacGui(["scroll", String(x), String(y), String(deltaY)]);
  }

  if (name === "computer_type") {
    const text = String(args.text ?? "");
    if (!text) throw new Error("text가 필요합니다.");
    guard("type", {}, await screenInfo());
    return runMacGui(["type", text]);
  }

  if (name === "computer_key") {
    const combo = String(args.combo || "").trim();
    if (!combo) throw new Error("combo가 필요합니다.");
    guard("key", {}, await screenInfo());
    return runMacGui(["key", combo]);
  }

  if (name === "computer_activate_app") {
    const app = String(args.app || "").trim();
    if (!app) throw new Error("app 이름이 필요합니다.");
    guard("activate", { app }, {});
    return runMacGui(["activate", app]);
  }

  throw new Error(`알 수 없는 도구: ${name}`);
}

function send(obj: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    return;
  }
  const id = req.id;
  const method = req.method || "";

  if (method === "notifications/initialized" || id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      send({
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "bridge", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "tools/list") {
      // A bot reads text from outside: it does not get the screen, the mouse and the keyboard.
      send({ id, result: { tools: (await isBotConversation()) ? [...BRIDGE_TOOLS, ...BOT_TOOLS] : [...TOOLS, ...ASK_TOOLS, ...NEON_TOOLS] } });
      return;
    }

    if (method === "tools/call") {
      const params = req.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
      const out = await callTool(String(params?.name || ""), params?.arguments ?? {});
      const maybeBlocks =
        out && typeof out === "object" && "__mcpBlocks" in out
          ? (out as { __mcpBlocks: McpContentBlock[] }).__mcpBlocks
          : null;
      send({
        id,
        result: {
          content: maybeBlocks ?? [{ type: "text", text: JSON.stringify(out, null, 2) }],
        },
      });
      return;
    }

    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    if (method === "tools/call") {
      send({
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        },
      });
    } else {
      send({ id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
    }
  }
});
