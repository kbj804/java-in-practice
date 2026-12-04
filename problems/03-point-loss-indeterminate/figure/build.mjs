// Problems 03 그림: 포인트 차감 결과를 모를 때의 흐름, 수정 전 · 후. node build.mjs → figure.svg
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const W = 860, H = 560;
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

// 상자: 가운데 정렬 여러 줄. kind = plain | bad | new | good | note
function box(x, y, w, h, lines, kind = "plain") {
  const lh = 16, top = y + h / 2 - ((lines.length - 1) * lh) / 2 + 5;
  return `<rect class="b ${kind}" x="${x}" y="${y}" width="${w}" height="${h}" rx="8"/>` +
    lines.map((t, i) => `<text class="bt ${i ? "small" : ""}" x="${x + w / 2}" y="${top + i * lh}" text-anchor="middle">${esc(t)}</text>`).join("");
}
function diamond(cx, cy, w, h, text) {
  return `<path class="b plain" d="M${cx} ${cy - h / 2}L${cx + w / 2} ${cy}L${cx} ${cy + h / 2}L${cx - w / 2} ${cy}Z"/><text class="bt" x="${cx}" y="${cy + 5}" text-anchor="middle">${esc(text)}</text>`;
}
const arrow = (pts, label = "", lx, ly, cls = "") =>
  `<path class="a ${cls}" d="M${pts.map((p) => p.join(" ")).join("L")}" marker-end="url(#head${cls ? "-" + cls : ""})"/>` +
  (label ? `<text class="al" x="${lx}" y="${ly}" text-anchor="middle">${esc(label)}</text>` : "");
const title = (y, t) => `<text class="title" x="20" y="${y}">${esc(t)}</text>`;

// ── 수정 전 (한 줄) ──
const r1 = 52, bh = 46;
const before = [
  title(36, "수정 전"),
  box(20, r1, 110, bh, ["주문 생성"]),
  arrow([[130, r1 + 23], [156, r1 + 23]]),
  box(156, r1, 150, bh, ["포인트 차감 요청"]),
  arrow([[306, r1 + 23], [332, r1 + 23]]),
  box(332, r1, 170, bh, ["응답 타임아웃", "포인트 서버는 차감 완료"], "bad"),
  arrow([[502, r1 + 23], [528, r1 + 23]]),
  box(528, r1, 150, bh, ["transfer_id 모름", "→ 환불 건너뜀"], "bad"),
  arrow([[678, r1 + 23], [704, r1 + 23]]),
  box(704, r1, 136, bh, ["결제실패로 종결", "포인트만 빠짐 · 알림 없음"], "bad"),
].join("");

// ── 수정 후 ──
const r2 = 168;
const after = [
  `<line class="sep" x1="20" y1="${r2 - 46}" x2="${W - 20}" y2="${r2 - 46}"/>`,
  title(r2 - 16, "수정 후"),
  box(20, r2, 110, bh, ["주문 생성"]),
  arrow([[130, r2 + 23], [156, r2 + 23]]),
  box(156, r2, 150, bh, ["결제요청 상태 선커밋", "차감 직전, 의도를 남김"], "new"),
  arrow([[306, r2 + 23], [332, r2 + 23]]),
  box(332, r2, 170, bh, ["포인트 차감 요청", "타임아웃 45s"]),
  arrow([[502, r2 + 23], [528, r2 + 23]]),
  box(528, r2, 150, bh, ["5xx · 타임아웃 = '불명'", "결제요청 상태 그대로 둠"], "new"),
  arrow([[678, r2 + 23], [704, r2 + 23]]),
  box(704, r2, 136, bh, ["리컨실 예약", "+ 발생 알림"], "new"),
  // 리컨실러
  arrow([[772, r2 + bh], [772, r2 + 76]]),
  box(560, r2 + 76, 280, 56, ["리컨실러 (API 프로세스 안 백그라운드)", "30초 간격 재시도 + 10분 타이머 스캔 · 주문별 락"], "new"),
  arrow([[560, r2 + 104], [520, r2 + 104]]),
  box(300, r2 + 82, 220, 44, ["request_key 로 포인트 원장 조회", "(주문번호로 만든 멱등 키)"]),
  arrow([[300, r2 + 104], [250, r2 + 104]]),
  diamond(190, r2 + 104, 120, 54, "차감됐나?"),
  // 갈림: 차감됨(왼쪽) / 차감 없음(오른쪽)
  `<path class="a" d="M190 ${r2 + 131}V${r2 + 148}M190 ${r2 + 148}H520"/>`,
  arrow([[190, r2 + 148], [190, r2 + 168]]),
  arrow([[520, r2 + 148], [520, r2 + 168]]),
  `<text class="al" x="198" y="${r2 + 162}">차감됨</text><text class="al" x="528" y="${r2 + 162}">차감 없음</text>`,
  box(40, r2 + 168, 300, 46, ["포인트 환불 → 카드 취소 → 재고 원복 → 결제실패", "단계마다 실패하면 결제요청 유지, 다음 주기 재시도"], "good"),
  box(370, r2 + 168, 300, 46, ["15분 유예 안이면 보류 (서버가 아직 커밋 전일 수 있다)", "지나면 카드 취소 → 재고 원복 → 결제실패"], "good"),
].join("");

// ── 최후 그물 ──
const r3 = r2 + 262;
const net = [
  `<line class="sep" x1="20" y1="${r3 - 26}" x2="${W - 20}" y2="${r3 - 26}"/>`,
  title(r3 - 4, "최후 그물: 결제실패 레스큐 스캔"),
  box(20, r3 + 10, 250, 56, ["10분마다 최근 3일", "결제실패 + 포인트 사용 주문"]),
  arrow([[270, r3 + 38], [300, r3 + 38]]),
  box(300, r3 + 10, 220, 56, ["포인트 원장과 대사", "원인이 아니라 결과(원장) 기준"]),
  arrow([[520, r3 + 38], [550, r3 + 38]]),
  box(550, r3 + 10, 290, 56, ["미환불이면 남은 금액만 환불 + PG 잔여 취소 + Slack", "'차감 없음'은 8분 이상 간격 두 번 봐야 확정"], "good"),
].join("");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="포인트 차감 결과를 모를 때 수정 전에는 환불 없이 결제실패로 끝나 포인트가 유실됐다. 수정 후에는 결제요청 상태를 먼저 남기고 리컨실러가 포인트 원장을 조회해 환불·취소로 수렴하며, 결제실패 레스큐 스캔이 최후 그물로 남은 차감을 되돌린다.">
<defs>
<marker id="head" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" class="ah"/></marker>
</defs>
<style>
svg{--bg:#ffffff;--ink:#1d1d1b;--mute:#6b6a65;--line:#d9d7cf;--box:#fbfaf7;--bad:#d4483b;--badbg:#fbe4e1;--new:#2f6fe4;--newbg:#e3ecfd;--good:#1f9d6b;--goodbg:#e1f5ec}
@media (prefers-color-scheme:dark){svg{--bg:#0d1117;--ink:#e6edf3;--mute:#9198a1;--line:#3d444d;--box:#161b22;--bad:#f07467;--badbg:#3d1f1b;--new:#6c9cff;--newbg:#1d2a45;--good:#3cc28d;--goodbg:#173328}}
text{font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;fill:var(--ink)}
.title{font-size:16px;font-weight:700}.bt{font-size:13px;font-weight:600}.bt.small{font-size:11.5px;font-weight:400;fill:var(--mute)}.al{font-size:11.5px;fill:var(--mute)}
.b{fill:var(--box);stroke:var(--line);stroke-width:1.4}.b.bad{fill:var(--badbg);stroke:var(--bad)}.b.new{fill:var(--newbg);stroke:var(--new)}.b.good{fill:var(--goodbg);stroke:var(--good)}
.a{fill:none;stroke:var(--mute);stroke-width:1.5}.ah{fill:var(--mute)}.sep{stroke:var(--line)}
</style>
<rect width="${W}" height="${H}" fill="var(--bg)"/>
${before}${after}${net}
<g transform="translate(20 ${H - 14})"><rect class="b new" x="0" y="-11" width="14" height="12" rx="3"/><text class="al" x="20" y="0">이번에 추가한 상태 · 경로</text>
<rect class="b bad" x="190" y="-11" width="14" height="12" rx="3"/><text class="al" x="210" y="0">유실 경로</text>
<rect class="b good" x="300" y="-11" width="14" height="12" rx="3"/><text class="al" x="320" y="0">취소 + 환불로 수렴 (재주문은 정상 경로로)</text></g>
</svg>
`;
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "figure.svg"), svg);
console.log("wrote figure.svg");
