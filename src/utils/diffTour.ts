export type DiffTourGroupId = "core" | "interface" | "ui" | "tests" | "docs";

export interface ParsedDiffLine {
  key: string;
  kind: "add" | "del" | "ctx";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile {
  id: string;
  path: string;
  section: "staged" | "unstaged";
  status: "added" | "deleted" | "renamed" | "modified";
  additions: number;
  deletions: number;
  group: DiffTourGroupId;
  hunks: ParsedDiffHunk[];
}

export interface DiffReviewComment {
  id: string;
  filePath: string;
  lineKey: string;
  lineNumber: number | null;
  lineKind: "add" | "del" | "ctx";
  lineText: string;
  body: string;
}

const GROUP_PRIORITY: Record<DiffTourGroupId, number> = {
  core: 1,
  interface: 2,
  ui: 3,
  tests: 4,
  docs: 5,
};

export function classifyTourGroup(filePath: string): DiffTourGroupId {
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  const base = norm.split("/").pop() || norm;

  if (
    /\.(test|spec)\.[a-z0-9]+$/i.test(base) ||
    norm.includes("/__tests__/") ||
    norm.startsWith("tests/") ||
    norm.includes("/tests/")
  ) {
    return "tests";
  }

  if (
    /\.(md|mdx|markdown|txt)$/i.test(base) ||
    norm.startsWith("docs/") ||
    norm.includes("/docs/") ||
    base === "license"
  ) {
    return "docs";
  }

  if (
    base === "types.ts" ||
    base.endsWith(".d.ts") ||
    base === "package.json" ||
    base === "package-lock.json" ||
    base === "tsconfig.json" ||
    base === "vite.config.ts" ||
    base === "project.yml" ||
    /\.(json|ya?ml|toml|sql|prisma)$/i.test(base) ||
    norm.includes("migration") ||
    norm.includes("schema")
  ) {
    return "interface";
  }

  if (/\.(css|scss|sass|less|svg|html?)$/i.test(base) || base.includes("theme") || base.includes("style")) {
    return "ui";
  }

  return "core";
}

function parseHunkHeader(header: string): { oldStart: number; newStart: number } {
  const m = header.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
  if (!m) return { oldStart: 1, newStart: 1 };
  return {
    oldStart: Number(m[1]) || 1,
    newStart: Number(m[2]) || 1,
  };
}

function extractPathFromDiffHeader(line: string): string {
  // Format: diff --git a/path/to/file b/path/to/file
  const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (m) return m[2].replace(/^"|"$/g, "");
  return line.slice(11).trim();
}

export function parseUnifiedDiff(rawDiff: string): ParsedDiffFile[] {
  if (!rawDiff || !rawDiff.trim()) return [];
  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];

  let currentSection: "staged" | "unstaged" = "unstaged";
  let curFile: ParsedDiffFile | null = null;
  let curHunk: ParsedDiffHunk | null = null;
  let oldCursor = 0;
  let newCursor = 0;
  let lineSeq = 0;

  const flushFile = () => {
    if (curFile) {
      files.push(curFile);
      curFile = null;
      curHunk = null;
    }
  };

  for (const rawLine of lines) {
    if (rawLine === "# Staged changes") {
      flushFile();
      currentSection = "staged";
      continue;
    }
    if (rawLine === "# Unstaged changes") {
      flushFile();
      currentSection = "unstaged";
      continue;
    }

    if (rawLine.startsWith("diff --git ")) {
      flushFile();
      const filePath = extractPathFromDiffHeader(rawLine);
      curFile = {
        id: `${currentSection}:${filePath}`,
        path: filePath,
        section: currentSection,
        status: "modified",
        additions: 0,
        deletions: 0,
        group: classifyTourGroup(filePath),
        hunks: [],
      };
      continue;
    }

    if (!curFile) continue;

    if (rawLine.startsWith("new file mode ")) {
      curFile.status = "added";
      continue;
    }
    if (rawLine.startsWith("deleted file mode ")) {
      curFile.status = "deleted";
      continue;
    }
    if (rawLine.startsWith("rename from ") || rawLine.startsWith("rename to ")) {
      curFile.status = "renamed";
      if (rawLine.startsWith("rename to ")) {
        curFile.path = rawLine.slice("rename to ".length).trim();
        curFile.id = `${currentSection}:${curFile.path}`;
        curFile.group = classifyTourGroup(curFile.path);
      }
      continue;
    }
    if (
      rawLine.startsWith("index ") ||
      rawLine.startsWith("--- ") ||
      rawLine.startsWith("+++ ") ||
      rawLine.startsWith("similarity index ") ||
      rawLine.startsWith("Binary files ")
    ) {
      continue;
    }

    if (rawLine.startsWith("@@ ")) {
      const { oldStart, newStart } = parseHunkHeader(rawLine);
      oldCursor = oldStart;
      newCursor = newStart;
      curHunk = {
        header: rawLine,
        oldStart,
        newStart,
        lines: [],
      };
      curFile.hunks.push(curHunk);
      continue;
    }

    if (!curHunk) continue;
    if (rawLine === "\\ No newline at end of file" || rawLine === "... (truncated)") continue;

    lineSeq += 1;
    if (rawLine.startsWith("+")) {
      curFile.additions += 1;
      curHunk.lines.push({
        key: `${curFile.id}:L${lineSeq}`,
        kind: "add",
        oldLine: null,
        newLine: newCursor,
        text: rawLine.slice(1),
      });
      newCursor += 1;
    } else if (rawLine.startsWith("-")) {
      curFile.deletions += 1;
      curHunk.lines.push({
        key: `${curFile.id}:L${lineSeq}`,
        kind: "del",
        oldLine: oldCursor,
        newLine: null,
        text: rawLine.slice(1),
      });
      oldCursor += 1;
    } else if (rawLine.startsWith(" ")) {
      curHunk.lines.push({
        key: `${curFile.id}:L${lineSeq}`,
        kind: "ctx",
        oldLine: oldCursor,
        newLine: newCursor,
        text: rawLine.slice(1),
      });
      oldCursor += 1;
      newCursor += 1;
    }
  }

  flushFile();
  return files;
}

export function sortFilesForReviewTour(files: ParsedDiffFile[]): ParsedDiffFile[] {
  return [...files].sort((a, b) => {
    const gp = GROUP_PRIORITY[a.group] - GROUP_PRIORITY[b.group];
    if (gp !== 0) return gp;
    const sizeDiff = b.additions + b.deletions - (a.additions + a.deletions);
    if (sizeDiff !== 0) return sizeDiff;
    return a.path.localeCompare(b.path);
  });
}

export function extractUntrackedPaths(changedFiles: string[]): string[] {
  const out: string[] = [];
  for (const line of changedFiles) {
    const trimmed = line.trim();
    if (trimmed.startsWith("?? ")) {
      const p = trimmed.slice(3).trim().replace(/^"|"$/g, "");
      if (p) out.push(p);
    }
  }
  return out;
}

export function formatDiffCommentsPrompt(comments: DiffReviewComment[], branch?: string): string {
  if (comments.length === 0) return "";
  const byFile = new Map<string, DiffReviewComment[]>();
  for (const c of comments) {
    const list = byFile.get(c.filePath);
    if (list) list.push(c);
    else byFile.set(c.filePath, [c]);
  }

  const header = branch
    ? `[Diff 리뷰 코멘트 ${comments.length}건 (${branch})]\n아래 라인별 코멘트를 반영해 코드를 수정하고 결과를 요약해 주세요.`
    : `[Diff 리뷰 코멘트 ${comments.length}건]\n아래 라인별 코멘트를 반영해 코드를 수정하고 결과를 요약해 주세요.`;

  const sections: string[] = [header];
  for (const [filePath, items] of byFile.entries()) {
    const block: string[] = [`### ${filePath}`];
    for (const item of items) {
      const loc = item.lineNumber !== null ? `L${item.lineNumber}` : "line";
      const prefix = item.lineKind === "add" ? "+" : item.lineKind === "del" ? "-" : " ";
      const snippet = item.lineText.trim().slice(0, 140);
      block.push(`- (${loc}) \`${prefix}${snippet}\`\n  코멘트: ${item.body.trim()}`);
    }
    sections.push(block.join("\n"));
  }
  return sections.join("\n\n");
}
