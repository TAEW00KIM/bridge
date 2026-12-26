import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MARKDOWN_PLUGINS } from "./markdownPlugins";

const html = (text: string, plugins = MARKDOWN_PLUGINS) =>
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: plugins }, text));
const before = (text: string) => html(text, [remarkGfm] as typeof MARKDOWN_PLUGINS);

describe("remarkKoreanEmphasis", () => {
  it("closes after punctuation when a particle follows", () => {
    for (const inner of ['"외교"', "“외교”", "‘외교’", "'외교'", "시각(일각)", "[외교]", "<외교>", "〈외교〉", "「외교」", "끝.", "왜?", "와!", "30%", "`a.ts`", "등…"]) {
      for (const [mark, tag] of [["**", "strong"], ["*", "em"], ["~~", "del"]]) {
        const out = html(`앞 ${mark}${inner}${mark}라고 봅니다`);
        assert.match(out, new RegExp(`^<p>앞 <${tag}>.+</${tag}>라고 봅니다</p>$`), `${mark}${inner}`);
      }
    }
    assert.equal(html('***"가"***라고'), "<p><em><strong>&quot;가&quot;</strong></em>라고</p>");
  });

  it("opens before punctuation when it is attached to a word", () => {
    assert.equal(html('이것은**"가"**입니다'), "<p>이것은<strong>&quot;가&quot;</strong>입니다</p>");
    assert.equal(html("이것은~~(가)~~입니다"), "<p>이것은<del>(가)</del>입니다</p>");
  });

  it("works several times in a line, across lines, in lists and in tables", () => {
    assert.equal(html('**"가"**와 **"나"**를'), "<p><strong>&quot;가&quot;</strong>와 <strong>&quot;나&quot;</strong>를</p>");
    assert.equal(html('**"가\n나"**를'), "<p><strong>&quot;가\n나&quot;</strong>를</p>");
    assert.match(html('- **"가"**는'), /<li><strong>&quot;가&quot;<\/strong>는<\/li>/);
    assert.match(html('| a |\n|---|\n| **(가)**는 |'), /<td><strong>\(가\)<\/strong>는<\/td>/);
  });

  it("keeps brackets around bold text apart from it", () => {
    for (const s of ["**가** (**나**)는", "**가**(나)**다**", '"**가**"라고 "**나**"라고', "(**가**)와 (**나**)를", "**가**, **나**를"]) assert.equal(html(s), before(s), s);
  });

  it("does not take footnote stars, products, drawn-out words or an opening quote for the end of a phrase", () => {
    for (const s of [
      "이름*, 이메일*", "항목**, 비고**", "이름*: 필수, 이메일*: 선택", "안녕~~, 잘가~~", "좋아~~! 진짜~~!", "좋아!~~ 진짜!~~네",
      "(100+20)*개수 + (30+40)*단가", "src/*한글과 lib/*영문", "src/**한글과 docs/**영문", "<*가, <*나", "가*>, 나*>",
      '***앞 "*가*" 뒤***', "***앞 <*가*> 뒤***", '**앞 "**가',
    ]) assert.equal(html(s), before(s), s);
  });

  it("leaves an unfinished answer as it was", () => {
    for (const s of ['한마디로 **"외교', '한마디로 **"외교"', '한마디로 **"외교"*', "**"]) assert.equal(html(s), before(s), s);
  });

  it("does not touch code, addresses, escapes, ranges, products or English", () => {
    for (const s of [
      '`**"가"**라고`', '```\n**"가"**라고\n```', '    **"가"**라고', '[x](https://a.dev/**"가"**라고)', "<https://a.dev/(**가)**나>", '\\*\\*"가"\\*\\*라고',
      "2 * 3 * 4", "a**b**c", "a*b*c", "*.ts와 *.js를", "5%~가격, 7%~나이", "10~20%와 30%~40%로", "snake_case_(가)_나",
      'He said **"no"**and left', 'word**"no"** left', "**bold** and *em*, ~~gone~~.", "***both***", "* item\n* **b**: c",
    ]) assert.equal(html(s), before(s), s);
  });
});
