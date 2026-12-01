// 8단계 그림: 이웃 앱 → api pod(① 써킷브레이커 valkey · ③ Caffeine · 글 API) → Valkey · PostgreSQL(outbox · 릴레이),
// 그리고 RabbitMQ(cache.post-events · DLX · DLQ) → worker pod(캐시 리스너 · 리스너 전용 회로 · 리스너 컨테이너).
// 영역마다 색을 나누고, 단계마다 오간 요청을 화살표와 요청 기록으로 보인다. 오른쪽 아래는 그 단계까지의 숫자,
// 맨 아래(Valkey 30초 멈춤 장면만)는 45초 시간축이다.
// 설계만 정리한 단계라 숫자는 실험이 아니라 model.mjs 의 계산(시각)과 추정(처리 속도)이다. 그 값이 그림에 그대로 있는지 검사한다.
// node build.mjs → index.html, index-light.html  (?s=poison, ?s=order 로 다른 장면을 연다. ?check 는 글자 넘침 · 겹침 검사)
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { controls, playerScript, writePages } from "../page.mjs";
import { API, CALC, FLOWS, NODES, P, SCENARIOS, STAGE_SECONDS, TEXT, WORKER, timeline } from "./model.mjs";

const dir = dirname(fileURLToPath(import.meta.url));

// ── 모델 검사 ──
const ROWS = ["a1", "a3", "aw", "w1", "w2", "w3", "w4"];
const toNum = (v) => (typeof v === "number" ? v : Number(String(v).replace(/,/g, "")));
for (const [scn, S] of Object.entries(SCENARIOS))
  for (const [way, w] of Object.entries(S.ways)) {
    const where = `${scn}/${way}`, states = timeline(w.stages, S.init), end = states.at(-1);
    let lastT = -1;
    w.stages.forEach((st, i) => {
      for (const fl of st.flows) {
        if (!FLOWS[fl.id]) throw new Error(`${where}: unknown flow ${fl.id}`);
        for (const node of FLOWS[fl.id]) if (S.off.includes(node)) throw new Error(`${where}: 안 쓰는 줄 ${node} 로 화살표 ${fl.id}`);
        if (fl.id === "q:dlx" && S.off.includes("dlq")) throw new Error(`${where}: DLQ 를 안 쓰는 장면`);
      }
      if (st.flows.length + (st.note ? 1 : 0) > 5) throw new Error(`${where}: 요청 기록은 5줄까지`);
      const s = states[i];
      if (s.nums.length > 5) throw new Error(`${where} 단계 ${i + 1}: 숫자는 5줄까지`);
      if (s.head.length > 5 || s.zset.length > 3 || (s.a3 && s.a3.length > 3)) throw new Error(`${where} 단계 ${i + 1}: 칸이 넘침`);
      // 컨테이너가 멈추면 컨슈머 0 · Unacked 0. prefetch 1 이라 Unacked 는 컨슈머 수를 넘지 않는다
      if (/멈춤/.test(s.w3[0]) && (s.consumers !== 0 || s.unacked !== 0)) throw new Error(`${where} 단계 ${i + 1}: 멈췄는데 컨슈머 ${s.consumers} · Unacked ${s.unacked}`);
      if (s.unacked > s.consumers) throw new Error(`${where} 단계 ${i + 1}: Unacked ${s.unacked} > 컨슈머 ${s.consumers} (prefetch 1)`);
      if (Number.isFinite(toNum(s.ready)) && toNum(s.ready) < 0) throw new Error(`${where}: Ready 음수`);
      if (S.axis) {
        if (st.t === undefined || st.t < lastT || st.t > S.axis.max) throw new Error(`${where} 단계 ${i + 1}: 시각 ${st.t}`);
        lastT = st.t;
      }
    });
    for (const [lane, from, to] of w.segs) {
      if (!S.tl[lane]) throw new Error(`${where}: 시간축에 없는 줄 ${lane}`);
      if (from > to || to > S.axis.max) throw new Error(`${where}: 시간축 범위 밖 ${lane} ${from}~${to}`);
    }
    if (end.nums.length === 0) throw new Error(`${where}: 마지막 단계에 숫자가 없음`);
    if (end.ready !== 0 && scn !== "poison" && scn !== "order") throw new Error(`${where}: 끝났는데 Ready ${end.ready}`);
    // 결과 칸 · 마지막 숫자 상자에 계산한 값이 그대로 있는지
    const shown = [...end.nums.map((x) => x[1]), ...w.result.map((x) => x[1]), w.stages.at(-1).title].join(" | ");
    const want = {
      "storm/now": [`${CALC.nowTries}번`, "0초", TEXT.nowDrain, CALC.nowBacklog.toLocaleString()],
      "storm/dlq": [`${CALC.dlq} (계산)`, `${CALC.dlqTries}번`, TEXT.ttl, TEXT.dlqDrain, CALC.dlqBacklog.toLocaleString()],
      "storm/design": [TEXT.window, TEXT.worst, TEXT.restartDrain, `${CALC.workerTries}번`, CALC.backlogAtRestart.toLocaleString(), TEXT.apiClose.replace("초", ""), TEXT.workerClose.replace("초", "")],
    }[where] ?? [];
    for (const v of want) if (!shown.includes(v)) throw new Error(`${where}: 계산 값 ${v} 가 그림에 없음 (${shown})`);
    // 마지막 상태가 장면의 결론과 맞는지
    const has7012 = end.zset.includes("7012");
    if (scn === "storm") {
      if (has7012 !== w.check.see) throw new Error(`${where}: Valkey 목록의 7012 ${has7012} != ${w.check.see}`);
      if (end.dlq !== w.check.dlq) throw new Error(`${where}: DLQ ${end.dlq} != ${w.check.dlq}`);
      const seeBad = w.segs.filter(([l, , , k]) => l === "see" && k === "fail").reduce((a, [, x, y]) => a + (y - x), 0);
      if (way === "design" && seeBad !== CALC.windowMs) throw new Error(`${where}: 보인 막대 ${seeBad}ms != 창 ${CALC.windowMs}ms`);
      if (way === "now" && seeBad !== 0) throw new Error(`${where}: 보인 막대가 있음`);
    }
    if (scn === "poison" && end.dlq !== w.check.dlq) throw new Error(`${where}: DLQ ${end.dlq} != ${w.check.dlq}`);
    if (scn === "order" && has7012 !== w.check.stale) throw new Error(`${where}: 목록의 7012 ${has7012} != ${w.check.stale}`);
  }
// 시각표가 노트의 규칙과 맞는지: worker 는 5번 실패 뒤 열리고, 시험은 5초 간격(+ 시험 0.6초), 첫 성공 시험은 회복 뒤
if (WORKER.segs[0][2] !== P.workerMinCalls * P.timeoutMs) throw new Error("worker 회로 여는 시각");
if (!(WORKER.trials.at(-1) >= P.outageMs && WORKER.trials.at(-2) < P.outageMs)) throw new Error("worker 첫 성공 시험");
if (!(API.closeAt < WORKER.closeAt)) throw new Error("api 가 worker 보다 늦게 닫힘");

const maxStages = Math.max(...Object.values(SCENARIOS).flatMap((s) => Object.values(s.ways).map((w) => w.stages.length)));
const SECONDS = maxStages * STAGE_SECONDS + 0.4;

const CARDS = Object.entries(SCENARIOS).flatMap(([scn, s]) => Object.keys(s.ways).map((way) => ({ scn, way, id: `${scn}-${way}` })));
const DATA = {
  stageSeconds: STAGE_SECONDS, nodes: NODES, flows: FLOWS,
  scn: Object.fromEntries(Object.entries(SCENARIOS).map(([k, s]) => [k, { lead: s.lead }])),
  cards: Object.fromEntries(CARDS.map(({ scn, way, id }) => {
    const S = SCENARIOS[scn], w = S.ways[way], states = timeline(w.stages, S.init);
    return [id, {
      lanes: S.lanes, off: S.off, axis: S.axis, tl: Object.keys(S.tl), segs: w.segs, result: w.result,
      stages: w.stages.map((st, i) => ({ ...states[i], t: st.t ?? 0, title: st.title, flows: st.flows, note: st.note ?? null, focus: st.focus ?? [] })),
    }];
  })),
};

// ── 그림 좌표 ──
// 위: 이웃 앱 | api pod | Valkey · PostgreSQL.  가운데 아래: worker pod | RabbitMQ.  그 아래 요청 기록 | 숫자, 그리고 시간축.
const ROW = {
  a1: { x: 160, y: 34, w: 326, h: 30 }, a3: { x: 160, y: 70, w: 326, h: 30 }, aw: { x: 160, y: 106, w: 326, h: 28 },
  w1: { x: 160, y: 208, w: 326, h: 30 }, w2: { x: 160, y: 248, w: 326, h: 30 }, w3: { x: 160, y: 288, w: 326, h: 30 }, w4: { x: 160, y: 328, w: 326, h: 30 },
};
const ARROWS = {
  "app:a1": { d: "M130 49 H158", cx: 144, cy: 49 }, "app:aw": { d: "M130 120 H158", cx: 144, cy: 120 },
  "a1:vk": { d: "M486 42 H578", cx: 532, cy: 42 }, "a1:db": { d: "M486 56 H516 V150 H578", cx: 516, cy: 90 },
  "aw:db": { d: "M486 124 H578", cx: 540, cy: 124 }, "db:mq": { d: "M780 168 V182", cx: 780, cy: 176 },
  "mq:w1": { d: "M578 214 H488", cx: 532, cy: 214 }, "w1:mq": { d: "M488 234 H578", cx: 532, cy: 234 },
  "mq:w2": { d: "M578 256 H488", cx: 532, cy: 256 },
  "w1:vk": { d: "M486 225 H548 V84 H578", cx: 548, cy: 170 }, "w2:vk": { d: "M486 268 H560 V92 H578", cx: 560, cy: 192 },
  "w2:w3": { d: "M180 278 V287", pill: false }, "q:dlx": { d: "M640 258 V282", cx: 640, cy: 270 },
};
const TL = { x0: 120, x1: 960, rows: [578, 600, 622, 644, 666] };

function figureSvg({ scn, way, id: cid }) {
  const S = SCENARIOS[scn], w = S.ways[way], hasTl = !!S.axis, off = S.off;
  const H = hasTl ? 700 : 536;
  const used = new Set(Object.values(S.ways).flatMap((x) => x.stages.flatMap((st) => st.flows.map((fl) => fl.id))));
  const dim = (r) => (off.includes(r) ? ' opacity=".4"' : "");
  const arrows = Object.entries(ARROWS).filter(([id]) => used.has(id)).map(([id, a]) => `<path class="flow" data-flow="${id}" d="${a.d}" marker-end="url(#ah-idle-${cid})"/>`).join("");
  const labels = Object.entries(ARROWS).filter(([id, a]) => a.pill !== false && used.has(id)).map(([id, a]) =>
    `<g class="fl" data-fl="${id}" data-cx="${a.cx}" data-cy="${a.cy}" visibility="hidden"><rect rx="6" height="14"/><text text-anchor="middle" x="${a.cx}" y="${a.cy + 3.5}"></text></g>`).join("");
  const cellRow = (key, x0, step, w, y, count) => Array.from({ length: count }, (_, i) => `<rect class="cell" data-cell-${key}="${i}" x="${x0 + i * step}" y="${y}" width="${w}" height="16" rx="3"/><text class="t-cap inv" data-cellt-${key}="${i}" x="${x0 + i * step + w / 2}" y="${y + 11.5}" text-anchor="middle"></text>`).join("");
  const row = (r) => {
    const R = ROW[r];
    let extra = "";
    if (r === "a3") extra = cellRow("a3", 370, 38, 34, R.y + 7, 3);
    if (r === "a1") extra = `<text class="t-cap" data-a1note x="${R.x + R.w - 8}" y="${R.y + 19}" text-anchor="end"></text>`;
    if (r === "w2") extra = `<text class="t-cap" data-w2note x="${R.x + R.w - 8}" y="${R.y + 19}" text-anchor="end"></text>`;
    return `<g${dim(r)}><rect class="lane" data-lane="${r}" x="${R.x}" y="${R.y}" width="${R.w}" height="${R.h}" rx="6"/>
<text class="t-mute" x="${R.x + 8}" y="${R.y + 12}">${S.lanes[r]}</text><text class="t-tok" data-val="${r}" x="${R.x + 8}" y="${R.y + (R.h > 28 ? 25 : 23)}"></text>${extra}</g>`;
  };
  const head = Array.from({ length: 5 }, (_, i) => `<rect class="msg" data-msg="${i}" x="${630 + i * 68}" y="238" width="64" height="18" rx="3"/><text class="t-cap msg-t" data-msgt="${i}" x="${662 + i * 68}" y="250.5" text-anchor="middle"></text>`).join("");
  let tl = "";
  if (hasTl) {
    const X = (t) => TL.x0 + (t / S.axis.max) * (TL.x1 - TL.x0);
    const last = TL.rows[Object.keys(S.tl).length - 1];
    const laneNames = Object.values(S.tl).map((name, i) => `<text class="t-mute" x="20" y="${TL.rows[i] + 4}">${name}</text><line class="tl-base" x1="${TL.x0}" x2="${TL.x1}" y1="${TL.rows[i]}" y2="${TL.rows[i]}"/>`).join("");
    const ticks = S.axis.ticks.map((t) => `<line class="tl-base" x1="${X(t)}" x2="${X(t)}" y1="${last + 9}" y2="${last + 13}"/><text class="t-cap" x="${X(t)}" y="${last + 23}" text-anchor="middle">${t / 1000}초</text>`).join("");
    tl = `<rect class="box" x="10" y="540" width="970" height="154" rx="8"/>
<text class="t-title" x="20" y="557">시간축 · 45초 (손으로 따라간 계산)</text><text class="t-cap" x="970" y="557" text-anchor="end">막대: 파랑 닫힘 · 주황 열림/멈춤 · 보라 half-open 시험 · 빨강 실패/보임 · 초록 처리/안 보임 · 점선 없음</text>
${laneNames}${ticks}<g data-segs></g><line class="tl-now" data-tlnow x1="0" x2="0" y1="${TL.rows[0] - 12}" y2="${last + 8}" visibility="hidden"/>`;
  }
  return `<svg viewBox="0 0 990 ${H}" role="img" aria-label="이웃 앱, api pod, worker pod, Valkey, PostgreSQL, RabbitMQ 사이에 오가는 요청">
<defs>${["idle", "run", "bad"].map((k) => `<marker id="ah-${k}-${cid}" viewBox="0 0 8 8" refX="7" refY="4" markerUnits="userSpaceOnUse" markerWidth="${k === "idle" ? 7 : 9}" markerHeight="${k === "idle" ? 7 : 9}" orient="auto"><path class="ah-${k}" d="M0 0L8 4L0 8z"/></marker>`).join("")}</defs>
<rect class="zone z-app" x="4" y="4" width="132" height="386" rx="10"/><rect class="zone z-api" x="144" y="4" width="358" height="170" rx="10"/>
<rect class="zone z-worker" x="144" y="178" width="358" height="212" rx="10"/><rect class="zone z-store" x="574" y="4" width="412" height="170" rx="10"/><rect class="zone z-mq" x="574" y="178" width="412" height="212" rx="10"/>
<rect class="box" data-box="app" x="10" y="10" width="120" height="374" rx="8"/>
<text class="t-title" x="20" y="27">이웃 앱</text><text class="t-cap" x="20" y="64">동네 42 피드</text>
<text class="t-tok" data-app1 x="20" y="82"></text><text class="t-tok" data-app2 x="20" y="98"></text>
<rect class="box" data-box="api" x="150" y="10" width="346" height="158" rx="8"/>
<text class="t-title" x="160" y="27">api pod</text><text class="t-cap" x="486" y="27" text-anchor="end">HTTP · 피드 읽기 · 글 쓰기</text>
${["a1", "a3", "aw"].map(row).join("")}
<text class="t-cap" x="160" y="156">노트 08 의 세 겹 중 ① · ③ 만 그림 (② 벌크헤드 생략)</text>
<rect class="box" data-box="worker" x="150" y="184" width="346" height="200" rx="8"/>
<text class="t-title" x="160" y="201">worker pod</text><text class="t-cap" x="486" y="201" text-anchor="end">RabbitMQ 소비 · 운영은 따로, 실습은 api 와 한 JVM</text>
${["w1", "w2", "w3", "w4"].map(row).join("")}
<text class="t-cap" x="160" y="376">회로 상태는 JVM 마다 따로 (Caffeine 처럼). api 회로와 worker 회로는 서로 모른다</text>
<rect class="box" data-box="vk" x="580" y="10" width="400" height="90" rx="8"/>
<text class="t-title" x="590" y="27">Valkey</text><text class="t-tok" data-vk x="640" y="27"></text>
<text class="t-mute" data-vknote x="590" y="44"></text>
<text class="t-code" x="600" y="68">region:42:latest</text>${cellRow("vk", 700, 44, 40, 57, 3)}
<text class="t-code" x="600" y="90">post:7012</text><text class="t-tok" data-post x="700" y="90"></text>
<rect class="box" data-box="db" x="580" y="114" width="400" height="54" rx="8"/>
<text class="t-title" x="590" y="131">PostgreSQL · outbox</text><text class="t-tok" data-db x="970" y="131" text-anchor="end"></text>
<text class="t-mute" x="600" y="157">OutboxRelay · 1초마다</text><text class="t-tok" data-relay x="970" y="157" text-anchor="end"></text>
<rect class="box" data-box="mq" x="580" y="184" width="400" height="200" rx="8"/>
<text class="t-title" x="600" y="201">RabbitMQ</text><text class="t-cap" x="970" y="201" text-anchor="end">community.events → cache.post-events</text>
<text class="t-code" x="600" y="219">cache.post-events</text><text class="t-cap" x="600" y="231">durable · prefetch 1 · ackMode AUTO</text>
${[["Ready", 800, "ready"], ["Unacked", 870, "unacked"], ["컨슈머", 940, "consumers"]].map(([label, x, k]) => `<text class="t-cap" x="${x}" y="214" text-anchor="middle">${label}</text><text class="t-tok" data-count="${k}" x="${x}" y="229" text-anchor="middle"></text>`).join("")}
<text class="t-cap" x="600" y="250">맨 앞</text>${head}
<g${dim("dlq")}><text class="t-code" x="600" y="296">cache.dlx</text><text class="t-cap" x="660" y="296">DLX (direct)</text><text class="t-tok" data-dlx x="970" y="296" text-anchor="end"></text>
<path class="inner" d="M640 302 V318" marker-end="url(#ah-idle-${cid})"/>
<text class="t-code" x="600" y="332">cache.post-events.dlq</text><text class="t-tok" data-dlq x="970" y="332" text-anchor="end"></text>
<text class="t-cap" data-xdeath x="600" y="347"></text>
<text class="t-mute" x="600" y="372">경보</text><text class="t-tok" data-alert x="630" y="372"></text></g>
<rect class="box" data-box="log" x="10" y="398" width="530" height="134" rx="8"/>
<text class="t-title" x="20" y="416">이번 단계에 오간 요청</text><g data-log></g>
<rect class="box" data-box="nums" x="580" y="398" width="400" height="134" rx="8"/>
<text class="t-title" x="590" y="416">숫자</text><text class="t-cap" x="970" y="416" text-anchor="end">손으로 계산 · 처리 속도는 추정 (실험 아님)</text><g data-nums></g>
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
.z-app{fill:var(--bg)}.z-api{fill:var(--runbg);opacity:.55}.z-worker{fill:var(--holdbg);opacity:.6}.z-store{fill:var(--connbg);opacity:.55}.z-mq{fill:var(--framebg)}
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
.inner{fill:none;stroke:var(--line);stroke-width:1.3}
@media (prefers-reduced-motion:reduce){.flow.on,.flow.bad{animation:none}}
.ah-idle{fill:var(--line)}.ah-run{fill:var(--run)}.ah-bad{fill:var(--fail)}
.fl rect{fill:var(--card);stroke:var(--run);stroke-width:1.2}
.fl text{font-size:9.5px;font-weight:700;fill:var(--run)}
.fl.bad rect{stroke:var(--fail);fill:var(--failbg)}.fl.bad text{fill:var(--fail)}
.cell{fill:var(--conn);stroke:var(--conn)}
.cell.bad{fill:var(--fail);stroke:var(--fail)}
.msg{fill:var(--card);stroke:var(--line)}
.msg.k-bad{fill:var(--failbg);stroke:var(--fail)}.msg.k-hold{fill:var(--holdbg);stroke:var(--hold)}.msg.k-run{fill:var(--runbg);stroke:var(--run)}
.msg-t{fill:var(--ink);font-weight:600}
.tl-base{stroke:var(--line);stroke-width:1}
.tl-now{stroke:var(--ink);stroke-width:1;stroke-dasharray:3 3}
.sg-down{fill:var(--failbg);stroke:var(--fail);stroke-width:.8}
.sg-valid{fill:var(--runbg);stroke:var(--run);stroke-width:.8}
.sg-wrong{fill:var(--holdbg);stroke:var(--hold);stroke-width:.8}
.sg-half{fill:var(--frame);stroke:var(--frame);stroke-width:.8}
.sg-na{fill:none;stroke:var(--mute);stroke-width:.8;stroke-dasharray:3 3}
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
`;

const LIVE = `
const D = ${JSON.stringify(DATA)};
const TL = ${JSON.stringify(TL)};
const NUM = "①②③④⑤⑥";
const params = new URLSearchParams(location.search);
let scn = D.scn[params.get("s")] ? params.get("s") : "storm";
const scnButtons = [...document.querySelectorAll("[data-scn-btn]")], scnLead = document.querySelector("[data-scn-lead]");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const ROWS = ["a1", "a3", "aw", "w1", "w2", "w3", "w4"];
const boxOf = (node) => (node[0] === "a" && node !== "app" ? "api" : node[0] === "w" ? "worker" : node === "q" || node === "dlq" ? "mq" : node);
const fmt = (v) => (typeof v === "number" ? v.toLocaleString() : v);

const cards = Object.keys(D.cards).map((id) => {
  const root = document.querySelector('[data-card="' + id + '"]'), C = D.cards[id];
  const q = (s) => root.querySelector(s), qa = (s) => [...root.querySelectorAll(s)];
  const byData = (attr) => Object.fromEntries(qa("[data-" + attr + "]").map((e) => [e.getAttribute("data-" + attr), e]));
  const boxes = byData("box"), lanes = byData("lane"), vals = byData("val"), arrows = byData("flow"), labels = byData("fl");
  const stats = byData("stat"), counts = byData("count"), msgs = byData("msg"), msgts = byData("msgt");
  const cellsOf = (k) => ({ rect: byData("cell-" + k), text: byData("cellt-" + k) });
  const cellSets = { a3: cellsOf("a3"), vk: cellsOf("vk") };
  const app1 = q("[data-app1]"), app2 = q("[data-app2]"), vk = q("[data-vk]"), vkNote = q("[data-vknote]"), post = q("[data-post]");
  const a1Note = q("[data-a1note]"), w2Note = q("[data-w2note]"), db = q("[data-db]"), relay = q("[data-relay]");
  const dlx = q("[data-dlx]"), dlq = q("[data-dlq]"), xdeath = q("[data-xdeath]"), alert = q("[data-alert]");
  const logG = q("[data-log]"), numsG = q("[data-nums]"), segG = q("[data-segs]"), tlNow = q("[data-tlnow]");
  const now = q("[data-now]"), steps = q("[data-steps]");
  steps.innerHTML = C.stages.map((s) => "<li>" + esc(s.title) + "</li>").join("");
  const items = [...steps.children];
  const X = (t) => TL.x0 + (t / (C.axis ? C.axis.max : 1)) * (TL.x1 - TL.x0);
  const laneY = Object.fromEntries(C.tl.map((l, i) => [l, TL.rows[i]]));
  let shownK = -1, shownDone = null;
  function tok(el, label, kind) { el.textContent = label; el.setAttribute("class", "t-tok k-" + (kind || "none")); }
  function cells(set, list, blinded) {
    for (let i = 0; i < 3; i++) {
      const v = list ? list[i] : null;
      set.rect[i].setAttribute("visibility", v ? "visible" : "hidden"); set.text[i].setAttribute("visibility", v ? "visible" : "hidden");
      set.text[i].textContent = v ? "#" + v : "";
      set.rect[i].setAttribute("class", "cell" + (v && blinded.includes(v) ? " bad" : ""));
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
      const val = { a1: s.a1, a3: [s.a3Note || (s.a3 ? "" : "비어 있음"), s.a3 ? "ok" : "none"], aw: s.aw, w1: s.w1, w2: s.w2, w3: s.w3, w4: s.w4 };
      if (s.a3 && s.a3.some((x) => s.blinded.includes(x))) val.a3[1] = "bad";
      for (const r of ROWS) {
        lanes[r].setAttribute("class", "lane" + (badRows.has(r) ? " bad" : hotRows.has(r) ? " on" : ""));
        if (C.off.includes(r)) tok(vals[r], "이 장면에선 안 씀", "none"); else tok(vals[r], val[r][0], val[r][1]);
      }
      a1Note.textContent = C.off.includes("a1") ? "" : s.a1Note; w2Note.textContent = C.off.includes("w2") ? "" : s.w2Note;
      cells(cellSets.a3, C.off.includes("a3") ? null : s.a3, s.blinded);
      tok(vk, s.vk[0], s.vk[1]); vkNote.textContent = s.vkNote; cells(cellSets.vk, s.zset, s.blinded); tok(post, s.post[0], s.post[1]);
      tok(db, s.db[0], s.db[1]); tok(relay, s.relay[0], s.relay[1]);
      tok(counts.ready, fmt(s.ready), s.ready ? "hold" : "none"); tok(counts.unacked, fmt(s.unacked), s.unacked ? "run" : "none");
      tok(counts.consumers, fmt(s.consumers), s.consumers ? "ok" : "bad");
      for (let i = 0; i < 5; i++) {
        const m = s.head[i];
        msgs[i].setAttribute("visibility", m ? "visible" : "hidden"); msgts[i].setAttribute("visibility", m ? "visible" : "hidden");
        msgts[i].textContent = m ? m[0] : ""; msgs[i].setAttribute("class", "msg" + (m && m[1] ? " k-" + m[1] : ""));
      }
      if (!C.off.includes("dlq")) { tok(dlx, s.dlx[0], s.dlx[1]); tok(dlq, s.dlq + "개", s.dlq ? "bad" : "none"); xdeath.textContent = s.xdeath; tok(alert, s.alert[0], s.alert[1]); }
      else { tok(dlx, "이 장면에선 안 씀", "none"); tok(dlq, "", "none"); xdeath.textContent = ""; tok(alert, "", "none"); }
      numsG.innerHTML = s.nums.length ? s.nums.map(([label, value, kind], i) =>
        '<text class="t-mute" x="590" y="' + (438 + i * 19) + '">' + esc(label) + '</text><text class="nm-v' + (kind ? " k-" + kind : "") + '" x="970" y="' + (438 + i * 19) + '" text-anchor="end">' + esc(value) + "</text>").join("")
        : '<text class="t-mute" x="590" y="438">아직 없음</text>';
      if (segG) {
        const upto = s.t;
        segG.innerHTML = C.segs.filter(([, from]) => from < upto).map(([lane, from, to, kind, label]) => {
          const y = laneY[lane], x1 = X(from), x2 = X(Math.min(to, upto));
          const thin = ["valid", "wrong", "down", "half", "na"].includes(kind);
          return '<rect class="sg-' + kind + '" x="' + x1 + '" y="' + (y - (thin ? 5 : 6)) + '" width="' + Math.max(1.5, x2 - x1) + '" height="' + (thin ? 10 : 12) + '" rx="2"/>'
            + (label && x2 - x1 > 30 ? '<text class="t-cap" x="' + (x1 + 4) + '" y="' + (y - 8) + '">' + esc(label) + "</text>" : "");
        }).join("");
        const showNow = upto > 0 && upto < C.axis.max;
        tlNow.setAttribute("visibility", showNow ? "visible" : "hidden");
        tlNow.setAttribute("x1", X(upto)); tlNow.setAttribute("x2", X(upto));
      }
      const lines = s.flows.map((f, i) => {
        const [from, to] = D.flows[f.id], bad = f.kind === "bad";
        const name = (x) => C.lanes[x] ? (x[0] === "w" ? "worker " : "api ") + C.lanes[x].replace(/ \\(.*\\)$/, "") : D.nodes[x];
        return '<text class="lg" x="20" y="' + (436 + i * 17) + '"><tspan class="lg-n' + (bad ? " bad" : "") + '">' + NUM[i] + '</tspan> <tspan class="lg-who">' + esc(name(from)) + " → " + esc(name(to)) + '</tspan>  <tspan class="lg-what' + (bad ? " bad" : "") + '">' + esc(f.text) + "</tspan></text>";
      });
      if (s.note) lines.push('<text class="lg" x="20" y="' + (436 + lines.length * 17) + '"><tspan class="lg-what">' + (s.flows.length ? "" : "요청 없음 · ") + esc(s.note) + "</tspan></text>");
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
        const boxes = [...svg.querySelectorAll("rect.box, rect.lane, rect.msg")].filter((e) => e.getAttribute("visibility") !== "hidden").map((e) => e.getBBox());
        const texts = [...svg.querySelectorAll("text")].filter((t) => t.textContent.trim() && t.closest("[visibility=hidden]") === null && t.getAttribute("visibility") !== "hidden").map((t) => ({ t, b: t.getBBox() }));
        const cellsR = [...svg.querySelectorAll("rect.cell")].filter((e) => e.getAttribute("visibility") !== "hidden").map((e) => e.getBBox());
        const where = c.root.dataset.card + " 단계 " + (k + 1);
        for (const { t, b } of texts) {
          if (t.closest(".fl")) continue;
          const own = boxes.filter((r) => inside(r, b.x + 1, b.y + b.height / 2)).sort((p, q) => p.width * p.height - q.width * q.height)[0];
          if (own && b.x + b.width > own.x + own.width - (t.classList.contains("msg-t") ? 1 : 4)) { problems++; console.error("넘침", where, JSON.stringify(t.textContent)); }
          if (!own && !t.closest("[data-segs]") && b.y < 536) { problems++; console.error("상자 밖", where, JSON.stringify(t.textContent)); }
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
  title: "Valkey 멈춤과 캐시 리스너",
  css,
  body: `<h1>Spring Fig 8 · Valkey 가 멈춘 동안 캐시 리스너: 리스너 멈춤, 써킷브레이커로 다시 켜기, DLQ</h1>
<p class="lead">설계만 정리한 그림입니다(실험 코드 없음). 왼쪽부터 이웃 앱 | api pod(파란 영역) · worker pod(주황 영역) | 저장소 Valkey · PostgreSQL(초록 영역) · RabbitMQ(보라 영역)입니다. 운영에서는 api pod 와 worker pod 가 따로 뜨고, 실습 코드는 둘을 한 JVM 에서 돌립니다. 아래 왼쪽은 그 단계에 오간 요청, 오른쪽은 숫자, 맨 아래는 시간축입니다.</p>
<div class="scn">${Object.entries(SCENARIOS).map(([k, s]) => `<button data-scn-btn="${k}">${s.label}</button>`).join("")}</div>
<p class="scn-lead" data-scn-lead></p>
${controls([0.5, 1, 2], 1)}
<div class="figs">
${CARDS.map(card).join("\n")}
</div>
<ul class="legend">
<li><i style="background:var(--runbg);border-color:var(--run);border-radius:2px"></i>파란 화살표 · 이번 단계에 오간 요청</li>
<li><i style="background:var(--failbg);border-color:var(--fail);border-radius:2px"></i>빨간 화살표 · 응답 없음 · 되돌림 · 버림 · 순서 뒤집힘</li>
<li><i style="background:var(--conn);border-color:var(--conn);border-radius:2px"></i>목록 칸 · 들어 있는 글</li>
<li><i style="background:var(--fail);border-color:var(--fail);border-radius:2px"></i>목록 칸 · 가려졌는데 남은 글</li>
<li><i style="background:var(--failbg);border-color:var(--fail);border-radius:2px"></i>큐 칸 · 지금 문제인 메시지</li>
</ul>
<p class="cap">설계만 정리한 단계라 숫자는 실험이 아니라 계산과 추정입니다. 가정: 이벤트 초당 ${P.eventsPerSec}건, Valkey 명령 타임아웃 200ms, 리스너 prefetch 1 · 컨슈머 1개, 한 메시지 1~3ms(추정, 초당 300~1,000개), api 회로 valkey 는 lab step07 설정(5초 열림, half-open 3번)이고 노트 08 의 부하라면 약 0.2초에 열림(계산), worker 회로 cacheListener 는 최근 10번 중 5번 이상 · 50% 실패면 열림, 5초 열림, half-open 3번, 열림 → half-open 자동. 이 시각표에서 api 회로는 ${TEXT.apiClose}, worker 회로는 ${TEXT.workerClose}에 닫혀 가려진 7012 가 ${TEXT.window} 보입니다. 다시 켜기 대기(0~약 5초)와 7012 앞에 밀린 메시지(0~1,500개 ÷ 초당 300~1,000개 = 0~5초)를 더하면 최악 ${TEXT.worst}입니다(추정). 컨슈머 둘 장면의 "읽기마다 DB 한 번 더"는 lab 코드(요약을 DB 에서 읽을 때 가려진 글을 거름)를 따라간 결과입니다. 스페이스로 재생/멈춤, ← →로 한 단계씩 옮깁니다.</p>
<script>${LIVE}${playerScript({ seconds: SECONDS, speed: 1, stillAt: SECONDS - 0.2, step: STAGE_SECONDS })}</script>`,
});
console.log("ok", CARDS.length, "cards,", maxStages, "stages max");
