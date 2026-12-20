// Problems 06 그림 세 장. node build.mjs → 1-flow.svg, 2-why-lua.svg, 3-outbox-limit.svg
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = dirname(fileURLToPath(import.meta.url));
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

// 상자: 가운데 정렬 여러 줄. kind = plain | bad | new | good
function box(x, y, w, h, lines, kind = "plain") {
  const lh = 16, top = y + h / 2 - ((lines.length - 1) * lh) / 2 + 5;
  return `<rect class="b ${kind}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>` +
    lines.map((t, i) => `<text class="bt ${i ? "small" : ""}" x="${x + w / 2}" y="${top + i * lh}" text-anchor="middle">${esc(t)}</text>`).join("");
}
// 키 상자: 왼쪽 정렬, 키 이름은 고정폭
const key = (x, y, w, name, note, kind = "plain") =>
  `<rect class="b ${kind}" x="${x}" y="${y}" width="${w}" height="34" rx="6"/>` +
  `<text class="mono" x="${x + 10}" y="${y + 15}">${esc(name)}</text><text class="bt small" x="${x + 10}" y="${y + 29}">${esc(note)}</text>`;
function diamond(cx, cy, w, h, text) {
  return `<path class="b plain" d="M${cx} ${cy - h / 2}L${cx + w / 2} ${cy}L${cx} ${cy + h / 2}L${cx - w / 2} ${cy}Z"/><text class="bt" x="${cx}" y="${cy + 5}" text-anchor="middle">${esc(text)}</text>`;
}
const arrow = (pts, label = "", lx, ly, anchor = "middle") =>
  `<path class="a" d="M${pts.map((p) => p.join(" ")).join("L")}" marker-end="url(#head)"/>` +
  (label ? `<text class="al" x="${lx}" y="${ly}" text-anchor="${anchor}">${esc(label)}</text>` : "");
const title = (x, y, t) => `<text class="title" x="${x}" y="${y}">${esc(t)}</text>`;
const text = (x, y, t, cls = "al", anchor = "start") => `<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${esc(t)}</text>`;
const legend = (y, items) => `<g transform="translate(20 ${y})">` + items.map(([kind, label, x]) =>
  `<rect class="b ${kind}" x="${x}" y="-11" width="14" height="12" rx="3"/><text class="al" x="${x + 20}" y="0">${esc(label)}</text>`).join("") + "</g>";

const STYLE = `<defs>
<marker id="head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="ah"/></marker>
</defs>
<style>
svg{--bg:#ffffff;--ink:#1d1d1b;--mute:#6b6a65;--line:#d9d7cf;--box:#fbfaf7;--bad:#d4483b;--badbg:#fbe4e1;--new:#2f6fe4;--newbg:#e3ecfd;--good:#1f9d6b;--goodbg:#e1f5ec}
@media (prefers-color-scheme:dark){svg{--bg:#0d1117;--ink:#e6edf3;--mute:#9198a1;--line:#3d444d;--box:#161b22;--bad:#f07467;--badbg:#3d1f1b;--new:#6c9cff;--newbg:#1d2a45;--good:#3cc28d;--goodbg:#173328}}
text{font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;fill:var(--ink)}
.title{font-size:16px;font-weight:700}.bt{font-size:13px;font-weight:600}.bt.small{font-size:11.5px;font-weight:400;fill:var(--mute)}.al{font-size:11.5px;fill:var(--mute)}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;font-weight:600;fill:var(--ink)}
.b{fill:var(--box);stroke:var(--line);stroke-width:1.4}.b.bad{fill:var(--badbg);stroke:var(--bad)}.b.new{fill:var(--newbg);stroke:var(--new)}.b.good{fill:var(--goodbg);stroke:var(--good)}
.zone{fill:none;stroke:var(--line);stroke-width:1.4;stroke-dasharray:5 4}
.a{fill:none;stroke:var(--mute);stroke-width:1.5}.ah{fill:var(--mute)}.sep{stroke:var(--line)}.grid{stroke:var(--line);stroke-width:1}
.s-count{fill:none;stroke:var(--good);stroke-width:2.5}.s-outbox{fill:none;stroke:var(--new);stroke-width:2.5}.s-drop{fill:none;stroke:var(--bad);stroke-width:2.5}
.d-count{fill:var(--good)}.d-outbox{fill:var(--new)}.d-drop{fill:var(--bad)}.cap{stroke:var(--new);stroke-width:1;stroke-dasharray:4 3}
</style>`;
const svg = (file, W, H, label, body) => {
  writeFileSync(join(OUT, file), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}">
${STYLE}
<rect width="${W}" height="${H}" fill="var(--bg)"/>
${body}
</svg>
`);
  console.log("wrote", file);
};

// ── 1. 전체 흐름 ──
{
  const W = 860, H = 470, RX = 210, RW = 270, KX = RX + 14, KW = RW - 28, CX = 560, CW = 280;
  const ky = [92, 136, 180, 224, 288];
  svg("1-flow.svg", W, H,
    "수집 API는 Lua 스크립트를 한 번 실행해 Redis에 중복 확인 키, 광고별·지면별 시간 합계, 광고 목록, outbox를 함께 기록하고 바로 응답한다. OutboxRelay가 outbox를 꺼내 외부 파트너로 보내고, 일 배치가 지난 날짜를 MySQL로 옮긴다. 리포트는 그제까지 MySQL, 어제와 오늘은 Redis에서 읽는다.",
    [
      title(20, 32, "요청 한 번에 Lua 한 번, 나머지는 요청 밖에서"),
      box(20, 64, 140, 46, ["클라이언트", "event_id 를 붙여 재시도"]),
      arrow([[90, 110], [90, 150]]),
      box(20, 150, 140, 56, ["수집 API", "Lua 한 번 실행 후", "바로 200 응답"], "new"),
      arrow([[160, 178], [RX, 178]]),
      // Redis
      `<rect class="zone" x="${RX}" y="56" width="${RW}" height="280" rx="10"/>`,
      text(RX + 14, 78, "Redis", "bt"),
      key(KX, ky[0], KW, "dedup:{type}:{event_id}", "중복 확인 · 10분 뒤 만료"),
      key(KX, ky[1], KW, "hourly:ad:{ad_id}:{date}", "광고별 시간 합계 (지면별로 나눠 저장)"),
      key(KX, ky[2], KW, "hourly:placement:{id}:{date}", "지면별 시간 합계"),
      key(KX, ky[3], KW, "hourly:ads:{date}", "그날 집계된 광고 목록 (배치용)"),
      text(KX, 278, "여기까지 집계: 8일 뒤 00시에 만료", "al"),
      key(KX, ky[4], KW, "outbox:events", "파트너로 보낼 이벤트 · 상한 있음", "new"),
      // 오른쪽: 배치와 MySQL
      box(CX, 64, CW, 50, ["일 배치 (매일 00:10)", "최근 3일을 덮어쓰기, 다시 돌려도 같다"]),
      arrow([[RX + RW, ky[1] + 17], [520, ky[1] + 17], [520, 89], [CX, 89]], "광고 목록 → 광고별 Hash", 526, 124, "start"),
      arrow([[CX + CW / 2, 114], [CX + CW / 2, 150]]),
      box(CX, 150, CW, 46, ["MySQL hourly_ad_stats", "(광고, 지면, 시각) 하나에 한 행"]),
      // 오른쪽: relay 와 파트너
      box(CX, 236, CW, 50, ["OutboxRelay (200ms 마다)", "가상 스레드로 동시에 전송"], "new"),
      arrow([[RX + RW, ky[4] + 17], [520, ky[4] + 17], [520, 261], [CX, 261]]),
      arrow([[CX + CW / 2, 286], [CX + CW / 2, 318]]),
      box(CX, 318, CW, 44, ["외부 파트너", "eventId 로 중복을 거른다"]),
      text(CX, 380, "실패하면 지우지 않고 30초 뒤 다시 보낸다.", "al"),
      text(CX, 396, "10번 실패하면 outbox:dead 로 옮긴다.", "al"),
      // 리포트
      box(20, 260, 140, 60, ["리포트 API", "어제 00시를 경계로", "두 곳을 이어 붙인다"], "good"),
      arrow([[RX, 290], [160, 290]], "어제·오늘", 180, 310),
      `<path class="a" d="M${CX} 185H500V420H90V320" marker-end="url(#head)"/>`,
      text(300, 412, "그제까지", "al", "middle"),
      legend(H - 14, [["new", "이번 설계의 핵심", 0], ["good", "두 저장소를 합쳐 읽는 곳", 150]]),
    ].join(""));
}

// ── 2. 왜 Lua 하나로 묶나 ──
{
  const W = 860, H = 350, bh = 60, ys = [62, 204];
  const row = (y, items) => items.map(([x, w, lines, kind], i) =>
    box(x, y, w, bh, lines, kind) + (i < items.length - 1 ? arrow([[x + w, y + bh / 2], [items[i + 1][0], y + bh / 2]]) : "")).join("");
  svg("2-why-lua.svg", W, H,
    "SET NX 와 HINCRBY 를 따로 보내면 그 사이에 서버가 죽었을 때 재시도가 중복으로 걸러져 이벤트가 사라진다. 한 스크립트로 묶으면 Redis 는 스크립트를 끝까지 실행하거나 아예 실행하지 않으므로, 재시도해도 정확히 한 번 집계된다.",
    [
      title(20, 36, "명령을 따로 보낼 때"),
      row(ys[0], [
        [20, 150, ["SET NX dedup", "중복 아님 → 키 생성"]],
        [196, 150, ["서버가 죽는다", "HINCRBY 는 못 보냄"], "bad"],
        [372, 140, ["클라이언트 재시도", "같은 event_id"]],
        [538, 140, ["SET NX 실패", "중복으로 판단"], "bad"],
        [704, 136, ["집계 0번", "이벤트가 사라진다"], "bad"],
      ]),
      `<line class="sep" x1="20" y1="${ys[1] - 52}" x2="${W - 20}" y2="${ys[1] - 52}"/>`,
      title(20, ys[1] - 22, "Lua 스크립트 하나로 묶을 때"),
      row(ys[1], [
        [20, 150, ["record_event.lua", "확인·집계·outbox 를 한 번에"], "new"],
        [196, 150, ["서버가 죽는다", "스크립트는 다 돌았거나", "아직 시작 전"]],
        [372, 140, ["클라이언트 재시도", "같은 event_id"]],
        [538, 140, ["다 돌았으면 0 반환", "시작 전이면 지금 집계"]],
        [704, 136, ["정확히 1번 집계", "응답은 둘 다 200"], "good"],
      ]),
      text(20, ys[1] + bh + 28, "Redis 는 스크립트를 실행하는 동안 다른 명령을 끼워 넣지 않는다. 앱 서버가 죽어도 Redis 쪽 스크립트가 반쯤 실행된 채로 남지 않는다.", "al"),
      legend(H - 14, [["bad", "이벤트가 사라지는 경로", 0], ["new", "한 번에 실행", 170], ["good", "결과", 290]]),
    ].join(""));
}

// ── 3. outbox 상한: 테스트 값(상한 5건, 이벤트 8건) ──
{
  const W = 860, H = 400, CAP = 5, N = 8;
  const steps = Array.from({ length: N + 1 }, (_, i) => ({ i, count: i, outbox: Math.min(i, CAP), dropped: Math.max(0, i - CAP) }));
  // 차트 영역
  const X0 = 470, X1 = 770, Y0 = 290, Y1 = 90, sx = (i) => X0 + (i / N) * (X1 - X0), sy = (v) => Y0 - (v / N) * (Y0 - Y1);
  const line = (k, cls) => `<path class="${cls}" d="M${steps.map((s) => `${sx(s.i)} ${sy(s[k])}`).join("L")}"/>` +
    steps.filter((s) => s.i).map((s) => `<circle class="${cls.replace("s-", "d-")}" cx="${sx(s.i)}" cy="${sy(s[k])}" r="3"/>`).join("");
  const grid = Array.from({ length: N + 1 }, (_, v) => v % 2 === 0
    ? `<line class="grid" x1="${X0}" y1="${sy(v)}" x2="${X1}" y2="${sy(v)}"/>${text(X0 - 8, sy(v) + 4, v, "al", "end")}` : "").join("");
  const xt = steps.filter((s) => s.i).map((s) => text(sx(s.i), Y0 + 18, s.i, "al", "middle")).join("");
  svg("3-outbox-limit.svg", W, H,
    "Lua 스크립트는 outbox 길이가 상한보다 짧을 때만 이벤트를 넣고, 상한에 닿으면 outbox:dropped 만 늘린다. 집계는 상한과 관계없이 계속된다. 테스트에서 상한 5건에 이벤트 8건을 넣으면 outbox 5건, 포기 3건, 집계 8건이다.",
    [
      title(20, 32, "파트너 전송이 막혀도 집계는 멈추지 않는다"),
      box(20, 62, 180, 46, ["이벤트 도착", "파트너로 보낼 이벤트"]),
      arrow([[110, 108], [110, 130]]),
      box(20, 130, 180, 46, ["집계 (HINCRBY)", "상한과 관계없이 항상"], "good"),
      arrow([[110, 176], [110, 200]]),
      diamond(110, 236, 190, 70, "outbox 길이 < 상한?"),
      arrow([[205, 236], [250, 236], [250, 200], [270, 200]], "예", 236, 228),
      box(270, 178, 160, 46, ["XADD outbox:events", "나중에 relay 가 보냄"], "new"),
      arrow([[110, 271], [110, 300]], "아니오", 128, 290, "start"),
      box(20, 300, 180, 46, ["INCR outbox:dropped", "전송만 포기하고 센다"], "bad"),
      text(230, 300, "상한이 없으면 전송이 막힌 동안 outbox 가", "al"),
      text(230, 316, "Redis 메모리를 채워 집계까지 멈춘다.", "al"),
      text(230, 340, "기본 상한 500만 건 (설정값)", "al"),
      // 차트
      text(X0 - 30, 62, "테스트: 상한 5건, 파트너가 막힌 채 이벤트 8건", "bt"),
      grid,
      `<line class="cap" x1="${X0}" y1="${sy(CAP)}" x2="${X1}" y2="${sy(CAP)}"/>`,
      text(X0 + 4, sy(CAP) - 6, "상한 5", "al"),
      line("count", "s-count"), line("outbox", "s-outbox"), line("dropped", "s-drop"),
      xt, text((X0 + X1) / 2, Y0 + 36, "받은 이벤트 수", "al", "middle"),
      text(sx(N) + 8, sy(8) + 4, "집계 8"), text(sx(N) + 8, sy(5) + 4, "outbox 5"), text(sx(N) + 8, sy(3) + 4, "포기 3"),
      legend(H - 14, [["good", "집계", 0], ["new", "outbox 에 남은 이벤트", 60], ["bad", "전송을 포기한 건수", 220]]),
    ].join(""));
}
