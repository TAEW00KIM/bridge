import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { getCodexDefaultModel } from "../providers.js";
import type { AdapterRunOptions, AdapterRunResult, ToolEventItem, TurnUsage } from "../types.js";
import {
  turnTimeoutMs,
  killProcessGroup,
  MAX_STREAM_BUFFER_BYTES,
  trackChildProcess,
  describeSpawnError,
} from "./proc.js";

/** Full arguments of a Codex item, so loop detection and auto-verify do not compare the shortened label. */
export function codexToolSignature(itemType: string, item: Record<string, unknown>): string | undefined {
  if (itemType === "command_execution" && typeof item.command === "string") {
    return item.command.replace(/\s+/g, " ").trim().slice(0, 200) || undefined;
  }
  if (itemType === "file_change" && Array.isArray(item.changes)) {
    const paths = item.changes
      .map((ch) => (ch && typeof ch === "object" ? (ch as { path?: unknown }).path : undefined))
      .filter((p): p is string => typeof p === "string" && p.length > 0);
    return paths.length > 0 ? paths.join(", ").slice(0, 240) : undefined;
  }
  if (itemType === "mcp_tool_call") {
    let args = "";
    try {
      args = JSON.stringify(item.arguments ?? "") ?? "";
    } catch {
      args = "";
    }
    return `${String(item.server ?? "")}/${String(item.tool ?? "")}|${args}`.slice(0, 240);
  }
  return undefined;
}

export async function runCodexAdapter(opts: AdapterRunOptions): Promise<AdapterRunResult> {
  const codexBin = process.env.CODEX_BIN || "codex";
  const isReadOnly = opts.role === "verifier" || opts.readOnly;
  const model = opts.model || getCodexDefaultModel();

  const codexEffort = opts.effort === "max" ? "xhigh" : opts.effort;
  const imageFlags: string[] = [];
  for (const img of opts.images ?? []) {
    if (/\.(png|jpe?g|webp|gif)$/i.test(img)) {
      imageFlags.push("-i", img);
    }
  }

  const args: string[] = ["exec"];
  if (opts.sessionId) {
    args.push("resume", "--json", "--skip-git-repo-check", "-m", model, ...imageFlags);
    if (codexEffort) {
      args.push("-c", `model_reasoning_effort="${codexEffort}"`);
    }
    if (isReadOnly) {
      args.push("-c", 'sandbox_mode="read-only"');
    } else {
      args.push("-c", 'sandbox_mode="workspace-write"');
    }
    args.push("--", opts.sessionId, opts.prompt);
  } else {
    args.push("--json", "--skip-git-repo-check", "-m", model, ...imageFlags);
    if (codexEffort) {
      args.push("-c", `model_reasoning_effort="${codexEffort}"`);
    }
    if (isReadOnly) {
      args.push("-s", "read-only");
    } else {
      args.push("--approve-for-me");
    }
    args.push("--", opts.prompt);
  }

  const startedAt = Date.now();
  const toolEvents: ToolEventItem[] = [];
  const toolMap = new Map<string, ToolEventItem>();
  let threadId: string | null = opts.sessionId ?? null;
  let fullText = "";
  let isError = false;
  let aborted = false;
  let errorMessage = "";
  const usage: TurnUsage = {};

  return new Promise<AdapterRunResult>((resolve) => {
    const child = spawn(codexBin, args, {
      cwd: opts.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    trackChildProcess(child, opts.threadId ?? null);
    opts.onProcess?.(child.pid);

    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const decoder = new StringDecoder("utf8");
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      const rest = decoder.end();
      if (rest) stdoutBuf += rest;
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (opts.signal) opts.signal.removeEventListener("abort", killTree);
      usage.duration_ms = Date.now() - startedAt;

      if (!aborted && code !== 0 && !isError) {
        isError = true;
        errorMessage = stderrBuf.trim() || `codex exited with code ${code}`;
      }
      resolve({
        sessionId: threadId,
        response: fullText || (isError ? errorMessage : ""),
        toolEvents,
        usage,
        isError,
        aborted,
        errorMessage: isError ? errorMessage : undefined,
      });
    };

    const killTree = () => {
      aborted = true;
      killProcessGroup(child);
    };

    const timeoutTimer = setTimeout(() => {
      isError = true;
      errorMessage = `Codex 실행 시간이 ${Math.round(turnTimeoutMs() / 60_000)}분을 초과해 중단했습니다.`;
      killProcessGroup(child);
    }, turnTimeoutMs());
    timeoutTimer.unref?.();

    if (opts.signal) {
      if (opts.signal.aborted) killTree();
      else opts.signal.addEventListener("abort", killTree, { once: true });
    }

    let stdoutBuf = "";
    let stderrBuf = "";

    const handleLine = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed.startsWith("{")) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return;
      }

      const type = obj.type;
      if (type === "thread.started" && typeof obj.thread_id === "string") {
        threadId = obj.thread_id;
        opts.onInit?.(threadId, {
          provider: "codex",
          model,
          toolsCount: 0,
          skillsCount: 0,
          mcpServers: [],
          updatedAt: new Date().toISOString(),
        });
        return;
      }

      if (type === "item.started" || type === "item.updated" || type === "item.completed") {
        const item = obj.item as Record<string, unknown> | undefined;
        if (!item) return;
        const itemType = String(item.type || "");
        const itemId = String(item.id || `codex-${toolEvents.length + 1}`);

        if (itemType === "agent_message" && typeof item.text === "string") {
          const text = item.text;
          if (text.length > fullText.length && text.startsWith(fullText)) {
            const delta = text.slice(fullText.length);
            fullText = text;
            opts.onDelta?.(delta);
          } else if (type === "item.completed") {
            const sep = fullText ? "\n\n" : "";
            fullText += sep + text;
            opts.onDelta?.(sep + text);
          }
          return;
        }

        if (itemType === "command_execution" || itemType === "mcp_tool_call" || itemType === "file_change") {
          const status: ToolEventItem["status"] =
            type === "item.completed"
              ? item.status === "failed" || item.exit_code
                ? "error"
                : "done"
              : "running";
          const summary =
            itemType === "command_execution" && typeof item.command === "string"
              ? `Shell: ${item.command.slice(0, 72)}`
              : itemType === "mcp_tool_call" && typeof item.tool === "string"
                ? `MCP: ${item.tool}`
                : itemType;
          const signature = codexToolSignature(itemType, item);
          const existing = toolMap.get(itemId);
          if (!existing) {
            const t: ToolEventItem = {
              id: itemId,
              name: itemType,
              summary,
              status,
              signature,
            };
            toolMap.set(itemId, t);
            toolEvents.push(t);
            opts.onTool?.(t);
          } else {
            existing.status = status;
            if (signature) existing.signature = signature;
            opts.onTool?.({ ...existing });
          }
        }
        return;
      }

      if (type === "turn.completed") {
        const u = obj.usage as Record<string, number> | undefined;
        if (u) {
          usage.input_tokens = u.input_tokens;
          usage.output_tokens = u.output_tokens;
          usage.cache_read_tokens = u.cached_input_tokens;
          usage.thinking_tokens = u.reasoning_output_tokens;
        }
        return;
      }

      if (type === "turn.failed" || type === "error") {
        isError = true;
        errorMessage = String(obj.message || (obj.error as { message?: string } | undefined)?.message || "Codex 실행 오류");
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += decoder.write(chunk);
      if (stdoutBuf.length > MAX_STREAM_BUFFER_BYTES) {
        stdoutBuf = stdoutBuf.slice(-MAX_STREAM_BUFFER_BYTES);
      }
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      if (stderrBuf.length > 100_000) stderrBuf = stderrBuf.slice(-100_000);
    });

    child.on("close", (code) => finish(code));
    child.on("exit", (code) => {
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = setTimeout(() => finish(code), 300);
      drainTimer.unref?.();
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      usage.duration_ms = Date.now() - startedAt;
      const message = describeSpawnError(err, opts.cwd);
      resolve({
        sessionId: threadId,
        response: message,
        toolEvents,
        usage,
        isError: true,
        aborted,
        errorMessage: message,
      });
    });
  });
}
