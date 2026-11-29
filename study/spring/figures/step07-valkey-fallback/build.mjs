// 7단계 그림: 이웃 앱 → api pod A(① 써킷브레이커 · ② 벌크헤드 · ③ Caffeine · 글 쓰기 · 무효화 리스너) → Valkey · PostgreSQL,
// 그리고 outbox → RabbitMQ → pod A · pod B 의 리스너. 영역마다 상자를 나누고, 단계마다 오간 요청을 화살표와 요청 기록으로 보인다.
// 오른쪽 아래는 그 단계까지의 숫자, 맨 아래(Valkey 가 멈춘 장면만)는 시간축이다.
// 숫자는 실험(ValkeyFallbackExperimentTest) 그대로이고, 모델의 마지막 상태가 TEST 와 다르면 빌드가 멈춘다.
// node build.mjs → index.html, index-light.html  (?s=broadcast, ?s=reconnect 로 다른 장면을 연다. ?check 는 글자 넘침 · 겹침 검사)
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { controls, playerScript, writePages } from "../page.mjs";
import { FLOWS, NODES, SCENARIOS, STAGE_SECONDS, TEST, timeline } from "./model.mjs";

const dir = dirname(fileURLToPath(import.meta.url));

// ── 모델 검사 ──
const ROWS = ["a1", "a2", "a3", "aw", "aq", "bv", "b3", "bq"];
for (const [scn, S] of Object.entries(SCENARIOS))
  for (const [way, w] of Object.entries(S.ways)) {
    const where = `${scn}/${way}`, states = timeline(w.stages), end = states.at(-1);
    for (const st of w.stages) {
      for (const fl of st.flows) {
        if (!FLOWS[fl.id]) throw new Error(`${where}: unknown flow ${fl.id}`);
        for (const node of FLOWS[fl.id]) if ((S.off ?? []).includes(node)) throw new Error(`${where}: 안 쓰는 줄 ${node} 로 화살표 ${fl.id}`);
      }
      if (st.flows.length + (st.note ? 1 : 0) > 5) throw new Error(`${where}: 요청 기록은 5줄까지`);
    }
    for (const r of S.off ?? []) if (r !== "mq" && !ROWS.includes(r)) throw new Error(`${where}: 없는 줄 ${r}`);
    for (const [lane, from, to] of w.segs) {
      if (!S.tl[lane]) throw new Error(`${where}: 시간축에 없는 줄 ${lane}`);
      if (from > to || to > S.axis.max) throw new Error(`${where}: 시간축 범위 밖 ${lane} ${from}~${to}`);
    }
    const rows = w.mqRows ?? S.mqRows ?? [];
    for (const st of states) for (const q of Object.keys(st.mq)) if (!rows.some(([name]) => name === q)) throw new Error(`${where}: RabbitMQ 상자에 없는 큐 ${q}`);
    if (end.nums.length > 4) throw new Error(`${where}: 숫자는 4줄까지`);
    if (end.feedConn !== 0 || end.writeConn !== 0 || end.queue !== 0) throw new Error(`${where}: 끝났는데 커넥션을 쥐고 있음`);
    if (end.door !== null && end.door !== 0) throw new Error(`${where}: 끝났는데 벌크헤드 자리를 쥐고 있음`);
    for (const st of states) {
      if (st.door !== null && st.feedConn > 7) throw new Error(`${where}: 벌크헤드가 있는데 피드가 커넥션 ${st.feedConn}개`);
      if (st.feedConn + st.writeConn > 10) throw new Error(`${where}: 커넥션 10개를 넘음`);
    }
    // 마지막 숫자 상자와 결과 칸이 실험 값과 같은지
    const shown = [...end.nums.map((x) => x[1]), ...w.result.map((x) => x[1])].join(" | ");
    const want = {
      "outage/none": [String(TEST.none.feedFail.toLocaleString()), `${TEST.none.writeOk} · ${TEST.none.writeFail}`],
      "outage/noDoor": [`${TEST.noDoor.writeOk} · ${TEST.noDoor.writeFail}`, String(TEST.noDoor.db), String(TEST.noDoor.feedFail)],
      "outage/full": [`${TEST.full.db} · ${TEST.full.local.toLocaleString()}`, `${TEST.full.writeOk} · ${TEST.full.writeFail}`],
      "broadcast/shared": [`${TEST.shared.left}개`], "broadcast/broadcast": [`${TEST.broadcast.left}개`],
    }[where] ?? [];
    for (const v of want) if (!shown.includes(v)) throw new Error(`${where}: 실험 값 ${v} 가 그림에 없음 (${shown})`);
    if (scn === "broadcast") {
      const left = [end.aLocal, end.bLocal].filter((l) => l?.includes("3")).length;
      if (left !== w.check.left) throw new Error(`${where}: #3 이 남은 pod ${left} != 실험 ${w.check.left}`);
    }
  }

const maxStages = Math.max(...Object.values(SCENARIOS).flatMap((s) => Object.values(s.ways).map((w) => w.stages.length)));
const SECONDS = maxStages * STAGE_SECONDS + 0.4;

const CARDS = Object.entries(SCENARIOS).flatMap(([scn, s]) => Object.keys(s.ways).map((way) => ({ scn, way, id: `${scn}-${way}` })));
const DATA = {
  stageSeconds: STAGE_SECONDS, nodes: NODES, flows: FLOWS,
  scn: Object.fromEntries(Object.entries(SCENARIOS).map(([k, s]) => [k, { lead: s.lead }])),
  cards: Object.fromEntries(CARDS.map(({ scn, way, id }) => {
    const S = SCENARIOS[scn], w = S.ways[way], states = timeline(w.stages);
    return [id, {
      lanes: S.lanes, off: S.off ?? [], axis: S.axis, tl: Object.keys(S.tl), segs: w.segs, result: w.result,
      mqRows: (w.mqRows ?? S.mqRows ?? []).map(([name]) => name),
      stages: w.stages.map((st, i) => ({ ...states[i], t: st.t ?? 0, title: st.title, flows: st.flows, note: st.note ?? null, focus: st.focus ?? [] })),
    }];
  })),
};

// ── 그림 좌표 ──
// 왼쪽부터 이웃 앱 | api pod A · B | Valkey · PostgreSQL · RabbitMQ. 아래는 요청 기록 | 숫자, 그리고 시간축.
const ROW = {
  a1: { x: 160, y: 34, w: 370, h: 30 }, a2: { x: 160, y: 80, w: 370, h: 30 }, a3: { x: 160, y: 126, w: 370, h: 30 },
  aw: { x: 160, y: 168, w: 370, h: 28 }, aq: { x: 160, y: 204, w: 370, h: 30 },
  bv: { x: 160, y: 280, w: 370, h: 30 }, b3: { x: 160, y: 316, w: 370, h: 30 }, bq: { x: 160, y: 352, w: 370, h: 30 },
};
const ARROWS = {
  "app:a1": { d: "M130 49 H158", cx: 142, cy: 49 }, "app:aw": { d: "M130 182 H158", cx: 142, cy: 182 },
  "a1:vk": { d: "M530 46 H578", cx: 554, cy: 46 }, "a1:db": { d: "M530 58 H560 V112 H578", cx: 560, cy: 78 },
  "a1:a2": { d: "M180 64 V78", pill: false }, "a2:a3": { d: "M180 110 V124", pill: false },
  "a2:db": { d: "M530 98 H578", cx: 554, cy: 98 }, "aw:db": { d: "M530 182 H578", cx: 554, cy: 182 },
  "db:mq": { d: "M780 242 V254", cx: 780, cy: 248 },
  "mq:aq": { d: "M578 268 H548 V219 H532", cx: 548, cy: 246 }, "mq:bv": { d: "M578 297 H532", cx: 555, cy: 297 },
  "mq:bq": { d: "M578 367 H532", cx: 555, cy: 367 }, "bv:vk": { d: "M530 288 H568 V66 H578", pill: false },
};
const TL = { x0: 120, x1: 940, rows: [552, 574, 596, 618] };

function figureSvg({ scn, way, id: cid }) {
  const S = SCENARIOS[scn], w = S.ways[way], hasTl = !!S.axis, off = S.off ?? [];
  const H = hasTl ? 648 : 526;
  const dim = (r) => (off.includes(r) ? ' opacity=".4"' : "");
  const arrows = Object.entries(ARROWS).map(([id, a]) => `<path class="flow" data-flow="${id}" d="${a.d}" marker-end="url(#ah-idle-${cid})"/>`).join("");
  const labels = Object.entries(ARROWS).filter(([, a]) => a.pill !== false).map(([id, a]) =>
    `<g class="fl" data-fl="${id}" data-cx="${a.cx}" data-cy="${a.cy}" visibility="hidden"><rect rx="6" height="14"/><text text-anchor="middle" x="${a.cx}" y="${a.cy + 3.5}"></text></g>`).join("");
  const row = (r) => {
    const R = ROW[r];
    let extra = "";
    if (r === "a2") extra = Array.from({ length: 7 }, (_, i) => `<rect class="door" data-door="${i}" x="${400 + i * 17}" y="${R.y + 9}" width="13" height="13" rx="2"/>`).join("");
    if (r === "a3" || r === "b3") extra = Array.from({ length: 3 }, (_, i) => `<rect class="cell" data-cell-${r}="${i}" x="${420 + i * 36}" y="${R.y + 7}" width="32" height="16" rx="3"/><text class="t-cap inv" data-cellt-${r}="${i}" x="${436 + i * 36}" y="${R.y + 18.5}" text-anchor="middle"></text>`).join("");
    if (r === "a1") extra = `<text class="t-cap" data-cbnote x="${R.x + R.w - 8}" y="${R.y + 19}" text-anchor="end"></text>`;
    return `<g${dim(r)}><rect class="lane" data-lane="${r}" x="${R.x}" y="${R.y}" width="${R.w}" height="${R.h}" rx="6"/>
<text class="t-mute" x="${R.x + 8}" y="${R.y + 12}">${S.lanes[r]}</text><text class="t-tok" data-val="${r}" x="${R.x + 8}" y="${R.y + (R.h > 28 ? 25 : 23)}"></text>${extra}</g>`;
  };
  const slots = Array.from({ length: 10 }, (_, i) => `<rect class="slot2" data-slot="${i}" x="${590 + i * 22}" y="136" width="18" height="16" rx="2"/>`).join("");
  const mqRows = (w.mqRows ?? S.mqRows ?? []).map(([name, desc], i) => {
    const y = 296 + i * 30;
    return `<text class="t-code" x="600" y="${y}">${name}</text><text class="t-cap" x="600" y="${y + 12}">${desc}</text><text class="t-tok" data-q="${name}" x="970" y="${y}" text-anchor="end"></text>`;
  }).join("");
  let tl = "";
  if (hasTl) {
    const X = (t) => TL.x0 + (t / S.axis.max) * (TL.x1 - TL.x0);
    const last = TL.rows[Object.keys(S.tl).length - 1];
    const laneNames = Object.values(S.tl).map((name, i) => `<text class="t-mute" x="20" y="${TL.rows[i] + 4}">${name}</text><line class="tl-base" x1="${TL.x0}" x2="${TL.x1}" y1="${TL.rows[i]}" y2="${TL.rows[i]}"/>`).join("");
    const ticks = S.axis.ticks.map((t) => `<line class="tl-base" x1="${X(t)}" x2="${X(t)}" y1="${last + 9}" y2="${last + 13}"/><text class="t-cap" x="${X(t)}" y="${last + 23}" text-anchor="middle">${t.toLocaleString()}ms</text>`).join("");
    tl = `<rect class="box" x="10" y="526" width="970" height="116" rx="8"/>
<text class="t-title" x="20" y="543">시간축 · 3초</text><text class="t-cap" x="970" y="543" text-anchor="end">회로가 열리는 시각(약 200ms)은 계산 · 막대 색: 파랑 닫힘, 주황 기다림 · 열림, 빨강 실패, 초록 정상</text>
${laneNames}${ticks}<g data-segs></g>`;
  }
  return `<svg viewBox="0 0 990 ${H}" role="img" aria-label="이웃 앱, api pod 두 개, Valkey, PostgreSQL, RabbitMQ 사이에 오가는 요청">
<defs>${["idle", "run", "bad"].map((k) => `<marker id="ah-${k}-${cid}" viewBox="0 0 8 8" refX="7" refY="4" markerUnits="userSpaceOnUse" markerWidth="${k === "idle" ? 7 : 9}" markerHeight="${k === "idle" ? 7 : 9}" orient="auto"><path class="ah-${k}" d="M0 0L8 4L0 8z"/></marker>`).join("")}</defs>
<rect class="zone z-app" x="4" y="4" width="132" height="244" rx="10"/><rect class="zone z-pod" x="144" y="4" width="402" height="244" rx="10"/>
<rect class="zone z-pod" x="144" y="252" width="402" height="138" rx="10"${dim("bv")}/><rect class="zone z-store" x="574" y="4" width="412" height="244" rx="10"/><rect class="zone z-mq" x="574" y="252" width="412" height="138" rx="10"${dim("mq")}/>
<rect class="box" data-box="app" x="10" y="10" width="120" height="232" rx="8"/>
<text class="t-title" x="20" y="27">이웃 앱</text><text class="t-cap" x="20" y="88">보이는 것</text>
<text class="t-tok" data-app1 x="20" y="104"></text><text class="t-tok" data-app2 x="20" y="120"></text>
<rect class="box" data-box="podA" x="150" y="10" width="390" height="232" rx="8"/>
<text class="t-title" x="160" y="27">api pod A</text><text class="t-cap" x="530" y="27" text-anchor="end">JVM 프로세스 하나 = 힙 하나 · 피드 · 글 쓰기 · 리스너가 같이 돈다</text>
${["a1", "a2", "a3", "aw", "aq"].map(row).join("")}
<g${dim("bv")}><rect class="box" data-box="podB" x="150" y="258" width="390" height="126" rx="8"/>
<text class="t-title" x="160" y="274">api pod B</text><text class="t-cap" x="530" y="274" text-anchor="end">같은 앱을 하나 더 띄움 · 힙은 pod A 와 따로</text></g>
${["bv", "b3", "bq"].map(row).join("")}
<rect class="box" data-box="vk" x="580" y="10" width="400" height="72" rx="8"/>
<text class="t-title" x="590" y="27">Valkey</text><text class="t-tok" data-vk x="640" y="27"></text>
<text class="t-mute" data-vknote x="590" y="44"></text>
<text class="t-code" x="590" y="70">region:42:latest</text>${Array.from({ length: 3 }, (_, i) => `<rect class="cell" data-cell-vk="${i}" x="${700 + i * 36}" y="58" width="32" height="16" rx="3"/><text class="t-cap inv" data-cellt-vk="${i}" x="${716 + i * 36}" y="69.5" text-anchor="middle"></text>`).join("")}<text class="t-tok" data-vkkey x="700" y="70"></text>
<rect class="box" data-box="db" x="580" y="90" width="400" height="152" rx="8"/>
<text class="t-title" x="590" y="107">PostgreSQL</text><text class="t-mute" x="590" y="126">커넥션 풀 10개</text>${slots}
<text class="t-cap" data-split-feed x="${590 + 3.5 * 22 - 2}" y="166" text-anchor="middle"></text><text class="t-cap" data-split-write x="${590 + 8.5 * 22 - 2}" y="166" text-anchor="middle"></text>
<text class="t-tok" data-pool x="590" y="190"></text><text class="t-mute" data-dbnote x="590" y="208"></text>
<g${dim("mq")}><rect class="box" data-box="mq" x="580" y="258" width="400" height="126" rx="8"/>
<text class="t-title" x="590" y="275">RabbitMQ</text><text class="t-cap" x="970" y="275" text-anchor="end">exchange community.events (topic) → 묶인 큐마다 한 부씩</text>
${mqRows || '<text class="t-mute" x="600" y="320">이 장면에선 안 씀</text>'}</g>
<rect class="box" data-box="log" x="10" y="398" width="530" height="120" rx="8"/>
<text class="t-title" x="20" y="416">이번 단계에 오간 요청</text><g data-log></g>
<rect class="box" data-box="nums" x="580" y="398" width="400" height="120" rx="8"/>
<text class="t-title" x="590" y="416">숫자</text><text class="t-cap" x="970" y="416" text-anchor="end">실험 결과 (ValkeyFallbackExperimentTest)</text><g data-nums></g>
${tl}
${arrows}
${labels}
</svg>`;
}

const card = (c) => {
  const w = SCENARIOS[c.scn].ways[c.way];
  return `<section class="card" data-card="${c.id}" data-scn="${c.scn}" hidden>
<div class="head"><b>${w.name}</b></div>
<div class="cls">${w.rule}</div>
<div class="scroll">${figureSvg(c)}</div>
<p class="now" data-now></p>
<ol class="steps" data-steps></ol>
<div class="stats">${w.result.map(([label], i) => `<div class="stat"><small>${label}</small><b data-stat="${i}">–</b></div>`).join("")}</div>
</section>`;
};

const css = `
.figs{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
.scroll svg{min-width:780px}
.cls{color:var(--mute);font-size:12px;font-family:ui-monospace,Menlo,monospace;margin:2px 0 6px;overflow-wrap:anywhere}
.scn{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 4px}
.scn button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:8px;padding:6px 14px;cursor:pointer}
.scn button[aria-pressed="true"]{border-color:var(--ink);font-weight:600}
.scn-lead{color:var(--mute);font-size:14px;margin:4px 0 0}
.zone{stroke:none}
.z-app{fill:var(--bg)}.z-pod{fill:var(--runbg);opacity:.55}.z-store{fill:var(--connbg);opacity:.55}.z-mq{fill:var(--framebg)}
.t-cap{fill:var(--mute);font-size:9px}
.t-cap.inv{fill:var(--card);font-weight:700}
.t-code{font-family:ui-monospace,Menlo,monospace;font-size:9.5px;fill:var(--ink)}
.box.on{stroke:var(--run);stroke-width:2}
.lane{fill:var(--card);stroke:var(--line)}
.lane.on{stroke:var(--run);stroke-width:1.8}
.lane.bad{stroke:var(--fail);stroke-width:1.8}
.t-tok.k-ok{fill:var(--conn)}.t-tok.k-bad{fill:var(--fail)}.t-tok.k-hold{fill:var(--hold)}.t-tok.k-run{fill:var(--run)}.t-tok.k-none{fill:var(--mute);font-weight:400}
.flow{fill:none;stroke:var(--line);stroke-width:1.3}
.flow.on{stroke:var(--run);stroke-width:2.4;stroke-dasharray:6 4;animation:flow .6s linear infinite}
.flow.bad{stroke:var(--fail);stroke-width:2.4;stroke-dasharray:6 4;animation:flow .6s linear infinite}
@media (prefers-reduced-motion:reduce){.flow.on,.flow.bad{animation:none}}
.ah-idle{fill:var(--line)}.ah-run{fill:var(--run)}.ah-bad{fill:var(--fail)}
.fl rect{fill:var(--card);stroke:var(--run);stroke-width:1.2}
.fl text{font-size:9.5px;font-weight:700;fill:var(--run)}
.fl.bad rect{stroke:var(--fail);fill:var(--failbg)}.fl.bad text{fill:var(--fail)}
.cell{fill:var(--conn);stroke:var(--conn)}
.cell.bad{fill:var(--fail);stroke:var(--fail)}
.door{fill:var(--card);stroke:var(--line)}
.door.busy{fill:var(--run);stroke:var(--run)}
.door.off{opacity:.35}
.slot2{fill:var(--card);stroke:var(--line)}
.slot2.feed{fill:var(--hold);stroke:var(--hold)}
.slot2.write{fill:var(--conn);stroke:var(--conn)}
.slot2.door{stroke:var(--run);stroke-width:1.4}
.tl-base{stroke:var(--line);stroke-width:1}
.sg-down{fill:var(--failbg);stroke:var(--fail);stroke-width:.8}
.sg-valid{fill:var(--runbg);stroke:var(--run);stroke-width:.8}
.sg-wrong{fill:var(--holdbg);stroke:var(--hold);stroke-width:.8}
.sg-hold{fill:var(--hold)}
.sg-fail{fill:var(--fail)}
.sg-ok{fill:var(--conn)}
.lg{font-size:10.5px}
.lg-n{font-weight:700;fill:var(--run)}.lg-n.bad{fill:var(--fail)}
.lg-who{font-weight:700}.lg-what{fill:var(--mute)}.lg-what.bad{fill:var(--fail);font-weight:600}
.nm-v{font-size:12px;font-weight:700;font-variant-numeric:tabular-nums}.nm-v.k-ok{fill:var(--conn)}.nm-v.k-bad{fill:var(--fail)}.nm-v.k-hold{fill:var(--hold)}
.now{min-height:1.6em;font-weight:600;margin:8px 0 4px!important}
.steps{margin:0 0 8px;padding-left:22px;font-size:12.5px;color:var(--mute);columns:2;column-gap:28px}
@media (max-width:820px){.steps{columns:1}}
.steps li{margin:1px 0;break-inside:avoid}.steps li.done{color:var(--ink)}.steps li.cur{color:var(--run);font-weight:600}
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin:6px 0 4px}
@media (max-width:700px){.stats{grid-template-columns:1fr}}
.stat{border:1px solid var(--line);border-radius:8px;padding:4px 8px}
.stat small{display:block;color:var(--mute);font-size:11.5px}
.stat b{font-variant-numeric:tabular-nums;font-size:15px}
.stat b.k-ok{color:var(--conn)}.stat b.k-bad{color:var(--fail)}.stat b.k-hold{color:var(--hold)}
.zlegend{display:flex;flex-wrap:wrap;gap:6px 16px;margin:6px 0 0;padding:0;list-style:none;font-size:13px;color:var(--mute)}
.zlegend i{display:inline-block;width:14px;height:10px;border-radius:3px;vertical-align:-1px;margin-right:6px}
`;

const LIVE = `
const D = ${JSON.stringify(DATA)};
const TL = ${JSON.stringify(TL)};
const NUM = "①②③④⑤⑥";
const params = new URLSearchParams(location.search);
let scn = D.scn[params.get("s")] ? params.get("s") : "outage";
const scnButtons = [...document.querySelectorAll("[data-scn-btn]")], scnLead = document.querySelector("[data-scn-lead]");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const ROWS = ["a1", "a2", "a3", "aw", "aq", "bv", "b3", "bq"];
const boxOf = (node) => (node[0] === "a" ? "podA" : node[0] === "b" ? "podB" : node);

const cards = Object.keys(D.cards).map((id) => {
  const root = document.querySelector('[data-card="' + id + '"]'), C = D.cards[id];
  const q = (s) => root.querySelector(s), qa = (s) => [...root.querySelectorAll(s)];
  const byData = (attr) => Object.fromEntries(qa("[data-" + attr + "]").map((e) => [e.getAttribute("data-" + attr), e]));
  const boxes = byData("box"), lanes = byData("lane"), vals = byData("val"), arrows = byData("flow"), labels = byData("fl");
  const doors = byData("door"), slots = byData("slot"), stats = byData("stat"), queues = byData("q");
  const cellsOf = (k) => ({ rect: byData("cell-" + k), text: byData("cellt-" + k) });
  const cellSets = { a3: cellsOf("a3"), b3: cellsOf("b3"), vk: cellsOf("vk") };
  const app1 = q("[data-app1]"), app2 = q("[data-app2]"), vk = q("[data-vk]"), vkNote = q("[data-vknote]"), vkKey = q("[data-vkkey]"), cbNote = q("[data-cbnote]");
  const pool = q("[data-pool]"), dbnote = q("[data-dbnote]"), splitFeed = q("[data-split-feed]"), splitWrite = q("[data-split-write]");
  const logG = q("[data-log]"), numsG = q("[data-nums]"), segG = q("[data-segs]");
  const now = q("[data-now]"), steps = q("[data-steps]");
  steps.innerHTML = C.stages.map((s) => "<li>" + esc(s.title) + "</li>").join("");
  const items = [...steps.children];
  const X = (t) => TL.x0 + (t / (C.axis ? C.axis.max : 1)) * (TL.x1 - TL.x0);
  const laneY = Object.fromEntries(C.tl.map((l, i) => [l, TL.rows[i]]));
  let shownK = -1, shownDone = null;
  function tok(el, label, kind) { el.textContent = label; el.setAttribute("class", "t-tok k-" + (kind || "none")); }
  function cells(set, list, badId) {
    for (let i = 0; i < 3; i++) {
      const v = list ? list[i] : null;
      set.rect[i].setAttribute("visibility", v ? "visible" : "hidden"); set.text[i].setAttribute("visibility", v ? "visible" : "hidden");
      set.text[i].textContent = v ? "#" + v : "";
      set.rect[i].setAttribute("class", "cell" + (v && v === badId ? " bad" : ""));
    }
  }
  function draw(t) {
    const n = C.stages.length, k = Math.min(n - 1, Math.floor(t / D.stageSeconds)), s = C.stages[k];
    const done = t >= (n - 1) * D.stageSeconds + 0.3;
    if (k !== shownK) {
      shownK = k;
      const on = Object.fromEntries(s.flows.map((f) => [f.id, f]));
      for (const [fid, a] of Object.entries(arrows)) {
        const kind = on[fid] ? (on[fid].kind === "bad" ? "bad" : "run") : "idle";
        a.setAttribute("class", "flow" + (kind === "idle" ? "" : kind === "bad" ? " bad" : " on"));
        a.setAttribute("marker-end", "url(#ah-" + kind + "-" + id + ")");
      }
      for (const [fid, g] of Object.entries(labels)) {
        const f = on[fid];
        if (!f) { g.setAttribute("visibility", "hidden"); continue; }
        g.setAttribute("visibility", "visible"); g.setAttribute("class", "fl" + (f.kind === "bad" ? " bad" : ""));
        const txt = g.querySelector("text"), r = g.querySelector("rect");
        txt.textContent = f.label;
        const w = txt.getComputedTextLength() + 10, cx = Number(g.dataset.cx), cy = Number(g.dataset.cy);
        r.setAttribute("x", cx - w / 2); r.setAttribute("y", cy - 7); r.setAttribute("width", w);
      }
      const hot = new Set(s.focus.filter((x) => boxes[x]));
      for (const f of s.flows) for (const node of D.flows[f.id]) hot.add(boxOf(node));
      for (const x of s.focus) if (lanes[x]) hot.add(boxOf(x));
      const hotRows = new Set([...s.flows.flatMap((f) => D.flows[f.id]), ...s.focus].filter((x) => lanes[x]));
      const badRows = new Set(s.flows.filter((f) => f.kind === "bad").flatMap((f) => D.flows[f.id]).filter((x) => lanes[x]));
      for (const [b, el] of Object.entries(boxes)) el.setAttribute("class", "box" + (hot.has(b) ? " on" : ""));
      tok(app1, s.app[0], "none"); tok(app2, s.app[1], s.app[2]);
      // pod 안의 줄
      const val = { a1: s.cb, a2: [s.door === null ? s.doorNote || "이 방식엔 없음" : s.doorNote, s.door === null ? "none" : s.door === 7 ? "hold" : "run"],
        a3: [s.aLocalNote || (s.aLocal ? "" : "비어 있음"), s.aLocal ? "ok" : "none"], aw: s.aw, aq: s.aq, bv: s.bv,
        b3: [s.bLocalNote || (s.bLocal ? "" : "비어 있음"), s.bLocal ? (s.bLocal.includes("3") && /남음/.test(s.bLocalNote) ? "bad" : "ok") : "none"], bq: s.bq };
      if (/남았을 수|남음/.test(val.a3[0])) val.a3[1] = "bad";
      for (const r of ROWS) {
        lanes[r].setAttribute("class", "lane" + (badRows.has(r) ? " bad" : hotRows.has(r) ? " on" : ""));
        if (C.off.includes(r)) tok(vals[r], "이 장면에선 안 씀", "none"); else tok(vals[r], val[r][0], val[r][1]);
      }
      cbNote.textContent = C.off.includes("a1") ? "" : s.cbNote;
      for (let i = 0; i < 7; i++) doors[i].setAttribute("class", "door" + (s.door === null ? " off" : i < s.door ? " busy" : ""));
      const staleId = (note) => (/남음|남았을 수/.test(note) ? "3" : null);
      cells(cellSets.a3, s.aLocal, staleId(s.aLocalNote)); cells(cellSets.b3, s.bLocal, staleId(s.bLocalNote));
      // Valkey
      tok(vk, s.vk[0], s.vk[1]);
      cells(cellSets.vk, s.vkList, null); vkNote.textContent = s.vkNote;
      tok(vkKey, s.vkList ? "" : s.vkKey, s.vk[1] === "bad" ? "bad" : "none");
      // PostgreSQL
      const split = s.door !== null;
      for (let i = 0; i < 10; i++) {
        const feed = i < s.feedConn, write = split ? i >= 7 && i < 7 + s.writeConn : i >= s.feedConn && i < s.feedConn + s.writeConn;
        slots[i].setAttribute("class", "slot2" + (feed ? " feed" : write ? " write" : "") + (split && i < 7 ? " door" : ""));
      }
      splitFeed.textContent = split ? "피드 몫 7 (벌크헤드)" : ""; splitWrite.textContent = split ? "글 쓰기 몫 3" : "";
      tok(pool, "피드 " + s.feedConn + " · 글 쓰기 " + s.writeConn + " 사용" + (s.queue ? " · 줄 선 요청 " + s.queue : ""), s.queue ? "bad" : s.feedConn || s.writeConn ? "hold" : "none");
      dbnote.textContent = s.dbNote;
      // RabbitMQ
      for (const [name, el] of Object.entries(queues)) { const v = s.mq[name] || ["", "none"]; tok(el, v[0], v[1]); }
      // 숫자
      numsG.innerHTML = s.nums.length ? s.nums.map(([label, value, kind], i) =>
        '<text class="t-mute" x="590" y="' + (438 + i * 19) + '">' + esc(label) + '</text><text class="nm-v' + (kind ? " k-" + kind : "") + '" x="970" y="' + (438 + i * 19) + '" text-anchor="end">' + esc(value) + "</text>").join("")
        : '<text class="t-mute" x="590" y="438">아직 없음</text>';
      // 시간축: 마지막 단계에서 모두 그린다. 그 전에는 단계 비율만큼
      if (segG) {
        const upto = C.axis.max * (k / (n - 1));
        segG.innerHTML = C.segs.filter(([, from]) => from <= upto).map(([lane, from, to, kind, label]) => {
          const y = laneY[lane], x1 = X(from), x2 = X(Math.min(to, upto));
          const thin = kind === "valid" || kind === "wrong" || kind === "down";
          return '<rect class="sg-' + kind + '" x="' + x1 + '" y="' + (y - (thin ? 5 : 6)) + '" width="' + Math.max(1, x2 - x1) + '" height="' + (thin ? 10 : 12) + '" rx="2.5"/>'
            + (label && x2 - x1 > 30 ? '<text class="t-cap" x="' + (x1 + 4) + '" y="' + (y - 8) + '">' + esc(label) + "</text>" : "");
        }).join("");
      }
      // 요청 기록
      const lines = s.flows.map((f, i) => {
        const [from, to] = D.flows[f.id], bad = f.kind === "bad";
        const name = (x) => C.lanes[x] ? (x[0] === "b" ? "pod B " : x[0] === "a" ? "pod A " : "") + C.lanes[x].replace(/ \\(.*\\)$/, "") : D.nodes[x];
        return '<text class="lg" x="20" y="' + (436 + i * 17) + '"><tspan class="lg-n' + (bad ? " bad" : "") + '">' + NUM[i] + '</tspan> <tspan class="lg-who">' + esc(name(from)) + " → " + esc(name(to)) + '</tspan>  <tspan class="lg-what' + (bad ? " bad" : "") + '">' + esc(f.text) + "</tspan></text>";
      });
      if (s.note) lines.push('<text class="lg" x="20" y="' + (436 + lines.length * 17) + '"><tspan class="lg-what">요청 없음 · ' + esc(s.note) + "</tspan></text>");
      logG.innerHTML = lines.join("");
      now.textContent = (k + 1) + ". " + s.title;
      items.forEach((li, i) => li.className = i < k ? "done" : i === k ? "cur" : "");
    }
    if (done !== shownDone) {
      shownDone = done;
      C.result.forEach(([, value, kind], i) => { stats[i].textContent = done ? value : "–"; stats[i].className = done && kind ? "k-" + kind : ""; });
    }
  }
  return { root, draw, reset() { shownK = -1; shownDone = null; } };
});

window.draw = (t) => cards.forEach((c) => { if (!c.root.hidden) c.draw(t); });
function show() {
  scnButtons.forEach((b) => b.setAttribute("aria-pressed", b.dataset.scnBtn === scn));
  scnLead.textContent = D.scn[scn].lead;
  cards.forEach((c) => { c.root.hidden = c.root.dataset.scn !== scn; c.reset(); });
}
function setScn(next) {
  scn = next; show();
  const slider = document.querySelector("[data-time]"); slider.value = 0; slider.dispatchEvent(new Event("input"));
  document.querySelector("[data-play]").click();
}
scnButtons.forEach((b) => b.addEventListener("click", () => setScn(b.dataset.scnBtn)));
show();

// ?check: 모든 장면 · 모든 단계를 그려 보며 글자가 상자 밖으로 나가거나 다른 글자와 겹치면 console.error 로 알린다.
if (params.has("check")) {
  let problems = 0;
  const inside = (r, x, y) => x >= r.x - 0.5 && x <= r.x + r.width + 0.5 && y >= r.y - 0.5 && y <= r.y + r.height + 0.5;
  const hit = (p, q, pad) => p.x < q.x + q.width - pad && q.x < p.x + p.width - pad && p.y < q.y + q.height - 1 && q.y < p.y + p.height - 1;
  for (const key of Object.keys(D.scn)) {
    scn = key; show();
    for (const c of cards.filter((c) => !c.root.hidden)) {
      const C = D.cards[c.root.dataset.card];
      for (let k = 0; k < C.stages.length; k++) {
        c.draw(k * D.stageSeconds + 0.01);
        const svg = c.root.querySelector("svg");
        const boxes = [...svg.querySelectorAll("rect.box, rect.lane")].map((e) => e.getBBox());
        const texts = [...svg.querySelectorAll("text")].filter((t) => t.textContent.trim() && t.closest("[visibility=hidden]") === null && t.getAttribute("visibility") !== "hidden").map((t) => ({ t, b: t.getBBox() }));
        const cellsR = [...svg.querySelectorAll("rect.cell, rect.door, rect.slot2")].filter((e) => e.getAttribute("visibility") !== "hidden").map((e) => e.getBBox());
        const where = c.root.dataset.card + " 단계 " + (k + 1);
        for (const { t, b } of texts) {
          if (t.closest(".fl")) continue;
          const own = boxes.filter((r) => inside(r, b.x + 1, b.y + b.height / 2)).sort((p, q) => p.width * p.height - q.width * q.height)[0];
          // 상자 오른쪽 테두리 안쪽으로 4px 여백을 남겨야 한다
          if (own && b.x + b.width > own.x + own.width - 4) { problems++; console.error("넘침", where, JSON.stringify(t.textContent)); }
          if (!own && !t.closest("[data-segs]") && b.y < 520) { problems++; console.error("상자 밖", where, JSON.stringify(t.textContent)); }
          // 글자가 칸(목록 칸 · 문 · 커넥션 칸)을 덮으면 안 된다 (칸 안의 글자는 제외)
          if (!t.classList.contains("inv")) for (const r of cellsR) if (hit(b, r, 0.5)) { problems++; console.error("칸 가림", where, JSON.stringify(t.textContent)); break; }
        }
        const pills = [...svg.querySelectorAll(".fl")].filter((g) => g.getAttribute("visibility") !== "hidden").map((g) => ({ g, b: g.querySelector("rect").getBBox() }));
        for (const { g, b: p } of pills) for (const { t, b: q } of texts) {
          if (t.closest(".fl")) continue;
          if (hit(p, q, 0.5)) { problems++; console.error("가림", where, JSON.stringify(g.textContent), JSON.stringify(t.textContent)); }
        }
        for (let i = 0; i < pills.length; i++) for (let j = i + 1; j < pills.length; j++)
          if (hit(pills[i].b, pills[j].b, 0)) { problems++; console.error("이름표 겹침", where, JSON.stringify(pills[i].g.textContent), JSON.stringify(pills[j].g.textContent)); }
        for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++)
          if (hit(texts[i].b, texts[j].b, 0.5)) { problems++; console.error("겹침", where, JSON.stringify(texts[i].t.textContent), JSON.stringify(texts[j].t.textContent)); }
      }
    }
  }
  console.warn("check done, problems: " + problems);
}
`;

writePages(dir, {
  title: "Valkey 장애 폴백",
  css,
  body: `<h1>Spring Fig 7 · Valkey 가 아플 때: 써킷브레이커, 벌크헤드, Caffeine, pod 마다 자기 큐</h1>
<p class="lead">왼쪽부터 이웃 앱 | api pod 두 개(파란 영역) | 저장소 Valkey · PostgreSQL(초록 영역) | RabbitMQ(보라 영역)입니다. pod A 안에는 피드 요청이 지나는 세 겹 ① 써킷브레이커 → ② 벌크헤드 → ③ Caffeine 과 글 쓰기, 무효화 리스너가 있습니다. 아래 왼쪽은 그 단계에 오간 요청, 오른쪽은 숫자입니다.</p>
<div class="scn">${Object.entries(SCENARIOS).map(([k, s]) => `<button data-scn-btn="${k}">${s.label}</button>`).join("")}</div>
<p class="scn-lead" data-scn-lead></p>
${controls([0.5, 1, 2], 1)}
<div class="figs">
${CARDS.map(card).join("\n")}
</div>
<ul class="legend">
<li><i style="background:var(--runbg);border-color:var(--run);border-radius:2px"></i>파란 화살표 · 이번 단계에 오간 요청</li>
<li><i style="background:var(--failbg);border-color:var(--fail);border-radius:2px"></i>빨간 화살표 · 답이 없음 · 줄 섬 · 실패 · 놓침</li>
<li><i style="background:var(--run);border-color:var(--run);border-radius:2px"></i>② 문 칸 · 피드가 DB 에 들어가 있는 자리 (7개)</li>
<li><i style="background:var(--hold);border-color:var(--hold);border-radius:2px"></i>커넥션 칸 · 피드가 쓰는 중</li>
<li><i style="background:var(--conn);border-color:var(--conn);border-radius:2px"></i>커넥션 칸 · 글 쓰기가 쓰는 중 / 목록 칸 · 들어 있는 글</li>
<li><i style="background:var(--fail);border-color:var(--fail);border-radius:2px"></i>목록 칸 · 가려졌는데 남은 글</li>
</ul>
<p class="cap">숫자는 실제 테스트(ValkeyFallbackExperimentTest, PostgreSQL · RabbitMQ · Valkey Testcontainers) 여섯 번 중 한 번이고(범위는 노트 08), 그림의 단계 모델로 계산한 마지막 상태와 같습니다. Valkey 가 멈춘 3초: 폴백이 없으면 피드가 전부 오류(${TEST.none.feedFail.toLocaleString()}건)지만 글 쓰기는 멀쩡하고, 써킷브레이커와 DB 폴백만 두면 피드가 커넥션 10개를 다 쥐어 글 쓰기가 ${TEST.noDoor.writeOk}건 성공 · ${TEST.noDoor.writeFail}건 실패로 줄며, 벌크헤드 7과 Caffeine 을 더하면 피드 실패 0 · 글 쓰기 ${TEST.full.writeOk}건 모두 성공입니다. 블라인드 · pod 두 개: 테스트 안에서 같은 앱을 하나 더 띄워 같은 컨테이너에 붙였습니다. 공용 큐 하나로 지우면 한 pod 의 Caffeine 에 가려진 글이 남고, pod 마다 자기 큐로 지우면 둘 다 지워집니다. 장애 때 ③이 돌려줄 목록은 Caffeine 에 남은 것으로 계산했습니다. RabbitMQ 재연결은 연결을 강제로 닫아 재현했고(다시 연결하면 Spring AMQP 가 같은 이름의 임시 큐를 다시 선언), 끊긴 사이 이벤트를 놓치는 단계(3)는 이럴 수 있다는 그림입니다. 스페이스로 재생/멈춤, ← →로 한 단계씩 옮깁니다.</p>
<script>${LIVE}${playerScript({ seconds: SECONDS, speed: 1, stillAt: SECONDS - 0.2, step: STAGE_SECONDS })}</script>`,
});
console.log("ok", CARDS.length, "cards,", maxStages, "stages max");
