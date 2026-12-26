// Makes the design page of the iPhone app from its token files: node scripts/ios-design.mjs <out.html>
// Every value comes from ios/App/Theme.swift and ios/App/Tokens.swift. What a value is for is said here, and a token
// nobody has said anything about stops the run, so that the page cannot fall behind the app.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "../ios/App");
const theme = fs.readFileSync(path.join(app, "Theme.swift"), "utf8");
const tokens = fs.readFileSync(path.join(app, "Tokens.swift"), "utf8");
const part = (name) => tokens.match(new RegExp(`enum ${name} \\{([\\s\\S]*?)\\n\\}`))[1];

const COLORS = {
  paper: ["화면 바탕", null], soft: ["코드, 보조 단추, 거절", null], side1: ["서랍 바탕, 화면보다 한 단 뒤", null], pressed: ["서랍에서 지금 열린 세션", null],
  field: ["입력창 바탕, 화면보다 한 단 앞", null], mine: ["내 글 상자", null], line: ["표와 요청 사이의 선", null],
  ink: ["글, 채운 단추", 4.5], text2: ["보조 글, 도구 사용 줄", 4.5], text3: ["시각, 프로젝트, 빈 입력창의 안내", 4.5], accent: ["답을 기다림, 링크", 4.5], danger: ["오류", 4.5],
};
const SPACES = { page: "화면 끝에서 글까지", float: "화면 끝에서 입력창까지", row: "답 안의 문단 사이", turn: "내 글 위", line: "답의 줄 사이에 더하는 값", touch: "누르는 자리의 가장 작은 크기" };
const RADII = { composer: "입력창", mine: "내 글", button: "단추, 서랍의 줄", code: "코드, 그림" };
const MOVES = {
  composer: ["입력창 펼치기", "누른 자리에서 커지고, 비운 채 떠나면 한 줄로 돌아간다"], send: ["보내기", "쓴 글이 입력창에서 대화의 제자리로 올라간다"],
  swap: ["보내기와 멈추기", "같은 자리에서 서로 바뀐다"], drawer: ["서랍", "손가락이 놓은 곳에서 그 속도로 이어 간다"], ask: ["승인", "답한 요청이 내려가고 다음 요청이 올라온다"],
  unfold: ["도구 사용 펼치기", "누른 줄 바로 아래로 열린다"], still: ["움직임 줄이기", "위의 모든 것이 겹쳐 바뀌는 것으로 줄어든다"],
};
const LETTERS = { title: "요청의 세션 이름", heading: "이 명령을 실행하려고 합니다", answer: "시험은 모두 통과했습니다.", action: "이번만 허용", label: "도구 12번 사용", link: "다시 묻게 하기", meta: "쇼핑몰, 3분 전", command: "git push origin main", code: "const sum = 0;" };
// The sizes iOS gives these styles at its standard setting (Human Interface Guidelines, Typography, Large).
const SYSTEM = { title3: [20, 25], headline: [17, 22], body: [17, 22], subheadline: [15, 20], footnote: [13, 18] };

const say = (list, names, what) => {
  const missing = names.filter((n) => !(n in list)), gone = Object.keys(list).filter((n) => !names.includes(n));
  if (missing.length || gone.length) throw new Error(`${what}: no word about ${missing.join(", ") || "-"}, words about nothing: ${gone.join(", ") || "-"}`);
};
const hex = (v) => `#${v.slice(2)}`;
const colors = Object.fromEntries([...theme.matchAll(/static let (\w+) = color\((0x[0-9A-F]{6}), (0x[0-9A-F]{6})\)/g)].map((m) => [m[1], [hex(m[2]), hex(m[3])]]));
const numbers = (name) => Object.fromEntries([...part(name).matchAll(/static let (\w+): CGFloat = ([\d.]+)/g)].map((m) => [m[1], Number(m[2])]));
const space = numbers("Space"), radius = numbers("Radius");
const moves = Object.fromEntries([...part("Motion").matchAll(/static let (\w+) = Step\(([\d.]+), \.(\w+)\)/g)].map((m) => [m[1], { ms: Math.round(Number(m[2]) * 1000), curve: m[3] }]));
const letters = Object.fromEntries([...part("Letters").matchAll(/static let (\w+) = Font\.(.+)/g)].map((m) => {
  const mono = m[2].includes("monospaced"), style = mono ? m[2].match(/system\(\.(\w+)/)[1] : m[2].match(/^(\w+)/)[1];
  return [m[1], { mono, style, size: SYSTEM[style][0], line: SYSTEM[style][1], weight: /semibold/.test(m[2]) || style === "headline" ? 600 : 400 }];
}));
for (const [list, names, what] of [[COLORS, Object.keys(colors), "colours"], [SPACES, Object.keys(space), "spaces"], [RADII, Object.keys(radius), "corners"], [MOVES, Object.keys(moves), "movements"], [LETTERS, Object.keys(letters), "letters"]]) say(list, names, what);

const light = (h) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const ratio = (name, mode, ground = "paper") => contrast(colors[name][mode], colors[ground][mode]);
const CURVE = { smooth: "cubic-bezier(.3,0,.1,1)", out: "ease-out" };

const swatch = ([name, [day, night]]) => {
  const need = COLORS[name][1];
  const cell = (h, mode) => `<td><i style="background:${h}"></i><code>${h}</code>${need ? `<small class="${ratio(name, mode) < need ? "low" : ""}">${ratio(name, mode).toFixed(1)}:1</small>` : ""}</td>`;
  return `<tr><th>${COLORS[name][0]}<code>${name}</code></th>${cell(day, 0)}${cell(night, 1)}</tr>`;
};
const css = (mode) => Object.entries(colors).map(([n, v]) => `--${n}:${v[mode]};`).join("");
const size = (n) => `font-size:${letters[n].size}px;line-height:${letters[n].line}px;font-weight:${letters[n].weight};${letters[n].mono ? "font-family:ui-monospace,Menlo,monospace;" : ""}`;
const inner = (inset) => radius.composer - inset;
const plus = '<svg viewBox="0 0 20 20"><path d="M10 3.5v13M3.5 10h13"/></svg>', up = '<svg viewBox="0 0 20 20"><path d="M10 16V4.5M5 9l5-5 5 5"/></svg>', stop = '<svg viewBox="0 0 20 20"><rect x="5.5" y="5.5" width="9" height="9" rx="1.5" fill="currentColor"/></svg>';
const field = (o) => `<div class="field ${o.open ? "open" : ""}"><b class="round">${plus}</b><span class="words ${o.text ? "" : "hint"}">${o.text || o.hint || "메시지"}</span>${o.open ? '<span class="model"><b>Claude Opus</b> 보통</span>' : ""}<span class="ends">${o.second ? `<b class="round soft">${stop}</b>` : ""}${o.end ? `<b class="round full">${o.end === "stop" ? stop : up}</b>` : ""}</span></div>`;

const html = `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Bridge 아이폰 앱의 모양과 움직임</title>
<style>
:root{${css(0)}color-scheme:light}@media(prefers-color-scheme:dark){:root:not([data-mode=day]){${css(1)}color-scheme:dark}}:root[data-mode=night]{${css(1)}color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:17px/1.55 -apple-system,"Apple SD Gothic Neo",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
main{padding:28px ${space.page}px 80px;max-width:1120px;margin:auto}h1{font-size:28px;line-height:1.25;margin:0 0 6px}h2{font-size:20px;margin:56px 0 6px}h3{font-size:15px;margin:22px 0 8px;color:var(--text2)}p{margin:0 0 14px;color:var(--text2)}
code{font:13px ui-monospace,Menlo,monospace;color:var(--text3)}table{border-collapse:collapse;width:100%}td,th{text-align:left;font-weight:400;padding:10px 10px 10px 0;border-bottom:1px solid var(--line);vertical-align:top}th code{display:block}td small{display:block;color:var(--text3)}.low{color:var(--danger)!important}
td i{display:block;width:100%;height:30px;border-radius:${radius.code}px;box-shadow:inset 0 0 0 1px #8883;margin-bottom:6px}button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer;text-align:left}
.two{display:grid;gap:18px;align-items:start}@media(min-width:760px){.two{grid-template-columns:1fr 1fr}}.phone{border:1px solid var(--line);border-radius:28px;padding:20px ${space.float}px 14px;overflow:hidden;position:relative}
.field{display:flex;align-items:center;gap:8px;background:var(--field);border-radius:${radius.composer}px;padding:6px;min-height:48px;box-shadow:0 4px 14px #00000017,0 .5px 1px #0000000d;position:relative}:root[data-mode=night] .field{box-shadow:inset 0 0 0 .5px #ffffff17}
.field.open{display:grid;grid-template-columns:auto 1fr auto;row-gap:6px}.field.open .words{grid-column:1/-1;order:-1;padding:8px 12px 0}.words{flex:1;${size("answer")}}.hint{color:var(--text3)}.model{${size("label")}color:var(--text2)}.model b{font-weight:500;color:var(--ink)}.ends{display:flex;gap:8px}
.round{width:${2 * inner(6)}px;height:${2 * inner(6)}px;border-radius:${inner(6)}px;display:grid;place-items:center;flex:none}.round svg{width:20px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.full{background:var(--ink);color:var(--paper)}.soft{background:var(--soft)}.soft svg,.full svg rect{stroke:none}
.mine{margin:${space.turn}px 6px 0 60px;display:flex;justify-content:flex-end}.mine span{background:var(--mine);border-radius:${radius.mine}px;padding:12px 16px;${size("answer")}}.answer{${size("answer")}line-height:${letters.answer.line + space.line}px;margin:${space.row}px 6px 0}.tools{${size("label")}color:var(--text3);margin:18px 6px 0}.tools em{font-style:normal;color:var(--danger)}
.row{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-radius:${radius.button}px}.row.on{background:var(--pressed)}.row small{display:block;${size("meta")}color:var(--text3)}.dot{width:9px;height:9px;border-radius:9px;background:var(--accent)}.dot.news{width:7px;height:7px;background:var(--ink)}.ring{width:13px;height:13px;border-radius:13px;border:1.6px solid var(--text2);border-right-color:transparent}
.act{display:flex;gap:10px;margin-top:12px}.act span{flex:1;min-height:48px;display:grid;place-items:center;border-radius:${radius.button}px;background:var(--soft);${size("action")}}.act .go{background:var(--ink);color:var(--paper)}pre{background:var(--soft);border-radius:${radius.code}px;padding:12px;margin:12px 0 0;${size("command")}white-space:pre-wrap}
.stage{height:132px;position:relative;overflow:hidden;border-bottom:1px solid var(--line)}.stage *{position:absolute}.play{display:block;width:100%;padding:12px 0 22px}.play b{display:block;font-weight:600}.play span{display:block;color:var(--text2);font-size:15px}.play code{display:block}
.not{color:var(--text2)}.not b{color:var(--ink);font-weight:600;display:block}nav{display:flex;gap:18px;margin:14px 0 0}nav button{min-height:${space.touch}px;color:var(--text2)}nav button[aria-pressed=true]{color:var(--ink);font-weight:600}
</style><main>
<h1>Bridge 아이폰 앱의 모양과 움직임</h1><p>대화를 읽고 답하는 앱이다. 화면에서 가장 진한 것은 글이고, 색은 답을 기다리는 곳과 오류에만 쓴다.</p>
<nav><button data-set="day" aria-pressed="false">밝게</button><button data-set="night" aria-pressed="false">어둡게</button></nav>
<h2>색</h2><p>비율은 화면 바탕 위에서 잰 대비이고, 글에 쓰는 색은 4.5:1을 넘긴다.</p><table><tr><th></th><th>밝음</th><th>어두움</th></tr>${Object.entries(colors).map(swatch).join("")}</table>
<h2>글자</h2><p>시스템 글자 크기를 그대로 써서 아이폰 설정을 따라 커진다. 숫자는 기본 설정일 때다.</p><table>${Object.entries(letters).map(([n, l]) => `<tr><td><span style="${size(n)}">${LETTERS[n]}</span></td><td><code>${n}</code><small>${l.size} / ${n === "answer" ? l.line + space.line : l.line}, ${l.weight === 600 ? "굵게" : "보통"}</small></td></tr>`).join("")}</table>
<h2>간격과 모서리</h2><div class="two"><table>${Object.entries(space).map(([n, v]) => `<tr><th>${SPACES[n]}<code>${n}</code></th><td>${v}</td></tr>`).join("")}</table><table>${Object.entries(radius).map(([n, v]) => `<tr><th>${RADII[n]}<code>${n}</code></th><td>${v}</td></tr>`).join("")}</table></div>
<p style="margin-top:14px">안쪽 모서리는 바깥에서 여백을 뺀 값이다. 입력창은 바깥 ${radius.composer}, 여백 6이라 단추는 반지름 ${inner(6)}인 동그라미가 된다.</p>
<h2>입력창</h2><p>쉴 때는 한 줄이고, 누르거나 쓸 것이 있으면 모델이 나타난다. 보낼 것이 없으면 보내기도 없다.</p><div class="two">
${[["쉴 때", { }], ["쓸 때", { open: 1, text: "합계 시험도 하나 더 넣어 주세요.", end: "up" }], ["답이 오는 중", { hint: "하는 일에 덧붙일 말", end: "stop" }], ["답이 오는 중에 이어 쓰기", { open: 1, text: "주문서 화면도 봐 주세요.", second: 1, end: "up" }]].map(([n, o]) => `<div><h3>${n}</h3>${field(o)}</div>`).join("")}</div>
<h2>대화</h2><div class="two"><div class="phone"><div class="mine"><span>고친 곳만 짧게 알려 주세요.</span></div><div class="tools">도구 12번 사용, <em>오류 1번</em></div><div class="answer">우편번호가 바뀔 때만 배송비를 다시 묻습니다. 시험은 모두 통과했고, 실제 결제사 응답은 아직 확인하지 못했습니다.</div></div>
<div class="phone"><div style="padding:0 6px;${size("heading")}">이 명령을 실행하려고 합니다</div><div style="padding:0 6px"><pre>npm test &amp;&amp;
git push origin main</pre><div style="${size("meta")}color:var(--text3);margin-top:8px">~/Projects/shop, feature/coupon 브랜치</div><div class="act"><span>거절</span><span class="go">이번만 허용</span></div></div></div></div>
<p style="margin-top:14px">내 글만 상자에 넣는다. 답은 폭을 다 쓴다. 이어진 명령은 하나마다 줄을 바꿔 뒤에 붙은 것을 놓치지 않게 한다. 허용은 Face ID를 지난 뒤에 나가고, 거절은 바로 나간다.</p>
<h2>세션 줄</h2><div class="phone" style="background:var(--side1)">${[["배송비 계산 시험 고치기", "쇼핑몰, 승인", '<i class="dot"></i>', ""], ["검색 색인 다시 만들기", "쇼핑몰, Bash: node scripts/reindex.js", '<i class="ring"></i>', ""], ["겨울 여행 글 다듬기", "블로그, 방금", '<i class="dot news"></i>', ""], ["쇼핑몰 결제 개편", "쇼핑몰, 3분 전", "", "on"]].map(([t, u, m, c]) => `<div class="row ${c}"><span>${t}<small>${u}</small></span>${m}</div>`).join("")}</div>
<p style="margin-top:14px">상태는 줄 끝의 표시 하나다. 채운 점은 답을 기다림, 도는 고리는 일하는 중, 작은 점은 아직 안 본 답이다.</p>
<h2>움직임</h2><p>칸을 누르면 움직인다. 무엇이 어디서 어디로 갔는지 적을 수 없는 움직임은 넣지 않는다.</p><div class="two">${Object.entries(moves).map(([n, m]) => `<button class="play" data-move="${n}"><div class="stage"></div><b style="margin-top:10px">${MOVES[n][0]}</b><span>${MOVES[n][1]}</span><code>${n}, ${m.ms / 1000}초</code></button>`).join("")}</div>
<h2>진동</h2><table><tr><th>보냄, 거절</th><td>약한 충격</td></tr><tr><th>허용됨</th><td>성공</td></tr><tr><th>승인 요청이 옴</th><td>주의</td></tr><tr><th>보내지 못함</th><td>오류</td></tr><tr><th>서랍이 열리거나 닫히는 쪽으로 정해짐</th><td>고르기</td></tr></table>
<h2>하지 않는 것</h2><div class="two">
<div class="not"><h3>이렇게</h3><b>생각하는 중 12초</b>지금 하는 일과 걸린 시간을 적는다.</div><div class="not"><h3>이렇게 하지 않음</h3><b>생각을 정리하고 있어요</b>무엇을 하는지 알 수 없다.</div>
<div class="not"><b>보낼 것이 없으면 단추가 없다</b></div><div class="not"><b>흐린 단추를 남겨 둔다</b>고장 난 것처럼 보인다.</div>
<div class="not"><b>위를 읽는 동안 "아래에 새 글"만 띄운다</b></div><div class="not"><b>새 글이 올 때마다 아래로 끌어내린다</b>읽던 자리를 잃는다.</div>
<div class="not"><b>답은 받는 대로 고르게 이어진다</b></div><div class="not"><b>화면을 열 때 줄이 하나씩 나타난다</b>이미 있는 것을 기다리게 한다.</div></div>
</main><script>
const M=${JSON.stringify(moves)},C=${JSON.stringify(CURVE)},root=document.documentElement;
document.querySelectorAll("[data-set]").forEach(b=>b.onclick=()=>{root.dataset.mode=b.dataset.set;document.querySelectorAll("[data-set]").forEach(x=>x.setAttribute("aria-pressed",x===b))});
const box=(p,s)=>{const e=document.createElement("div");e.style.cssText=s;p.append(e);return e},go=(e,k,m,o={})=>e.animate(k,{duration:M[m].ms,easing:C[M[m].curve],fill:"both",...o});
const F="background:var(--field);box-shadow:0 4px 14px #0002;border-radius:24px;",T="color:var(--ink);font-size:15px;white-space:nowrap;";
const scenes={
 composer(s,on){const f=box(s,F+"left:4px;right:4px;bottom:10px"),m=box(f,T+"left:52px;bottom:14px;color:var(--text2)");m.textContent="Claude Opus 보통";const t=box(f,T+"color:var(--text3)");t.textContent="메시지";const k=[{height:"48px"},{height:"90px"}],p=[{left:"52px",top:"12px"},{left:"18px",top:"12px"}],o=[{opacity:0},{opacity:1}];for(const[e,a]of[[f,k],[t,p],[m,o]])go(e,on?a:[...a].reverse(),"composer")},
 send(s,on){box(s,F+"left:4px;right:4px;bottom:6px;height:44px");const b=box(s,T+"right:8px;bottom:62px;padding:10px 14px;border-radius:18px;background:var(--mine)");b.textContent="시험도 돌려 주세요.";const w=s.clientWidth-b.offsetWidth-16;if(on)go(b,[{transform:"translate("+-w+"px,54px)"},{transform:"none"}],"send")},
 swap(s,on){for(const[i,x]of["↑","■"].entries()){const b=box(s,"left:calc(50% - 18px);top:44px;width:36px;height:36px;border-radius:18px;background:var(--ink);color:var(--paper);display:grid;place-items:center;");b.innerHTML='<span style="position:static">'+x+"</span>";const show=on===(i===1);go(b.firstChild,show?[{opacity:0,transform:"scale(.7)"},{opacity:1,transform:"none"}]:[{opacity:1},{opacity:0}],"swap");if(!show)b.style.background="none"}},
 drawer(s,on){box(s,"inset:0;background:var(--side1)");const p=box(s,"inset:0;background:var(--paper);box-shadow:0 0 0 1px var(--line)");const t=box(p,T+"left:16px;top:16px");t.textContent="쇼핑몰 결제 개편";const k=[{transform:"none"},{transform:"translateX(72%)"}];go(p,on?k:k.reverse(),"drawer")},
 ask(s,on){for(const i of[0,1]){const c=box(s,"left:4px;right:4px;bottom:12px;height:84px;border-radius:12px;background:var(--soft);");const t=box(c,T+"left:14px;top:12px");t.textContent=(i===+on?"git push origin main":"npm run deploy");go(c,i===0?[{transform:"none",opacity:1},{transform:"translateY(90px)",opacity:0}]:[{transform:"translateY(90px)",opacity:0},{transform:"none",opacity:1}],"ask")}},
 unfold(s,on){const h=box(s,T+"left:0;top:14px;color:var(--text2)");h.textContent="도구 3번 사용";const w=box(s,"left:0;right:0;top:40px;overflow:hidden");["파일 읽기: total.ts","파일 수정: total.ts","Bash: npm test"].forEach((x,i)=>{const e=box(w,"left:0;top:"+i*24+"px;font:13px ui-monospace,Menlo;color:var(--text2)");e.textContent=x});const a=box(s,T+"left:0");a.textContent="우편번호가 바뀔 때만 다시 묻습니다.";const k=[{height:"0"},{height:"74px"}],q=[{top:"44px"},{top:"112px"}];go(w,on?k:k.reverse(),"unfold");go(a,on?q:q.reverse(),"unfold")},
 still(s,on){for(const i of[0,1]){const f=box(s,F+"left:4px;right:4px;bottom:10px;height:"+(i?90:48)+"px");go(f,(i===1)===on?[{opacity:0},{opacity:1}]:[{opacity:1},{opacity:0}],"still")}}};
document.querySelectorAll(".play").forEach(b=>{let on=false;const s=b.querySelector(".stage"),run=()=>{s.replaceChildren();scenes[b.dataset.move](s,on);on=!on};run();s.getAnimations({subtree:true}).forEach(a=>a.finish());b.onclick=run});
</script></html>`;
const out = process.argv[2];
if (!out) throw new Error("where to?");
fs.writeFileSync(out, html);
console.log(out, Object.entries(colors).filter(([n]) => COLORS[n][1]).flatMap(([n]) => [0, 1].filter((m) => ratio(n, m) < 4.5).map((m) => `${n} ${m ? "night" : "day"} ${ratio(n, m).toFixed(2)}`)));
