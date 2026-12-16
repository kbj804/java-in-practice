// 기타 Fig 1: 재고 예약을 Redis 에서 MySQL 로 옮긴 사례. 장면 다섯, 장면마다 카드 둘(전 · 후)이 같은 시계로 움직인다.
// node build.mjs → index.html, index-light.html  (?s=rows 처럼 장면을 연다. ?check 는 글자 넘침 · 겹침 검사)
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { controls, playerScript, writePages } from "../../../spring/figures/page.mjs";
import { SCENES, STAGE_SECONDS, timeline } from "./model.mjs";

const dir = dirname(fileURLToPath(import.meta.url));

// ── 모델 검사: 없는 id 를 쓰지 않는지, 마지막 상태가 결과 칸의 숫자와 같은지 ──
const count = (card, prefix, kinds) => Object.entries(timeline(card).at(-1)).filter(([id, v]) => new RegExp(`^${prefix}\\d+$`).test(id) && kinds.includes(v[1])).length;
const expect = (name, got, want) => { if (String(got) !== String(want)) throw new Error(`${name}: ${got} != ${want}`); };
for (const [scn, S] of Object.entries(SCENES)) for (const c of S.cards) {
  const ids = new Set([...(c.chips ?? []), ...(c.cells ?? [])].map((e) => e.id));
  for (const st of [{ set: c.init }, ...c.stages]) {
    for (const id of Object.keys(st.set)) if (!ids.has(id)) throw new Error(`${scn}/${c.key}: 없는 칸 ${id}`);
    for (const id of Object.keys(st.on ?? {})) if (!c.arrows[id]) throw new Error(`${scn}/${c.key}: 없는 화살표 ${id}`);
  }
}
const res = (scn, i, row) => parseInt(SCENES[scn].cards[i].result[row][1].replace(/,/g, ""), 10);
const last = (scn, i, id) => parseInt(timeline(SCENES[scn].cards[i]).at(-1)[id][0].replace(/,/g, ""), 10);
for (const i of [0, 1]) {
  expect("atomic 원장", res("atomic", i, 0), last("atomic", i, "ledger"));
  expect("atomic 예약", res("atomic", i, 1), last("atomic", i, "resv"));
  expect("atomic 팔 수 있는 수", res("atomic", i, 2), last("atomic", i, "ledger") - last("atomic", i, "resv"));
  expect("refill 풀", res("refill", i, 0), last("refill", i, "pool"));
  expect("conn 줄", res("conn", i, 1), count(SCENES.conn.cards[i], "w", ["bad"]));
}
expect("rows 이전", res("rows", 0, 2), last("rows", 0, "row"));
expect("rows 이후", res("rows", 1, 2), count(SCENES.rows.cards[1], "u", ["ok"]));
expect("locks 이전", res("locks", 0, 1), count(SCENES.locks.cards[0], "[sc]", ["run"]));
expect("locks 이후", res("locks", 1, 1), count(SCENES.locks.cards[1], "c", ["run"]));

const CARDS = Object.entries(SCENES).flatMap(([scn, S]) => S.cards.map((c) => ({ scn, c, id: `${scn}-${c.key}` })));
const SECONDS = Math.max(...CARDS.map(({ c }) => c.stages.length)) * STAGE_SECONDS;
const DATA = {
  sec: STAGE_SECONDS,
  leads: Object.fromEntries(Object.entries(SCENES).map(([k, s]) => [k, s.lead])),
  cards: Object.fromEntries(CARDS.map(({ c, id }) => [id, { states: timeline(c), titles: c.stages.map((s) => s.title), on: c.stages.map((s) => s.on ?? {}) }])),
};

function figureSvg({ c }) {
  const boxes = c.boxes.map(([t, x, y, w, h]) => `<rect class="box" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/><text class="t-title" x="${x + 12}" y="${y + 19}">${t}</text>`);
  const arrows = Object.entries(c.arrows).map(([id, d]) => `<path class="arrow" data-arrow="${id}" d="${d}"/>`);
  const chips = (c.chips ?? []).map((e) => `<rect class="chip" data-el="${e.id}" x="${e.x}" y="${e.y}" width="${e.w}" height="${e.h}" rx="6"/><text class="t-mute" x="${e.x + 10}" y="${e.y + e.h / 2 - 5}">${e.label}</text><text class="t-val" data-val="${e.id}" x="${e.x + 10}" y="${e.y + e.h / 2 + 12}"></text>`);
  const cells = (c.cells ?? []).map((e) => `<rect class="chip" data-el="${e.id}" x="${e.x}" y="${e.y}" width="${e.w}" height="${e.h}" rx="5"/><text class="t-val" text-anchor="middle" data-val="${e.id}" x="${e.x + e.w / 2}" y="${e.y + e.h / 2 + 4}"></text>`);
  const notes = (c.notes ?? []).map(([t, x, y]) => `<text class="t-note" x="${x}" y="${y}">${t}</text>`);
  return `<svg viewBox="0 0 540 228" role="img" aria-label="${c.name}: ${c.sub}">${[...boxes, ...arrows, ...chips, ...cells, ...notes].join("\n")}</svg>`;
}

const card = (x) => `<section class="card" data-card="${x.id}" data-scene="${x.scn}" hidden>
<div class="head"><b><em class="${x.c.key}">${x.c.tag}</em>${x.c.name}</b></div>
<div class="cls">${x.c.sub}</div>
<div class="scroll">${figureSvg(x)}</div>
<p class="now" data-now></p>
<ol class="steps">${x.c.stages.map((s) => `<li>${s.title}</li>`).join("")}</ol>
<div class="stats">${x.c.result.map(([k, v, kind]) => `<div class="stat"><small>${k}</small><b class="${kind ? "k-" + kind : ""}">${v}</b></div>`).join("")}</div>
</section>`;

const css = `
[hidden]{display:none!important}
.figs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
@media (max-width:900px){.figs{grid-template-columns:minmax(0,1fr)}}
.scroll svg{min-width:440px}
.head em{font-style:normal;font-size:12px;border-radius:6px;padding:2px 8px;margin-right:8px;vertical-align:1px}
.head em.before{background:var(--failbg);color:var(--fail)}.head em.after{background:var(--connbg);color:var(--conn)}
.cls{color:var(--mute);font-size:12.5px;margin:2px 0 8px;overflow-wrap:anywhere}
.scn{display:flex;gap:8px;flex-wrap:wrap}
.scn button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:8px;padding:6px 12px;cursor:pointer}
.scn button[aria-pressed="true"]{border-color:var(--ink);font-weight:600}
.scn-lead{font-size:14.5px;margin:10px 0 0}
.t-val{font-size:12.5px;font-weight:700}.t-note{font-size:12.5px;fill:var(--mute)}
.chip{fill:var(--card);stroke:var(--line)}
.chip.k-run{fill:var(--runbg);stroke:var(--run)}.chip.k-ok{fill:var(--connbg);stroke:var(--conn)}.chip.k-hold{fill:var(--holdbg);stroke:var(--hold)}.chip.k-bad{fill:var(--failbg);stroke:var(--fail)}
.t-val.k-run{fill:var(--run)}.t-val.k-ok{fill:var(--conn)}.t-val.k-hold{fill:var(--hold)}.t-val.k-bad{fill:var(--fail)}.t-val.k-none{fill:var(--mute);font-weight:400}
.arrow{fill:none;stroke:var(--line);stroke-width:1.4}
.arrow.k-run{stroke:var(--run);stroke-width:2.2;stroke-dasharray:4 4;animation:flow .6s linear infinite}
.arrow.k-wait{stroke:var(--hold);stroke-width:2;stroke-dasharray:2 5}
.arrow.k-bad{stroke:var(--fail);stroke-width:2.4}
@media (prefers-reduced-motion:reduce){.arrow.k-run{animation:none}}
.now{min-height:1.6em;font-weight:600;margin:8px 0 4px!important}
.steps{margin:0 0 8px;padding-left:20px;font-size:13px;color:var(--mute)}
.steps li.done{color:var(--ink)}.steps li.cur{color:var(--run);font-weight:600}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin:6px 0 4px;visibility:hidden}.stats.show{visibility:visible}
.stat{border:1px solid var(--line);border-radius:8px;padding:4px 8px}.stat small{display:block;color:var(--mute);font-size:11.5px}.stat b{font-size:14.5px}
.stat b.k-ok{color:var(--conn)}.stat b.k-bad{color:var(--fail)}
`;

const LIVE = `
const D = ${JSON.stringify(DATA)};
const params = new URLSearchParams(location.search);
let scn = D.leads[params.get("s")] ? params.get("s") : "atomic";
const buttons = [...document.querySelectorAll("[data-scn-btn]")];
const cards = [...document.querySelectorAll("[data-card]")].map((root) => {
  const C = D.cards[root.dataset.card], items = [...root.querySelectorAll(".steps li")];
  const map = (name) => Object.fromEntries([...root.querySelectorAll("[data-" + name + "]")].map((e) => [e.dataset[name], e]));
  const els = map("el"), vals = map("val"), arrows = map("arrow"), now = root.querySelector("[data-now]"), stats = root.querySelector(".stats");
  return { root, C, draw(t) {
    const n = C.titles.length, k = Math.min(n - 1, Math.floor(t / D.sec + 1e-6)), s = C.states[k];
    for (const id in els) { const v = s[id] || ["", "none"]; els[id].setAttribute("class", "chip k-" + v[1]); vals[id].textContent = v[0]; vals[id].setAttribute("class", "t-val k-" + v[1]); }
    for (const id in arrows) arrows[id].setAttribute("class", "arrow" + (C.on[k][id] ? " k-" + C.on[k][id] : ""));
    now.textContent = (k + 1) + ". " + C.titles[k];
    items.forEach((li, i) => li.className = i < k ? "done" : i === k ? "cur" : "");
    stats.classList.toggle("show", k === n - 1);
  } };
});
window.draw = (t) => cards.forEach((c) => { if (!c.root.hidden) c.draw(t); });
function show() {
  cards.forEach((c) => c.root.hidden = c.root.dataset.scene !== scn);
  buttons.forEach((b) => b.setAttribute("aria-pressed", b.dataset.scnBtn === scn));
  document.querySelector("[data-scn-lead]").textContent = D.leads[scn];
}
buttons.forEach((b) => b.addEventListener("click", () => {
  scn = b.dataset.scnBtn; show();
  const slider = document.querySelector("[data-time]"); slider.value = 0; slider.dispatchEvent(new Event("input"));
  document.querySelector("[data-play]").click();
}));
show();
// ?check: 모든 장면 · 모든 단계에서 글자가 상자 밖으로 나가거나 겹치면 알린다.
if (params.has("check")) {
  let problems = 0; const keep = scn;
  for (const key of Object.keys(D.leads)) {
    scn = key; show();
    for (const c of cards.filter((c) => !c.root.hidden)) for (let k = 0; k < c.C.titles.length; k++) {
      c.draw(k * D.sec + 0.01);
      const rects = [...c.root.querySelectorAll("svg rect")].map((r) => r.getBBox());
      const texts = [...c.root.querySelectorAll("svg text")].filter((t) => t.textContent).map((t) => ({ s: t.textContent, note: t.classList.contains("t-note"), b: t.getBBox() }));
      const bad = (why, s) => { problems++; console.error(why, c.root.dataset.card, k + 1, s); };
      texts.forEach(({ s, b, note }, i) => {
        const own = rects.filter((r) => b.x + 1 >= r.x && b.x + 1 <= r.x + r.width && b.y + b.height / 2 >= r.y && b.y + b.height / 2 <= r.y + r.height).sort((p, q) => p.width * p.height - q.width * q.height)[0];
        if (!note && (!own || b.x + b.width > own.x + own.width - 2)) bad("넘침", s);
        texts.slice(i + 1).forEach((o) => { if (b.x < o.b.x + o.b.width && o.b.x < b.x + b.width && b.y < o.b.y + o.b.height - 2 && o.b.y < b.y + b.height - 2) bad("겹침", s + " / " + o.s); });
      });
    }
  }
  scn = keep; show();
  document.documentElement.dataset.problems = problems;
  console.warn("check done, problems: " + problems);
}
`;

writePages(dir, {
  title: "재고 예약: Redis 에서 MySQL 로",
  css,
  body: `<h1>기타 Fig 1 · 재고 예약을 Redis 에서 MySQL 로 옮긴 이유와 방법</h1>
<p class="lead">Shopify 가 공개한 사례를 다섯 장면으로 나눴습니다. 왼쪽이 바꾸기 전, 오른쪽이 바꾼 뒤입니다. 장면 2~5 의 왼쪽은 Redis 가 아니라 MySQL 로 옮기며 부딪힌 문제입니다.</p>
<div class="scn">${Object.entries(SCENES).map(([k, s]) => `<button data-scn-btn="${k}">${s.label}</button>`).join("")}</div>
<p class="scn-lead" data-scn-lead></p>
${controls([0.5, 1, 2], 1)}
<div class="figs">
${CARDS.map(card).join("\n")}
</div>
<ul class="legend">
<li><i style="background:var(--runbg);border-color:var(--run);border-radius:3px"></i>지금 일하는 중 · 잠금</li>
<li><i style="background:var(--connbg);border-color:var(--conn);border-radius:3px"></i>정상 · 끝남</li>
<li><i style="background:var(--holdbg);border-color:var(--hold);border-radius:3px"></i>잡아 둠 · 대기</li>
<li><i style="background:var(--failbg);border-color:var(--fail);border-radius:3px"></i>문제 · 막힘</li>
</ul>
<p class="cap">재고 10개, 커넥션 10개, 결제 A~D 는 설명용 예시입니다. 풀 상한 1,000행, 읽기 50% · 트랜잭션 33% 감소, CPU 50% · 16% 아래는 원문의 숫자입니다. 장면 3 왼쪽의 "서로 기다림" 순서는 원문의 설명(갭 잠금이 INSERT 를 막고 데드락이 날 수 있다)을 풀어 그린 것입니다. 스페이스로 재생/멈춤, ← →로 한 단계씩 옮깁니다. 원문: <a href="https://shopify.engineering/scaling-inventory-reservations" style="color:var(--run)">Shopify Engineering</a></p>
<script>${LIVE}${playerScript({ seconds: SECONDS, speed: 1, stillAt: SECONDS - 0.2, step: STAGE_SECONDS })}</script>`,
});
console.log("ok", CARDS.length, "cards");
