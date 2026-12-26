/**
 * How far an answer to a request reaches. The darkest button is the one that allows this once; whatever allows more
 * is words only and stands apart. "no" refuses, "other" is a kind nobody here knows.
 */
export type AskReach = "once" | "turn" | "always" | "no" | "other";

export function askReach(kind: string): AskReach {
  if (/reject|deny/.test(kind)) return "no";
  if (kind === "allow_turn") return "turn";
  if (kind.startsWith("allow_once")) return "once";
  if (kind.includes("allow")) return "always";
  return "other";
}

const ORDER: AskReach[] = ["once", "no", "other", "turn", "always"];

/** In the order they are read and tabbed through: this once, refusing, and last what allows more. */
export function askOrder<T extends { kind: string }>(options: T[]): T[] {
  return [...options].sort((a, b) => ORDER.indexOf(askReach(a.kind)) - ORDER.indexOf(askReach(b.kind)));
}

/** Claude is told the same by both; Gemini takes "cancelled" for something else than a refusal (server/adapters/agy.ts). */
export function needsCancel(provider: string, options: Array<{ kind: string }>): boolean {
  return provider !== "claude" || !options.some((o) => askReach(o.kind) === "no");
}

/**
 * The command as it will run, with a line break after each && || ; that stands outside quotes and brackets. Nothing
 * else is touched: a command with lines, a heredoc or quotes that do not close is shown exactly as it came.
 */
export function commandLines(command: string): string {
  // Lines, a heredoc, a command inside a command, $'…' and comments need a real shell to read: shown as they came.
  if (/\n|<<|\$\(|\$'|`|(^|\s)#/.test(command)) return command;
  let out = "";
  let quote = "";
  let depth = 0;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "\\" && quote !== "'") {
      out += c + (command[++i] ?? "");
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === "'" || c === '"' || c === "`") quote = c;
    else if (c === "(" || c === "{") depth++;
    else if (c === ")" || c === "}") depth--;
    else if (depth === 0) {
      const op = /^(&&|\|\||;) +/.exec(command.slice(i));
      if (op) {
        out += `${op[1]}\n`;
        i += op[0].length - 1;
        continue;
      }
    }
    out += c;
  }
  return quote || depth !== 0 ? command : out;
}

/** What is asked for: the command, and the reason and other fields sent along. Nothing is left out. */
export function askedFor(title: string, detail?: string): { command: string; rest: string } {
  if (!detail) return { command: title, rest: "" };
  if (title.startsWith("Bash:")) {
    try {
      const at = detail.startsWith("{") ? 0 : detail.indexOf("\n{") + 1;
      const parsed = JSON.parse(detail.slice(at)) as Record<string, unknown>;
      if (typeof parsed.command === "string" && parsed.command.trim()) {
        const { command, ...others } = parsed;
        const more = Object.entries(others).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
        return { command: commandLines(command as string), rest: [detail.slice(0, at).trim(), ...more].filter(Boolean).join("\n") };
      }
    } catch {
      // Cut short or plain text: shown as it came.
    }
  }
  return { command: `${title}\n${detail}`, rest: "" };
}
