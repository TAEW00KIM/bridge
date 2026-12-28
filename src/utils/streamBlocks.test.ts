import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { MARKDOWN_PLUGINS } from "./markdownPlugins.js";
import { advanceStreamBlocks, blockTexts, type StreamBlocks } from "./streamBlocks.js";

// The pieces, with a line break between them, must give the page of the whole text to the letter. Only the preload
// hint React puts at the very start for each picture is left out.
const html = (text: string) =>
  renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: MARKDOWN_PLUGINS }, text)).replace(
    /<link rel="preload"[^>]*>/g,
    ""
  );

/** The text arrives in pieces of changing size, as it does from the CLI. */
function stream(text: string, seed = 7): StreamBlocks[] {
  const steps: StreamBlocks[] = [];
  let blocks: StreamBlocks | null = null;
  let at = 0;
  let n = seed;
  while (at < text.length) {
    n = (n * 1103515245 + 12345) & 0x7fffffff;
    at = Math.min(text.length, at + 1 + (n % 23));
    blocks = advanceStreamBlocks(blocks, text.slice(0, at));
    steps.push(blocks);
  }
  return steps;
}

const FENCE = "```";
const SAMPLES: Record<string, string> = {
  paragraphs: "첫 문단입니다.\n둘째 줄.\n\n둘째 문단 **굵게** 그리고 `코드`.\n\n셋째 문단.",
  headings: "# 제목\n\n본문\n\n## 둘째\n본문 바로 아래\n\n밑줄 제목\n===\n\n끝",
  tightList: "앞 문단\n\n- 하나\n- 둘\n  - 안쪽\n- 셋\n\n뒤 문단",
  looseList: "- 하나\n\n- 둘\n\n  둘의 둘째 문단\n\n- 셋\n\n뒤 문단\n\n1. 가\n\n2. 나",
  listThenOtherMarker: "- a\n- b\n\n* c\n* d\n\n1. e\n1. f",
  fence: `앞\n\n${FENCE}ts\nconst a = 1;\n\nconst b = 2;\n${FENCE}\n\n뒤`,
  fenceInList: `- 항목\n\n  ${FENCE}js\n  let a;\n\n  let b;\n  ${FENCE}\n\n- 다음\n\n${FENCE}\n맨 바깥\n\n코드\n${FENCE}\n\n끝`,
  fenceOnMarkerLine: `- ${FENCE}js\n  let a;\n\n  let b;\n\n밖으로 나온 글\n\n${FENCE}\n바깥 코드\n\n둘째 줄\n${FENCE}\n\n끝`,
  longerFence: `${FENCE}${FENCE.slice(0, 1)}md\n${FENCE}\n안쪽 울타리\n\n${FENCE}\n${FENCE}${FENCE.slice(0, 1)}\n\n끝`,
  tildeFence: "~~~\n코드\n\n```\n아직 코드\n~~~\n\n끝",
  unclosedFence: `앞\n\n${FENCE}\n닫히지 않은\n\n코드`,
  indentedCode: "문단\n\n    들여쓴 코드\n\n    둘째 줄\n\n문단",
  table: "| 이름 | 값 |\n|---|---|\n| 가 | 1 |\n| 나 | 2 |\n\n표 아래 문단\n\n| a |\n|---|\n| b |",
  quote: "> 인용 하나\n> 이어짐\n\n> 인용 둘\n\n> - 인용 안 목록\n>\n> 인용 안 문단\n\n끝",
  breaks: "위\n\n---\n\n아래\n\n***\n\n끝",
  htmlBlock: "<div>\n안쪽\n</div>\n\n문단\n\n<pre>\n빈 줄을\n\n넘는 블록\n</pre>\n\n끝\n\n<!-- 주석\n\n이어짐 -->\n\n진짜 끝",
  emphasisAcrossLines: "**굵게 시작\n같은 문단에서 끝**\n\n~~지움~~ 그리고 **\"가\"**라고 했다.\n\n끝",
  mixed: `## 결과\n\n1. 첫째\n   - 안쪽 \`코드\`\n2. 둘째\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n${FENCE}sh\nnpm test\n${FENCE}\n\n> 주의\n\n끝.`,
};

describe("advanceStreamBlocks", () => {
  for (const [name, text] of Object.entries(SAMPLES)) {
    it(`draws the same as the whole text: ${name}`, () => {
      for (const seed of [7, 11, 29]) {
        for (const step of stream(text, seed)) {
          assert.equal(blockTexts(step).map(html).join("\n"), html(step.text), JSON.stringify(step.text));
          // Cut along the way or cut at once: the same places.
          assert.deepEqual(step.starts, advanceStreamBlocks(null, step.text).starts, JSON.stringify(step.text));
        }
      }
    });
  }

  it("keeps the pieces before the last one as they were", () => {
    const steps = stream(SAMPLES.mixed);
    for (let i = 1; i < steps.length; i++) {
      const before = blockTexts(steps[i - 1]).slice(0, -1);
      assert.deepEqual(blockTexts(steps[i]).slice(0, before.length), before);
    }
    assert.ok(steps[steps.length - 1].starts.length >= 5);
  });

  it("does not cut at a line that is still being written", () => {
    // "<li" alone ends the list item above; the whole line does not.
    const text = "1. 목록의 문단\n<literally not a tag>\n   - 안쪽 항목\n\n끝";
    let blocks: StreamBlocks | null = null;
    for (const at of [text.indexOf("<li") + 3, text.indexOf("\n   - "), text.length]) {
      blocks = advanceStreamBlocks(blocks, text.slice(0, at));
      assert.deepEqual(blocks.starts, advanceStreamBlocks(null, text.slice(0, at)).starts);
    }
    assert.equal(blockTexts(blocks!).map(html).join("\n"), html(text));
    assert.deepEqual(advanceStreamBlocks(null, "가\n\n나").starts, [0]);
    assert.deepEqual(advanceStreamBlocks(null, "가\n\n나\n").starts, [0, 3]);
  });

  it("keeps two blocks in one piece where one of them reads differently on its own", () => {
    // Right under an indented code block "10." is a paragraph; at the start of a text it is a list.
    const text = "\t들여쓴 코드\n10. 열 번째\n10. 또 열 번째\n\n끝\n";
    const blocks = stream(text).pop()!;
    assert.deepEqual(blockTexts(blocks), ["\t들여쓴 코드\n10. 열 번째\n10. 또 열 번째\n", "끝\n"]);
    assert.match(html(text), /<p>10\. 열 번째/);
    // "<br>" under a list item belongs to the item only while its line has an end.
    const list = "- 항목\n<br>\n```\n코드\n```\n";
    assert.equal(blockTexts(stream(list).pop()!).map(html).join("\n"), html(list));
  });

  it("draws the same as the whole text for blocks thrown together at random", () => {
    const fence = "```";
    const parts = [
      "문단 한 줄\n", "문단 **굵게** `코드`\n이어지는 줄\n", "\n", "\n\n", "# 제목\n", "제목 밑줄\n===\n", "밑줄 둘\n---\n", "---\n",
      "- 항목\n", "- 항목 둘\n  이어짐\n", "  - 안쪽 항목\n", "* 별 항목\n", "1. 번호\n", "10. 열 번째\n", "2) 괄호 번호\n", "-\n", "   들여쓴 이어짐\n",
      "    네 칸 들여쓰기\n", "\t탭 들여쓰기\n", `${fence}\n코드\n${fence}\n`, `${fence}ts\nconst a = 1;\n\nconst b = 2;\n${fence}\n`, `${fence}\n닫히지 않음\n`,
      `  ${fence}\n  안쪽 코드\n  ${fence}\n`, `- ${fence}\n  목록 코드\n`, "~~~\n물결\n~~~\n", `${fence}\n`, "> 인용\n", "> 인용 둘\n> 이어짐\n", "> - 인용 목록\n",
      "게으른 이어짐\n", ">\n", "> ```\n> 인용 코드\n", "| a | b |\n|---|---|\n| 1 | 2 |\n", "| 혼자 |\n", "|---|\n", "<div>\n", "</div>\n",
      "<details>\n<summary>요약</summary>\n", "<!-- 주석\n", "-->\n", "<pre>\n", "</pre>\n", "<li", "<literally 태그 아님>\n", "<br>\n", "<script>\n", "</script>\n",
      "<?php\n", "?>\n", "- [ ] 할 일\n", "~~지움~~\n", "![그림](/a.png)\n", "[링크](https://example.com)\n", "\\# 이스케이프\n", "    ", "  \n", "===\n", "#\n",
    ];
    let seed = 12345;
    const pick = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let doc = 0; doc < 400; doc++) {
      let text = "";
      for (let i = 2 + pick(14); i > 0; i--) text += parts[pick(parts.length)];
      let blocks: StreamBlocks | null = null;
      for (let at = 0; at < text.length; ) {
        at = Math.min(text.length, at + 1 + pick(17));
        const soFar = text.slice(0, at);
        blocks = advanceStreamBlocks(blocks, soFar);
        assert.deepEqual(blocks.starts, advanceStreamBlocks(null, soFar).starts, JSON.stringify(soFar));
        assert.equal(blockTexts(blocks).map(html).join("\n"), html(soFar), JSON.stringify(soFar));
      }
    }
  });

  it("returns the same object for the same text", () => {
    const a = advanceStreamBlocks(null, "가\n\n나");
    assert.equal(advanceStreamBlocks(a, "가\n\n나"), a);
  });

  it("draws in one piece once a link definition turns up, and stays so", () => {
    const text = "[문서] 를 보세요.\n\n둘째 문단\n\n[문서]: https://example.com\n\n셋째";
    const steps = stream(text);
    const last = steps[steps.length - 1];
    assert.deepEqual(last.starts, [0]);
    assert.equal(last.splittable, false);
    assert.ok(steps.some((s) => s.starts.length > 1));
    assert.match(html(text), /<a href="https:\/\/example.com">문서<\/a>/);
    assert.equal(blockTexts(last).map(html).join("\n"), html(text));
  });

  it("draws in one piece for a footnote", () => {
    const last = stream("본문[^1]\n\n둘째\n\n[^1]: 각주").pop()!;
    assert.deepEqual(last.starts, [0]);
  });

  it("finds a definition inside a quote", () => {
    assert.equal(advanceStreamBlocks(null, "가\n\n> [a]: /b\n\n나").splittable, false);
  });

  it("starts over when the text is replaced", () => {
    const streamed = advanceStreamBlocks(null, "가\n\n나\n\n다");
    const replaced = advanceStreamBlocks(streamed, "가\n\n전혀 다른 글\n");
    assert.deepEqual(replaced.starts, [0, 3]);
    const whole = advanceStreamBlocks(null, "[a]\n\n[a]: /b");
    assert.equal(advanceStreamBlocks(whole, "가\n\n나").splittable, true);
  });

  it("handles empty text", () => {
    assert.deepEqual(advanceStreamBlocks(null, "").starts, [0]);
    assert.deepEqual(blockTexts(advanceStreamBlocks(null, "")), [""]);
  });
});
