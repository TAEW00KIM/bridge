import remarkParse from "remark-parse";
import { unified } from "unified";
import { MARKDOWN_PLUGINS } from "./markdownPlugins";

/**
 * Where an answer that is still being written can be cut into pieces that are drawn on their own.
 *
 * While text streams in, the whole answer used to be parsed again every 65 ms, so a long answer cost more with every
 * line. Cut at the top-level blocks of the markdown, only the last piece changes: the pieces before it keep their text
 * and are not parsed again.
 *
 * The cuts come from the same parser that draws the text, run over the last piece only. A cut is kept only where both
 * sides, parsed on their own, give the very blocks they are in the text as a whole. That is nearly always so, and
 * where it is not ("10." right under an indented code block is a paragraph there and a list on its own) the two
 * blocks stay in one piece.
 */
export interface StreamBlocks {
  text: string;
  /** Where each piece starts; the first is 0 and the last piece runs to the end of the text. */
  starts: number[];
  /**
   * False once a link definition or a footnote turned up. Those reach into other blocks ("[a]" far above becomes a
   * link), so such an answer is drawn in one piece, as before.
   */
  splittable: boolean;
}

interface Node {
  type: string;
  position?: { start: { offset?: number } };
  children?: Node[];
}

const parser = unified().use(remarkParse).use(MARKDOWN_PLUGINS);
const parse = (text: string) => (parser.parse(text) as Node).children ?? [];

function reachesOtherBlocks(node: Node): boolean {
  if (node.type === "definition" || node.type === "footnoteDefinition") return true;
  return node.children?.some(reachesOtherBlocks) ?? false;
}

/** What the blocks are, without where they are. */
const shape = (nodes: Node[]) => JSON.stringify(nodes, (key, value) => (key === "position" ? undefined : value));

/**
 * A piece as it is drawn: without the empty lines that part it from the next piece (at the end of a text they would
 * count as lines of an unclosed code block inside a list), but with the end of its own last line (a last line without
 * one is read differently: "<br>" under a list item would leave the list).
 */
const withoutGap = (piece: string) => piece.replace(/\n(?:[ \t]*\n)+$/, "\n");

const WHOLE = (text: string): StreamBlocks => ({ text, starts: [0], splittable: false });

export function advanceStreamBlocks(prev: StreamBlocks | null, text: string): StreamBlocks {
  if (prev && prev.text === text) return prev;
  // Text that does not continue the earlier text (the saved answer replaced the streamed one) starts over.
  const grown = prev && text.startsWith(prev.text) ? prev : null;
  if (grown && !grown.splittable) return WHOLE(text);

  const starts = grown ? [...grown.starts] : [0];
  const tailStart = starts[starts.length - 1];
  const tail = text.slice(tailStart);
  const nodes = parse(tail);
  if (nodes.some(reachesOtherBlocks)) return WHOLE(text);

  // Cuts inside the tail, each with the block that starts there.
  const cuts: { at: number; node: number }[] = [];
  let from = 0;
  let fromNode = 0;
  for (let i = 1; i < nodes.length; i++) {
    const offset = nodes[i].position?.start.offset;
    if (typeof offset !== "number") continue;
    // A line that is still being written can look like the start of a block and turn out to belong to the block
    // above ("<li" is a tag that ends a paragraph, "<literally" is not): wait for the end of the line.
    if (tail.indexOf("\n", offset) === -1) break;
    // A block starts on a line of its own; the cut goes to the start of that line so that its indent stays with it.
    const at = tail.lastIndexOf("\n", offset - 1) + 1;
    if (at <= from) continue;
    for (;;) {
      // The piece that would end here must read on its own as it reads in the text.
      if (shape(parse(withoutGap(tail.slice(from, at)))) === shape(nodes.slice(fromNode, i))) {
        cuts.push({ at, node: i });
        from = at;
        fromNode = i;
        break;
      }
      // It does not, so the cut it starts at was wrong: join it to the piece before and look again.
      if (cuts.length === 0) break;
      cuts.pop();
      const before = cuts[cuts.length - 1];
      from = before ? before.at : 0;
      fromNode = before ? before.node : 0;
    }
  }
  // So must the piece that stays open. Where it does not, it stays with the piece before it.
  while (cuts.length > 0) {
    const open = cuts[cuts.length - 1];
    if (shape(parse(tail.slice(open.at))) === shape(nodes.slice(open.node))) break;
    cuts.pop();
  }
  for (const cut of cuts) starts.push(tailStart + cut.at);
  return { text, starts, splittable: true };
}

export function blockTexts(blocks: StreamBlocks): string[] {
  const last = blocks.starts.length - 1;
  return blocks.starts.map((start, i) =>
    i === last ? blocks.text.slice(start) : withoutGap(blocks.text.slice(start, blocks.starts[i + 1]))
  );
}
