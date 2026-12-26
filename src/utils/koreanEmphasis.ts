import type { Code, Construct, Extension, Token, TokenizeContext } from "micromark-util-types";

const CJK_LETTER_RE = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
// What a phrase starts or ends with. Commas and slashes are left out: `이름*, 메일*`, `src/*가`
const PHRASE_START_RE = /[\p{Ps}\p{Pi}"'`<]/u;
const PHRASE_END_RE = /[\p{Pe}\p{Pf}"'`>.?!%:+~…。！？％：]/u;
const STRAIGHT_QUOTE_RE = /["']/;

const char = (code: Code) => (code !== null && code > 0 ? String.fromCharCode(code) : "");

/**
 * CommonMark does not let `**` close after punctuation when a letter follows, which suits languages that put a space
 * there. Korean attaches a particle instead, so `**"A"**라고` stays literal. This only adds the missing role to such a
 * marker next to a CJK letter: `"**라` may also close when something is open, and `는**"` may also open. Pairing the
 * markers is left to the original rules.
 */
function widen(marker: number, name: string): Construct {
  /** Openers right after the end of another phrase, as in `(1+2)*개수` */
  const glued = new WeakSet<Token>();
  const original = (context: TokenizeContext): Construct | undefined =>
    [context.parser.constructs.text?.[marker] ?? []].flat().find((c) => c !== construct && c.name === name);

  const endsPhrase = (context: TokenizeContext, token: Token, before: string): boolean => {
    if (!PHRASE_END_RE.test(before)) return false;
    const opener = context.events.findLast(
      ([kind, t]) => kind === "exit" && t !== token && t.type === token.type && t._open && context.sliceSerialize(t).charCodeAt(0) === marker
    )?.[1];
    if (!opener) return false;
    // `(1+2)*개수 + (3+4)*단가`, `좋아!~~ 진짜!~~네`: here the first marker never was an opening one
    const short = token.end.offset - token.start.offset === 1;
    if ((short || marker === 126) && glued.has(opener)) return false;
    if (!STRAIGHT_QUOTE_RE.test(before)) return true;
    // A straight quote with nothing before it opens a quotation: `"**가**"`
    const beforeQuote = context.sliceSerialize({ start: context.events[0][1].start, end: token.start }).at(-2) ?? "";
    return beforeQuote !== "" && !/[\s\p{Ps}\p{Pi}]/u.test(beforeQuote);
  };

  const construct: Construct = {
    name,
    tokenize(effects, ok, nok) {
      const previous = this.previous;
      const base = original(this);
      if (!base) return nok;
      return base.tokenize.call(
        this,
        effects,
        (code) => {
          const token = this.events[this.events.length - 1][1];
          const before = char(previous);
          const after = char(code);
          if (PHRASE_END_RE.test(before) && !STRAIGHT_QUOTE_RE.test(before)) glued.add(token);
          // A single `~` is far more often a range in Korean (`5%~가격`) than a strikethrough
          if (marker !== 126 || token.end.offset - token.start.offset === 2) {
            if (CJK_LETTER_RE.test(after) && !token._close && endsPhrase(this, token, before)) token._close = true;
            if (CJK_LETTER_RE.test(before) && PHRASE_START_RE.test(after)) token._open = true;
          }
          return ok(code);
        },
        nok
      );
    },
    resolveAll: (events, context) => original(context)?.resolveAll?.(events, context) ?? events,
  };
  return construct;
}

/** remark plugin; goes after remark-gfm so that its strikethrough is there to widen. */
export function remarkKoreanEmphasis(this: unknown) {
  const data = (this as { data(): { micromarkExtensions?: Extension[] } }).data();
  (data.micromarkExtensions ??= []).push({ text: { 42: widen(42, "attention"), 126: widen(126, "strikethrough") } });
}
