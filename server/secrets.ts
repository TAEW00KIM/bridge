// Text that looks like a credential. Used where text leaves this machine or is kept for later:
// bot memory drops such lines, connectors mask them.

const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI, Anthropic
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{8,}/g,
  /\bxapp-[A-Za-z0-9-]{8,}/g,
  /\bxoxe[.-][A-Za-z0-9.-]{8,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bya29\.[A-Za-z0-9_-]{20,}/g,
  /\b\d{8,12}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, // Telegram bot
  /\bntn_[A-Za-z0-9]{20,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];
const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]+):([^\s/@]+)@/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi;
/** password=..., "api_key": "...", 비밀번호: ... The value must look like one: 6+ characters without spaces. */
const ASSIGNMENT =
  /((?:[A-Za-z0-9]+[_-])*(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token)|비밀번호|암호|토큰|시크릿)(["']?\s*[:=]\s*["']?)([^\s"',;`]{6,})/gi;

const MASK = "[가림]";

/** Replaces credential-looking parts with a mask. `known` are exact values that must never appear. */
export function redactSecrets(text: string, known: string[] = []): string {
  let out = text;
  for (const value of known) {
    if (value.length >= 8) out = out.split(value).join(MASK);
  }
  out = out.replace(KEY_BLOCK, MASK);
  for (const re of TOKEN_PATTERNS) out = out.replace(re, MASK);
  out = out.replace(URL_CREDENTIALS, `$1${MASK}@`);
  out = out.replace(BEARER, `$1 ${MASK}`);
  return out.replace(ASSIGNMENT, (whole, key: string, sep: string, value: string) => {
    // Code and prose about tokens ("token: string", "password: process.env.PW") is not a secret.
    if (value === MASK || /^(?:string|number|boolean|null|undefined|true|false)\b/i.test(value) || /^(?:process\.|os\.|env\.|\$|<|\{|\()/.test(value)) {
      return whole;
    }
    return `${key}${sep}${MASK}`;
  });
}

/** Removes whole lines that hold a credential. */
export function dropSecretLines(text: string): { text: string; dropped: number } {
  let dropped = 0;
  const withoutBlocks = text.replace(KEY_BLOCK, (block) => {
    dropped += block.split("\n").length;
    return "";
  });
  const kept = withoutBlocks.split("\n").filter((line) => {
    if (redactSecrets(line) === line) return true;
    dropped += 1;
    return false;
  });
  return { text: kept.join("\n"), dropped };
}
