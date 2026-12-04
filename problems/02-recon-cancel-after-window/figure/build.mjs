// Problems 02 그림: 수정 전 · 후를 한 장에 비교하는 2D 타임라인. node build.mjs → figure.svg
// 상태와 결과 문구는 model.mjs 로 계산한다.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APPROVED, CANCELED, QUERIED, WINDOW_END, hms, sec, seen, stateAt } from "./model.mjs";

const W = 760, LEFT = 150, RIGHT = 640;
const FROM = sec("19:48:00"), TO = sec("20:01:00");
const x = (t) => LEFT + ((t - FROM) / (TO - FROM)) * (RIGHT - LEFT);
const r = (n) => Math.round(n * 10) / 10;

function lane(y, label, sub, until, kind) {
  const state = stateAt(until);
  const late = CANCELED > until; // 이 쪽이 못 보는 취소
  const out = [];
  out.push(`<text class="lbl" x="16" y="${y + 4}">${label}</text><text class="sub" x="16" y="${y + 20}">${sub}</text>`);
  out.push(`<line class="track" x1="${LEFT}" y1="${y}" x2="${RIGHT}" y2="${y}"/>`);
  out.push(`<line class="seen ${kind}" x1="${r(x(APPROVED))}" y1="${y}" x2="${r(x(until))}" y2="${y}"/>`);
  out.push(`<circle class="ev ok" cx="${r(x(APPROVED))}" cy="${y}" r="6"/>`);
  out.push(late
    ? `<g class="missed"><circle cx="${r(x(CANCELED))}" cy="${y}" r="6"/></g>`
    : `<g class="cancel"><circle cx="${r(x(CANCELED))}" cy="${y}" r="6"/><path d="M${r(x(CANCELED) - 3)} ${y - 3}l6 6m0 -6l-6 6"/></g>`);
  out.push(`<text class="state ${state === "취소" ? "bad" : "good"}" x="${RIGHT + 18}" y="${y + 5}">${state}</text>`);
  return { svg: out.join(""), state };
}

function panel(y, title, which) {
  const n = lane(y + 46, "나이스페이 응답", which === "before" ? `조회 시각 ${hms(QUERIED)}의 상태` : `구간 끝 ${hms(WINDOW_END)}으로 되돌림`, seen[which].nicepay, "nice");
  const d = lane(y + 104, "우리 DB 조회", `payment_completed_on ≤ ${hms(WINDOW_END)}`, seen[which].db, "db");
  const same = n.state === d.state;
  const result = same ? `${n.state} = ${d.state} → 일치 (취소는 다음 실행에서 대사)` : `${n.state} ≠ ${d.state} → "나이스페이 1건 더 많음" 알림`;
  return `<text class="title" x="16" y="${y + 12}">${title}</text>` + n.svg + d.svg +
    `<text class="result ${same ? "good" : "bad"}" x="${LEFT}" y="${y + 146}">${result}</text>`;
}

const TOP = 58, H = 470;
const guides = [[WINDOW_END, "구간 끝"], [QUERIED, "조회"]].map(([t, name]) =>
  `<line class="guide" x1="${r(x(t))}" y1="${TOP - 6}" x2="${r(x(t))}" y2="${H - 64}"/>` +
  `<text class="gl" x="${r(x(t))}" y="${TOP - 26}" text-anchor="middle">${name}</text><text class="gt" x="${r(x(t))}" y="${TOP - 12}" text-anchor="middle">${hms(t)}</text>`).join("");
const gap = `<rect class="gap" x="${r(x(WINDOW_END))}" y="${TOP - 6}" width="${r(x(QUERIED) - x(WINDOW_END))}" height="${H - 64 - TOP + 6}"/>`;
const axis = [sec("19:50:00"), sec("19:55:00"), sec("20:00:00")].map((t) =>
  `<line class="tick" x1="${r(x(t))}" y1="${H - 64}" x2="${r(x(t))}" y2="${H - 58}"/><text class="sub" x="${r(x(t))}" y="${H - 44}" text-anchor="middle">${hms(t).slice(0, 5)}</text>`).join("");
const legend = `<g transform="translate(16 ${H - 18})">
<circle class="ev ok" cx="6" cy="-4" r="6"/><text class="sub" x="18" y="0">승인 ${hms(APPROVED)}</text>
<g class="cancel" transform="translate(130 0)"><circle cx="6" cy="-4" r="6"/><path d="M3 -7l6 6m0 -6l-6 6"/></g><text class="sub" x="148" y="0">취소 ${hms(CANCELED)} (반영됨)</text>
<g class="missed" transform="translate(300 0)"><circle cx="6" cy="-4" r="6"/></g><text class="sub" x="318" y="0">이 시점 기준으로는 아직 없는 취소</text>
<rect class="gap" x="560" y="-12" width="14" height="14"/><text class="sub" x="580" y="0">약 2분 경합 창</text></g>`;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="수정 전에는 나이스페이가 조회 시각 기준으로 취소를 반영하고 우리 DB 는 구간 끝까지만 읽어 불일치. 수정 후에는 나이스페이도 구간 끝 기준으로 되돌려 일치.">
<style>
svg{--bg:#ffffff;--ink:#1d1d1b;--mute:#6b6a65;--line:#d9d7cf;--nice:#2f6fe4;--db:#1f9d6b;--bad:#d4483b;--gap:#fdf0dc}
@media (prefers-color-scheme:dark){svg{--bg:#0d1117;--ink:#e6edf3;--mute:#9198a1;--line:#3d444d;--nice:#6c9cff;--db:#3cc28d;--bad:#f07467;--gap:#3b2c17}}
text{font-family:-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;fill:var(--ink)}
.title{font-size:16px;font-weight:700}.lbl{font-size:14px;font-weight:600}.sub,.gt{font-size:12px;fill:var(--mute)}.gl{font-size:12px;font-weight:600}
.state{font-size:15px;font-weight:700}.result{font-size:14px;font-weight:600}.good{fill:var(--db)}.bad{fill:var(--bad)}
.track{stroke:var(--line);stroke-width:2}.seen{stroke-width:6;stroke-linecap:round}.seen.nice{stroke:var(--nice)}.seen.db{stroke:var(--db)}
.ev{stroke:var(--bg);stroke-width:2}.ev.ok{fill:var(--ink)}
.cancel circle{fill:var(--bad);stroke:var(--bg);stroke-width:2}.cancel path{stroke:#fff;stroke-width:1.8}
.missed circle{fill:var(--bg);stroke:var(--mute);stroke-width:1.6;stroke-dasharray:3 2}
.guide{stroke:var(--mute);stroke-dasharray:4 3}.gap{fill:var(--gap)}.tick{stroke:var(--mute)}.sep{stroke:var(--line)}
</style>
<rect width="${W}" height="${H}" fill="var(--bg)"/>
${gap}${guides}
${panel(TOP + 8, "수정 전", "before")}
<line class="sep" x1="16" y1="${TOP + 176}" x2="${W - 16}" y2="${TOP + 176}"/>
${panel(TOP + 196, "수정 후 · 나이스페이 응답을 구간 끝 시점으로 되돌려 비교", "after")}
${axis}
${legend}
</svg>
`;
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "figure.svg"), svg);
console.log("wrote figure.svg");
