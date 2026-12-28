// Checks on stored answers that drawing an answer in pieces (src/utils/streamBlocks.ts) gives the same as drawing it whole.
//
//   npx tsx scripts/check-stream-blocks.ts <path to bridge.sqlite> [characters per step, default 97]
//
// Opens the database read-only and prints counts only, never the text.
import { DatabaseSync } from "node:sqlite";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { MARKDOWN_PLUGINS } from "../src/utils/markdownPlugins.js";
import { advanceStreamBlocks, blockTexts, type StreamBlocks } from "../src/utils/streamBlocks.js";

const file = process.argv[2];
if (!file) throw new Error("usage: check-stream-blocks.ts <bridge.sqlite> [characters per step]");
// About four lines at a time is what a 65 ms flush brings.
const step = Math.max(1, Number(process.argv[3]) || 97);

// The pieces, with a line break between them, must give the page of the whole text to the letter. Only the preload
// hint React puts at the very start for each picture is left out.
const html = (text: string) =>
  renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: MARKDOWN_PLUGINS }, text)).replace(
    /<link rel="preload"[^>]*>/g,
    ""
  );

const db = new DatabaseSync(file, { readOnly: true });
const rows = db.prepare("SELECT response FROM turns WHERE role != 'user' AND length(response) > 0").all() as { response: string }[];

let answers = 0;
let pieces = 0;
let whole = 0;
let differentDrawing = 0;
let differentCuts = 0;
const started = Date.now();
for (const { response } of rows) {
  answers++;
  let blocks: StreamBlocks | null = null;
  for (let at = 0; at < response.length; ) {
    at = Math.min(response.length, at + step);
    blocks = advanceStreamBlocks(blocks, response.slice(0, at));
  }
  if (!blocks) continue;
  if (!blocks.splittable) whole++;
  pieces += blocks.starts.length;
  if (blocks.starts.join() !== advanceStreamBlocks(null, response).starts.join()) differentCuts++;
  if (blocks.starts.length > 1 && blockTexts(blocks).map(html).join("\n") !== html(response)) differentDrawing++;
}
console.log(
  JSON.stringify({ answers, pieces, drawnWhole: whole, differentCuts, differentDrawing, seconds: Math.round((Date.now() - started) / 1000) })
);
