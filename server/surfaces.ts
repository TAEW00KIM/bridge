export type SurfaceTone = "default" | "muted" | "accent" | "ok" | "warn" | "danger";

export type SurfaceKind = "card" | "status" | "decision" | "review" | "checklist" | "report";

export type SurfaceStatus = "active" | "dismissed";

export interface SurfaceTextNode {
  type: "text";
  text: string;
  tone?: SurfaceTone;
}

export interface SurfaceKvItem {
  key: string;
  value: string;
  tone?: SurfaceTone;
}

export interface SurfaceKvNode {
  type: "kv";
  items: SurfaceKvItem[];
}

export interface SurfaceMetricItem {
  label: string;
  value: string;
  delta?: string;
  tone?: SurfaceTone;
}

export interface SurfaceMetricNode {
  type: "metric";
  items: SurfaceMetricItem[];
}

export interface SurfaceTableNode {
  type: "table";
  columns: string[];
  rows: string[][];
  caption?: string;
}

export interface SurfaceChecklistItem {
  id: string;
  label: string;
  checked?: boolean;
  note?: string;
}

export interface SurfaceChecklistNode {
  type: "checklist";
  items: SurfaceChecklistItem[];
}

export interface SurfaceCalloutNode {
  type: "callout";
  title?: string;
  body: string;
  tone?: SurfaceTone;
}

export interface SurfaceCodeNode {
  type: "code";
  language?: string;
  code: string;
  caption?: string;
}

export interface SurfaceDiffLine {
  kind: "add" | "del" | "ctx" | "hunk";
  text: string;
}

export interface SurfaceDiffNode {
  type: "diff";
  file: string;
  summary?: string;
  lines: SurfaceDiffLine[];
}

export interface SurfaceActionItem {
  id: string;
  label: string;
  prompt?: string;
  style?: "primary" | "secondary" | "danger";
  payload?: Record<string, unknown>;
}

export interface SurfaceActionsNode {
  type: "actions";
  items: SurfaceActionItem[];
}

export interface SurfaceSectionNode {
  type: "section";
  title?: string;
  collapsed?: boolean;
  children: SurfaceNode[];
}

export type SurfaceNode =
  | SurfaceTextNode
  | SurfaceKvNode
  | SurfaceMetricNode
  | SurfaceTableNode
  | SurfaceChecklistNode
  | SurfaceCalloutNode
  | SurfaceCodeNode
  | SurfaceDiffNode
  | SurfaceActionsNode
  | SurfaceSectionNode;

export interface SurfaceState {
  checked?: Record<string, boolean>;
  lastAction?: {
    actionId: string;
    label: string;
    at: string;
  };
}

export interface SurfaceBlockRecord {
  id: string;
  thread_id: string;
  turn_id: string | null;
  surface_id: string;
  title: string;
  kind: SurfaceKind;
  fallback_text: string;
  nodes_json: string;
  state_json: string;
  status: SurfaceStatus;
  created_at: string;
  updated_at: string;
}

const VALID_TONES = new Set<SurfaceTone>(["default", "muted", "accent", "ok", "warn", "danger"]);
const VALID_KINDS = new Set<SurfaceKind>(["card", "status", "decision", "review", "checklist", "report"]);
const VALID_ACTION_STYLES = new Set<"primary" | "secondary" | "danger">(["primary", "secondary", "danger"]);
const VALID_DIFF_KINDS = new Set<"add" | "del" | "ctx" | "hunk">(["add", "del", "ctx", "hunk"]);

const MAX_NODES = 64;
const MAX_DEPTH = 3;
const MAX_JSON_BYTES = 64 * 1024;
const SURFACE_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;

function clip(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, max);
}

function clipPreserveIndent(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\r\n/g, "\n").slice(0, max);
}

function pickTone(raw: unknown): SurfaceTone | undefined {
  return typeof raw === "string" && VALID_TONES.has(raw as SurfaceTone) ? (raw as SurfaceTone) : undefined;
}

export function sanitizeSurfaceId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SURFACE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeSurfaceKind(raw: unknown): SurfaceKind {
  return typeof raw === "string" && VALID_KINDS.has(raw as SurfaceKind) ? (raw as SurfaceKind) : "card";
}

function sanitizeNodeList(raw: unknown, depth: number, counter: { count: number }): SurfaceNode[] {
  if (!Array.isArray(raw) || depth > MAX_DEPTH) return [];
  const out: SurfaceNode[] = [];
  for (const item of raw) {
    if (counter.count >= MAX_NODES) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const type = typeof obj.type === "string" ? obj.type.trim().toLowerCase() : "";

    if (type === "text") {
      const text = clip(obj.text, 2000);
      if (!text) continue;
      counter.count += 1;
      const tone = pickTone(obj.tone);
      out.push(tone ? { type: "text", text, tone } : { type: "text", text });
      continue;
    }

    if (type === "kv" && Array.isArray(obj.items)) {
      const items: SurfaceKvItem[] = [];
      for (const entry of obj.items.slice(0, 24)) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        const key = clip(e.key, 80);
        const value = clip(e.value, 400);
        if (!key && !value) continue;
        const tone = pickTone(e.tone);
        items.push(tone ? { key, value, tone } : { key, value });
      }
      if (items.length === 0) continue;
      counter.count += 1;
      out.push({ type: "kv", items });
      continue;
    }

    if (type === "metric" && Array.isArray(obj.items)) {
      const items: SurfaceMetricItem[] = [];
      for (const entry of obj.items.slice(0, 12)) {
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        const label = clip(e.label, 60);
        const value = clip(e.value, 60);
        if (!label || !value) continue;
        const delta = clip(e.delta, 40) || undefined;
        const tone = pickTone(e.tone);
        items.push({ label, value, ...(delta ? { delta } : {}), ...(tone ? { tone } : {}) });
      }
      if (items.length === 0) continue;
      counter.count += 1;
      out.push({ type: "metric", items });
      continue;
    }

    if (type === "table" && Array.isArray(obj.columns) && Array.isArray(obj.rows)) {
      const columns = obj.columns.slice(0, 12).map((c) => clip(c, 80)).filter(Boolean);
      if (columns.length === 0) continue;
      const rows: string[][] = [];
      for (const r of obj.rows.slice(0, 80)) {
        if (!Array.isArray(r)) continue;
        rows.push(columns.map((_, idx) => clip(r[idx], 300)));
      }
      const caption = clip(obj.caption, 140) || undefined;
      counter.count += 1;
      out.push({ type: "table", columns, rows, ...(caption ? { caption } : {}) });
      continue;
    }

    if (type === "checklist" && Array.isArray(obj.items)) {
      const items: SurfaceChecklistItem[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < Math.min(obj.items.length, 40); i += 1) {
        const entry = obj.items[i];
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        const label = clip(e.label, 240);
        if (!label) continue;
        const rawId = clip(e.id, 60) || `item-${i + 1}`;
        if (seen.has(rawId)) continue;
        seen.add(rawId);
        const note = clip(e.note, 240) || undefined;
        items.push({
          id: rawId,
          label,
          checked: Boolean(e.checked),
          ...(note ? { note } : {}),
        });
      }
      if (items.length === 0) continue;
      counter.count += 1;
      out.push({ type: "checklist", items });
      continue;
    }

    if (type === "callout") {
      const body = clip(obj.body, 2000);
      if (!body) continue;
      const title = clip(obj.title, 120) || undefined;
      const tone = pickTone(obj.tone);
      counter.count += 1;
      out.push({ type: "callout", body, ...(title ? { title } : {}), ...(tone ? { tone } : {}) });
      continue;
    }

    if (type === "code") {
      const code = clipPreserveIndent(obj.code, 16_000);
      if (!code.trim()) continue;
      const language = clip(obj.language, 32).toLowerCase() || undefined;
      const caption = clip(obj.caption, 140) || undefined;
      counter.count += 1;
      out.push({ type: "code", code, ...(language ? { language } : {}), ...(caption ? { caption } : {}) });
      continue;
    }

    if (type === "diff") {
      const file = clip(obj.file, 260);
      const summary = clip(obj.summary, 180) || undefined;
      const lines: SurfaceDiffLine[] = [];
      if (Array.isArray(obj.lines)) {
        for (const entry of obj.lines.slice(0, 120)) {
          if (typeof entry === "string") {
            const text = entry.slice(0, 400);
            const kind: SurfaceDiffLine["kind"] = text.startsWith("@@")
              ? "hunk"
              : text.startsWith("+") && !text.startsWith("+++")
                ? "add"
                : text.startsWith("-") && !text.startsWith("---")
                  ? "del"
                  : "ctx";
            lines.push({ kind, text });
            continue;
          }
          if (!entry || typeof entry !== "object") continue;
          const e = entry as Record<string, unknown>;
          const text = typeof e.text === "string" ? e.text.slice(0, 400) : "";
          const kind =
            typeof e.kind === "string" && VALID_DIFF_KINDS.has(e.kind as SurfaceDiffLine["kind"])
              ? (e.kind as SurfaceDiffLine["kind"])
              : "ctx";
          lines.push({ kind, text });
        }
      }
      if (!file && lines.length === 0) continue;
      counter.count += 1;
      out.push({ type: "diff", file: file || "diff", ...(summary ? { summary } : {}), lines });
      continue;
    }

    if (type === "actions" && Array.isArray(obj.items)) {
      const items: SurfaceActionItem[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < Math.min(obj.items.length, 8); i += 1) {
        const entry = obj.items[i];
        if (!entry || typeof entry !== "object") continue;
        const e = entry as Record<string, unknown>;
        const label = clip(e.label, 80);
        if (!label) continue;
        const rawId = clip(e.id, 60) || `action-${i + 1}`;
        if (seen.has(rawId)) continue;
        seen.add(rawId);
        const prompt = clip(e.prompt, 1200) || undefined;
        const style =
          typeof e.style === "string" && VALID_ACTION_STYLES.has(e.style as "primary" | "secondary" | "danger")
            ? (e.style as "primary" | "secondary" | "danger")
            : undefined;
        let payload: Record<string, unknown> | undefined;
        if (e.payload && typeof e.payload === "object" && !Array.isArray(e.payload)) {
          const rawJson = JSON.stringify(e.payload);
          if (rawJson.length <= 2000) payload = e.payload as Record<string, unknown>;
        }
        items.push({
          id: rawId,
          label,
          ...(prompt ? { prompt } : {}),
          ...(style ? { style } : {}),
          ...(payload ? { payload } : {}),
        });
      }
      if (items.length === 0) continue;
      counter.count += 1;
      out.push({ type: "actions", items });
      continue;
    }

    if (type === "section" && depth < MAX_DEPTH) {
      const title = clip(obj.title, 120) || undefined;
      counter.count += 1;
      const children = sanitizeNodeList(obj.children, depth + 1, counter);
      if (children.length === 0) continue;
      out.push({
        type: "section",
        ...(title ? { title } : {}),
        ...(obj.collapsed ? { collapsed: true } : {}),
        children,
      });
    }
  }
  return out;
}

export function sanitizeSurfaceNodes(raw: unknown): SurfaceNode[] {
  const nodes = sanitizeNodeList(raw, 0, { count: 0 });
  const encoded = JSON.stringify(nodes);
  if (Buffer.byteLength(encoded, "utf8") <= MAX_JSON_BYTES) return nodes;
  // Trim trailing nodes until under byte budget
  const trimmed = [...nodes];
  while (trimmed.length > 1 && Buffer.byteLength(JSON.stringify(trimmed), "utf8") > MAX_JSON_BYTES) {
    trimmed.pop();
  }
  return trimmed;
}

export function parseSurfaceNodes(nodesJson: string): SurfaceNode[] {
  try {
    const parsed = JSON.parse(nodesJson);
    return Array.isArray(parsed) ? (parsed as SurfaceNode[]) : [];
  } catch {
    return [];
  }
}

export function parseSurfaceState(stateJson: string): SurfaceState {
  try {
    const parsed = JSON.parse(stateJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as SurfaceState;
    }
  } catch {
    // ignore malformed state
  }
  return {};
}

export function findSurfaceAction(nodes: SurfaceNode[], actionId: string): SurfaceActionItem | null {
  for (const node of nodes) {
    if (node.type === "actions") {
      const found = node.items.find((item) => item.id === actionId);
      if (found) return found;
    } else if (node.type === "section") {
      const nested = findSurfaceAction(node.children, actionId);
      if (nested) return nested;
    }
  }
  return null;
}

export function collectChecklistSnapshot(
  nodes: SurfaceNode[],
  state: SurfaceState
): Array<{ id: string; label: string; checked: boolean }> {
  const out: Array<{ id: string; label: string; checked: boolean }> = [];
  const walk = (list: SurfaceNode[]) => {
    for (const node of list) {
      if (node.type === "checklist") {
        for (const item of node.items) {
          const checked =
            state.checked && typeof state.checked[item.id] === "boolean"
              ? state.checked[item.id]
              : Boolean(item.checked);
          out.push({ id: item.id, label: item.label, checked });
        }
      } else if (node.type === "section") {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

export function formatSurfaceActionPrompt(params: {
  surface: Pick<SurfaceBlockRecord, "surface_id" | "title" | "nodes_json" | "state_json">;
  action: SurfaceActionItem;
  note?: string;
}): string {
  const { surface, action, note } = params;
  const nodes = parseSurfaceNodes(surface.nodes_json);
  const state = parseSurfaceState(surface.state_json);
  const checklist = collectChecklistSnapshot(nodes, state);
  const lines: string[] = [];

  if (action.prompt) {
    lines.push(action.prompt);
  } else {
    lines.push(
      `[Surface 액션: ${surface.title || surface.surface_id}] "${action.label}" 버튼을 선택했습니다 (surfaceId=${surface.surface_id}, actionId=${action.id}).`
    );
  }

  if (action.payload && Object.keys(action.payload).length > 0) {
    lines.push(`payload: ${JSON.stringify(action.payload)}`);
  }

  if (checklist.length > 0) {
    const summary = checklist.map((c) => `- [${c.checked ? "x" : " "}] ${c.label}`).join("\n");
    lines.push(`체크리스트 상태:\n${summary}`);
  }

  const trimmedNote = note?.trim();
  if (trimmedNote) {
    lines.push(`추가 메모: ${trimmedNote}`);
  }

  return lines.join("\n\n");
}
