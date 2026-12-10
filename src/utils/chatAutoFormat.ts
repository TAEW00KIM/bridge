export interface AutoReplaceRecord {
  start: number;
  original: string;
  replaced: string;
}

export interface TextEditResult {
  value: string;
  caret: number;
  record?: AutoReplaceRecord;
}

/**
 * Checks whether the caret is inside a fenced code block (``` or ~~~)
 * or an inline code span (`...`) on the current line.
 */
export function isInsideCodeContext(text: string, caret: number, checkInline = true): boolean {
  const before = text.slice(0, caret);
  const lines = before.split("\n");
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length - 1; i++) {
    const m = lines[i].match(/^\s*(`{3,}|~{3,})/);
    if (!m) continue;
    const marker = m[1];
    if (!fenceChar) {
      fenceChar = marker[0];
      fenceLen = marker.length;
    } else if (marker[0] === fenceChar && marker.length >= fenceLen && lines[i].trim() === marker) {
      fenceChar = null;
      fenceLen = 0;
    }
  }
  if (fenceChar) return true;
  if (!checkInline) return false;

  const currentLine = lines[lines.length - 1] ?? "";
  let backticks = 0;
  for (let i = 0; i < currentLine.length; i++) {
    if (currentLine[i] === "`" && currentLine[i - 1] !== "\\") {
      backticks++;
    }
  }
  return backticks % 2 === 1;
}

/**
 * Continues lists (numbered, bullet, checkbox) and blockquotes on newline,
 * or exits the list when pressing newline on an empty list item.
 */
export function applySmartNewline(
  value: string,
  selectionStart: number,
  selectionEnd: number
): TextEditResult | null {
  if (isInsideCodeContext(value, selectionStart, false)) return null;

  const lineStart = value.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
  const nextNl = value.indexOf("\n", selectionEnd);
  const lineEnd = nextNl === -1 ? value.length : nextNl;
  const beforeCaret = value.slice(lineStart, selectionStart);
  const afterCaret = value.slice(selectionEnd, lineEnd);

  const prevLine =
    lineStart > 0
      ? value.slice(value.lastIndexOf("\n", Math.max(0, lineStart - 2)) + 1, lineStart - 1)
      : "";

  // 1. Task / checkbox list: "- [ ] item" or "* [x] item"
  const taskMatch = beforeCaret.match(/^(\s*)([-*])\s+\[([ xX])\](\s+)(.*)$/);
  if (taskMatch) {
    const [, indent, bullet, , , body] = taskMatch;
    if (body.trim() === "" && afterCaret.trim() === "" && /^\s*[-*]\s+\[[ xX]\]\s+/.test(prevLine)) {
      const nextVal = value.slice(0, lineStart) + value.slice(lineEnd);
      return { value: nextVal, caret: lineStart };
    }
    const insert = `\n${indent}${bullet} [ ] `;
    const nextVal = value.slice(0, selectionStart) + insert + value.slice(selectionEnd);
    return { value: nextVal, caret: selectionStart + insert.length };
  }

  // 2. Ordered list: "1. item" or "1) item"
  const ordMatch = beforeCaret.match(/^(\s*)(\d+)([.)])(\s+)(.*)$/);
  if (ordMatch) {
    const [, indent, numStr, punct, , body] = ordMatch;
    if (body.trim() === "" && afterCaret.trim() === "" && /^\s*\d+[.)]\s+/.test(prevLine)) {
      const nextVal = value.slice(0, lineStart) + value.slice(lineEnd);
      return { value: nextVal, caret: lineStart };
    }
    const nextNum = Number(numStr) + 1;
    const insert = `\n${indent}${nextNum}${punct} `;
    const head = value.slice(0, selectionStart) + insert;
    let tail = value.slice(selectionEnd);

    // Renumber contiguous subsequent sibling items with the same indent and punctuation
    if (nextNl !== -1) {
      const restOfLine = tail.slice(0, lineEnd - selectionEnd);
      const afterRest = tail.slice(lineEnd - selectionEnd);
      if (afterRest.startsWith("\n")) {
        const subLines = afterRest.slice(1).split("\n");
        let expected = nextNum;
        let changed = false;
        for (let i = 0; i < subLines.length; i++) {
          const m = subLines[i].match(/^(\s*)(\d+)([.)])(\s+.*)$/);
          if (!m || m[1] !== indent || m[3] !== punct || Number(m[2]) !== expected) break;
          subLines[i] = `${indent}${expected + 1}${punct}${m[4]}`;
          expected++;
          changed = true;
        }
        if (changed) {
          tail = `${restOfLine}\n${subLines.join("\n")}`;
        }
      }
    }

    return { value: head + tail, caret: head.length };
  }

  // 3. Bullet list: "- item", "* item", "• item"
  const bulletMatch = beforeCaret.match(/^(\s*)([-*•])(\s+)(.*)$/);
  if (bulletMatch) {
    const [, indent, bullet, , body] = bulletMatch;
    if (body.trim() === "" && afterCaret.trim() === "" && /^\s*[-*•]\s+/.test(prevLine)) {
      const nextVal = value.slice(0, lineStart) + value.slice(lineEnd);
      return { value: nextVal, caret: lineStart };
    }
    const insert = `\n${indent}${bullet} `;
    const nextVal = value.slice(0, selectionStart) + insert + value.slice(selectionEnd);
    return { value: nextVal, caret: selectionStart + insert.length };
  }

  // 4. Blockquote: "> quote"
  const quoteMatch = beforeCaret.match(/^(\s*)(>+)(\s+)(.*)$/);
  if (quoteMatch) {
    const [, indent, quotes, , body] = quoteMatch;
    if (body.trim() === "" && afterCaret.trim() === "" && /^\s*>+\s+/.test(prevLine)) {
      const nextVal = value.slice(0, lineStart) + value.slice(lineEnd);
      return { value: nextVal, caret: lineStart };
    }
    const insert = `\n${indent}${quotes} `;
    const nextVal = value.slice(0, selectionStart) + insert + value.slice(selectionEnd);
    return { value: nextVal, caret: selectionStart + insert.length };
  }

  return null;
}

const LIST_LINE_RE = /^\s*(?:[-*]\s+\[[ xX]\]|\d+[.)]|[-*•])\s+/;

/**
 * Indents or outdents a list line by 2 spaces on Tab / Shift+Tab.
 */
export function applyListIndent(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  outdent: boolean
): TextEditResult | null {
  if (selectionStart !== selectionEnd) return null;
  if (isInsideCodeContext(value, selectionStart, false)) return null;

  const lineStart = value.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
  const nextNl = value.indexOf("\n", selectionStart);
  const lineEnd = nextNl === -1 ? value.length : nextNl;
  const line = value.slice(lineStart, lineEnd);

  if (!LIST_LINE_RE.test(line)) return null;

  if (!outdent) {
    const nextVal = `${value.slice(0, lineStart)}  ${value.slice(lineStart)}`;
    return { value: nextVal, caret: selectionStart + 2 };
  }

  const leading = line.match(/^(  | |\t)/);
  if (!leading) return { value, caret: selectionStart };
  const removeLen = leading[1].length;
  const nextVal = value.slice(0, lineStart) + value.slice(lineStart + removeLen);
  return { value: nextVal, caret: Math.max(lineStart, selectionStart - removeLen) };
}

/**
 * Performs safe, developer-friendly inline symbol auto-replacements while typing
 * (outside code blocks/inline code and never on paste/delete).
 */
export function applyInlineAutoFormat(
  prevValue: string,
  nextValue: string,
  caretPos: number,
  inputType?: string
): TextEditResult | null {
  if (
    inputType &&
    (inputType.startsWith("delete") ||
      inputType.startsWith("insertFromPaste") ||
      inputType.startsWith("insertFromDrop") ||
      inputType.startsWith("history"))
  ) {
    return null;
  }
  // Only trigger on single-character insertion
  if (nextValue.length - prevValue.length !== 1) return null;
  if (caretPos < 2 || caretPos > nextValue.length) return null;
  if (isInsideCodeContext(nextValue, caretPos, true)) return null;

  const before = nextValue.slice(0, caretPos);
  const after = nextValue.slice(caretPos);

  const replaceSuffix = (original: string, replaced: string): TextEditResult => {
    const start = caretPos - original.length;
    return {
      value: nextValue.slice(0, start) + replaced + after,
      caret: start + replaced.length,
      record: { start, original, replaced },
    };
  };

  // Bidirectional arrow: "<->" -> "↔"
  if (before.endsWith("<->")) {
    return replaceSuffix("<->", "↔");
  }

  // Double arrow: "==>" -> "⇒" (avoids colliding with JS/TS "=>")
  if (before.endsWith("==>") && !before.endsWith("===>")) {
    return replaceSuffix("==>", "⇒");
  }

  // Right arrow: "->" -> "→" (preserves "-->", "<-", and "=>")
  if (before.endsWith("->")) {
    const prevChar = before.length >= 3 ? before[before.length - 3] : "";
    if (prevChar !== "-" && prevChar !== "<" && prevChar !== "=") {
      return replaceSuffix("->", "→");
    }
  }

  // Left arrow on space: "<- " -> "← " (avoids breaking "<->" and "<!--")
  if (before.endsWith("<- ")) {
    const prevChar = before.length >= 4 ? before[before.length - 4] : "";
    if (prevChar !== "<" && prevChar !== "!") {
      return replaceSuffix("<- ", "← ");
    }
  }

  // Checkbox shorthand at start of line: "[] " -> "- [ ] ", "[x] " -> "- [x] "
  const lineStart = before.lastIndexOf("\n") + 1;
  const lineBefore = before.slice(lineStart);
  const emptyBox = lineBefore.match(/^(\s*)(\[\] )$/);
  if (emptyBox) {
    return replaceSuffix("[] ", "- [ ] ");
  }
  const checkedBox = lineBefore.match(/^(\s*)(\[[xX]\] )$/);
  if (checkedBox) {
    return replaceSuffix(checkedBox[2], "- [x] ");
  }

  return null;
}

/**
 * Reverts the immediately preceding inline auto-replacement when Backspace is pressed.
 */
export function applyAutoReplaceRevert(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  record: AutoReplaceRecord | null
): TextEditResult | null {
  if (!record) return null;
  if (selectionStart !== selectionEnd) return null;
  const expectedEnd = record.start + record.replaced.length;
  if (selectionStart !== expectedEnd) return null;
  if (value.slice(record.start, expectedEnd) !== record.replaced) return null;

  const nextVal = value.slice(0, record.start) + record.original + value.slice(expectedEnd);
  return { value: nextVal, caret: record.start + record.original.length };
}
