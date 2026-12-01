// 8단계 그림의 모델: Valkey 가 멈춘 동안 worker 의 캐시 리스너(PostCacheListener)를 어떻게 둘지.
// 이 단계는 실험 코드 없이 설계만 정리한다. 시각은 아래 규칙으로 손으로 따라간 계산이고, 처리 속도는 추정이다.
// 그림의 숫자는 모두 이 파일의 P 와 traceCb 로 계산하고, build.mjs 가 그 값이 그림에 그대로 있는지 검사한다.
//
// 가정 (lab step07 설정 그대로인 것과 새로 정한 것)
//   Valkey 명령 타임아웃 200ms (spring.data.redis.timeout). Valkey 는 docker pause 처럼 응답만 30초 멈춘다
//   이벤트 초당 50건 (글 쓰기 · 수정 · 블라인드), 릴레이 1초마다 (outbox.relay.interval)
//   리스너: prefetch 1, 컨슈머 1개, ackMode AUTO. 한 메시지 처리 1~3ms (추정) → 초당 300~1,000개
//   api 회로 valkey: 최근 20번 중 10번 이상 · 50% 실패면 열림, 5초 열림, half-open 3번 (step07). 약 0.2초에 열림(노트 08, 계산)
//   worker 회로 cacheListener (새로): 최근 10번 중 5번 이상 · 50% 실패면 열림, 5초 열림, half-open 3번, 열림 → half-open 자동
//   시험 한 번: Valkey 가 멈춰 있으면 200ms 뒤 실패, 돌아왔으면 ~2ms 에 성공. half-open 3번 중 실패가 50% 이상이면 다시 열림
//   글 요약 post:{id} · 목록 region:{id}:latest 의 TTL 10분 + 지터 0~2분 (cache.post · cache.feed)

export const STAGE_SECONDS = 1.7;

export const P = {
  eventsPerSec: 50, outageMs: 30000, timeoutMs: 200, okMs: 2, rate: [300, 1000],
  openWaitMs: 5000, shortOpenWaitMs: 1000, halfOpenCalls: 3, workerMinCalls: 5, apiOpenAtMs: 200,
  inlineTries: 3, ttlMin: 10, jitterMin: 2, axisMs: 45000,
};

/** 회로 하나를 손으로 따라간다. concurrent 면 half-open 시험 3번이 동시에(api 요청 스레드 여럿), 아니면 하나씩(컨슈머 하나). */
export function traceCb({ openAt, waitMs, concurrent }) {
  const segs = [["closed", 0, openAt]], trials = [];
  let t = openAt, failedCalls = 0;
  for (let guard = 0; guard < 200; guard++) {
    segs.push(["open", t, t + waitMs]);
    t += waitMs;
    trials.push(t);
    let fails = 0, end = t;
    if (concurrent) {
      const ok = t >= P.outageMs;
      fails = ok ? 0 : P.halfOpenCalls;
      end = t + (ok ? P.okMs : P.timeoutMs);
    } else {
      for (let i = 0; i < P.halfOpenCalls; i++) {
        if (end >= P.outageMs) end += P.okMs;
        else { end += P.timeoutMs; fails++; }
      }
    }
    failedCalls += fails;
    segs.push(["half", t, end]);
    if (fails * 2 < P.halfOpenCalls) {
      segs.push(["closed", end, P.axisMs]);
      return { segs, trials, closeAt: end, failedTrials: trials.length - 1, failedCalls };
    }
    t = end;
  }
  throw new Error("회로가 닫히지 않음");
}

export const API = traceCb({ openAt: P.apiOpenAtMs, waitMs: P.openWaitMs, concurrent: true });
export const WORKER = traceCb({ openAt: P.workerMinCalls * P.timeoutMs, waitMs: P.openWaitMs, concurrent: false });
export const WORKER_SHORT = traceCb({ openAt: P.workerMinCalls * P.timeoutMs, waitMs: P.shortOpenWaitMs, concurrent: false });

const s1 = (ms) => (ms / 1000).toFixed(1);
const n = (v) => v.toLocaleString();
const arrived = (ms) => Math.round((P.eventsPerSec * ms) / 1000);
/** 밀린 메시지를 다 비우는 시간 [빠르면, 느리면] 초. 비우는 동안에도 초당 50건이 더 온다 */
const drain = (backlog) => [backlog / (P.rate[1] - P.eventsPerSec), backlog / (P.rate[0] - P.eventsPerSec)];
const range = ([a, b]) => `${a.toFixed(1)}~${b.toFixed(1)}`;

// ── 계산한 값 (노트 09 와 같아야 한다) ──
export const CALC = (() => {
  const nowTries = P.outageMs / P.timeoutMs; // 가: 200ms 마다 같은 7012
  const nowBacklog = arrived(P.outageMs) - 1; // 7012 뒤에 줄 선 메시지
  const dlq = Math.floor(P.outageMs / (P.inlineTries * P.timeoutMs)); // 나: 메시지마다 0.6초
  const dlqBacklog = arrived(P.outageMs) - dlq;
  const workerTries = P.workerMinCalls + WORKER.failedCalls; // 다: 열리기 전 5번 + 실패한 시험
  const windowMs = Math.max(0, WORKER.closeAt - API.closeAt);
  const backlogAtRestart = arrived(WORKER.closeAt);
  const worstS = P.openWaitMs / 1000 + arrived(P.outageMs) / P.rate[0]; // 다시 켜기 대기 최대 + 맨 뒤 메시지까지
  const shortTries = P.workerMinCalls + WORKER_SHORT.failedCalls;
  return {
    nowTries, nowBacklog, nowDrain: drain(nowBacklog),
    dlq, dlqBacklog, dlqDrain: drain(dlqBacklog), dlqTries: dlq * P.inlineTries,
    workerTries, windowMs, backlogAtRestart, restartDrain: drain(backlogAtRestart), worstS, shortTries,
    behind: [arrived(P.outageMs) / P.rate[1], arrived(P.outageMs) / P.rate[0]],
  };
})();
export const TEXT = {
  window: `${s1(CALC.windowMs)}초`, apiClose: `${s1(API.closeAt)}초`, workerClose: `${s1(WORKER.closeAt)}초`,
  worst: `약 ${Math.round(CALC.worstS)}초`, trials: WORKER.trials.slice(0, -1).map(s1).join(" · "),
  restartDrain: range(CALC.restartDrain), nowDrain: range(CALC.nowDrain), dlqDrain: range(CALC.dlqDrain),
  behind: `${CALC.behind[0].toFixed(1)}~${CALC.behind[1].toFixed(1)}초`, ttl: `최대 ${P.ttlMin + P.jitterMin}분`,
};

export const NODES = { app: "이웃 앱", vk: "Valkey", db: "PostgreSQL", mq: "RabbitMQ", q: "cache.post-events", dlq: "cache.dlx → DLQ" };
// 화살표 id → [보낸 곳, 받은 곳]. a* 는 api pod 안의 줄, w* 는 worker pod 안의 줄.
export const FLOWS = {
  "app:a1": ["app", "a1"], "app:aw": ["app", "aw"], "a1:vk": ["a1", "vk"], "a1:db": ["a1", "db"], "aw:db": ["aw", "db"],
  "db:mq": ["db", "mq"], "mq:w1": ["mq", "w1"], "w1:mq": ["w1", "mq"], "mq:w2": ["mq", "w2"],
  "w1:vk": ["w1", "vk"], "w2:vk": ["w2", "vk"], "w2:w3": ["w2", "w3"], "q:dlx": ["q", "dlq"],
};

// 상태
//   app       [보이는 목록, 설명, 색]
//   a1 a1Note api 회로 valkey     a3 a3Note  api 힙 Caffeine 칸 (글 ID)     aw  글 API
//   w1 w2 w3 w4 [글, 색]  worker 의 줄 (장면마다 이름이 다름)   w2Note  w2 줄 오른쪽 설명
//   vk vkNote  Valkey 상태   zset  region:42:latest 칸 (최신 순 3개)   post  post:7012 요약
//   blinded    가려진 글 ID. 이 ID 가 칸에 있으면 빨간 칸(가려졌는데 남음)
//   db relay   PostgreSQL · 릴레이
//   ready unacked consumers   cache.post-events 의 수 (관리 화면 Ready · Unacked · Consumers)
//   head       [[글, 색], …] 큐 맨 앞부터 (5칸까지)
//   dlx dlq xdeath alert      DLX · DLQ 에 쌓인 수 · x-death 헤더 · 경보
//   nums       [[이름, 값, 색], …] 숫자 상자 (5줄까지)
const INIT = {
  app: ["7013 · 7012 · 7011", "평소 목록", "ok"],
  a1: ["닫힘 · Valkey 에서 읽음", "ok"], a1Note: "", a3: ["7013", "7012", "7011"], a3Note: "평소 응답을 같이 넣어 둠", aw: ["대기", "none"],
  w1: ["대기", "none"], w2: ["닫힘", "ok"], w2Note: "", w3: ["켜짐 · 컨슈머 1개", "ok"], w4: ["계속 돎", "ok"],
  vk: ["정상", "ok"], vkNote: "", zset: ["7013", "7012", "7011"], post: ["요약 있음 · TTL 10분 + 지터", "ok"], blinded: [],
  db: ["", "none"], relay: ["초당 약 50건 발행", "none"],
  ready: 0, unacked: 0, consumers: 1, head: [], dlx: ["선언 안 함", "none"], dlq: 0, xdeath: "", alert: ["없음", "none"],
  nums: [],
};

const f = (id, label, text, kind = "run") => ({ id, label, text, kind });

// ── 장면 1: Valkey 30초 멈춤 ──
const PAUSE = { vk: ["멈춤 · 응답 없음", "bad"], vkNote: "docker pause 처럼 · 명령마다 200ms 기다리고 실패", post: ["요약 남음 · 못 지움", "bad"] };
const NORMAL = (dlx) => ({
  title: "평소: 이벤트가 outbox → 릴레이(1초마다) → cache.post-events 로 오고, 리스너가 Valkey 를 고친 뒤 ack 한다",
  flows: [f("db:mq", "발행", "릴레이 → 초당 약 50건"), f("mq:w1", "배달", "prefetch 1 · 한 번에 하나"), f("w1:vk", "ZADD · DEL", "Valkey 목록 · 요약 고침"), f("w1:mq", "ack", "처리 끝 → ack")],
  patch: { w1: ["처리 → ack (1~3ms, 추정)", "ok"], unacked: 1, dlx: dlx ? ["선언함 · 비어 있음", "none"] : ["선언 안 함", "none"],
    nums: [["이벤트", "초당 약 50건 (가정)", ""], ["처리 속도", "초당 300~1,000개 (추정)", ""]] },
});
const BLIND = {
  title: "0초: Valkey 가 응답을 멈춘다. 그때 글 7012 가 신고로 가려진다 → blinded_at + outbox 커밋 → 릴레이 → 큐 맨 앞",
  flows: [f("app:aw", "블라인드", "POST /posts/7012/blind"), f("aw:db", "UPDATE", "blinded_at + outbox 한 트랜잭션"), f("db:mq", "PostBlinded", "릴레이 → cache.post-events")],
  patch: { ...PAUSE, blinded: ["7012"], a3Note: "곧 지움 (pod 마다 큐 · 노트 08)", aw: ["7012 가림", "run"], w1: ["대기", "none"], unacked: 0, ready: 1, head: [["7012 가림", "bad"]], db: ["7012 blinded_at 커밋", "run"], nums: [] },
};
const OPEN_API = {
  a1: ["열림 · DB 폴백", "bad"], a1Note: "약 0.2초에 열림 (계산)", app: ["7013 · 7011 · 7010", "7012 안 보임 (DB 폴백)", "ok"],
  a3Note: "블라인드 이벤트로 지움 · 장애 중엔 못 채움", a3: null, aw: ["대기", "none"], db: ["", "none"],
};
const API_CLOSED = { a1: ["닫힘 · Valkey 에서 읽음", "ok"], a1Note: `${TEXT.apiClose}에 시험 성공` };

const tlBase = (cb) => [
  ["vk", 0, P.outageMs, "down", "멈춤 30초"], ["vk", P.outageMs, P.axisMs, "valid", "정상"],
  ...cbLane("api", API, "열림 · 5초 뒤마다 3번 시험"),
  ...(cb ?? [["wcb", 0, P.axisMs, "na", "없음 · Valkey 를 바로 부름"]]),
];
function cbLane(lane, tr, openLabel) {
  let firstOpen = true;
  return tr.segs.map(([st, a, b]) => {
    const kind = { closed: "valid", open: "wrong", half: "half" }[st];
    let label = "";
    if (st === "open" && firstOpen) { label = openLabel; firstOpen = false; }
    if (st === "closed" && a > 0) label = `닫힘 · ${s1(a)}초`;
    return [lane, a, Math.min(b, P.axisMs), kind, label];
  });
}
function listenerLaneDesign() {
  const out = [["lis", 0, WORKER.segs[0][2], "fail", ""]];
  let first = true;
  for (const [st, a, b] of WORKER.segs.slice(1)) {
    if (st === "open") { out.push(["lis", a, b, "hold", first ? "멈춤 · Ready 로 쌓임" : ""]); first = false; }
    if (st === "half") out.push(["lis", a, b, b === WORKER.closeAt ? "ok" : "fail", ""]);
  }
  const end = WORKER.closeAt + CALC.restartDrain[1] * 1000;
  out.push(["lis", WORKER.closeAt, end, "ok", `밀린 ${n(CALC.backlogAtRestart)}개 처리 (추정)`], ["lis", end, P.axisMs, "valid", "평소"]);
  return out;
}

const STORM = {
  label: "Valkey 30초 멈춤",
  lead: `초당 50건(새 글 · 수정 · 블라인드)이 outbox → 릴레이(1초마다) → cache.post-events 로 옵니다. Valkey 가 30초 동안 응답을 멈추고(명령 타임아웃 200ms), 멈춘 직후 첫 메시지가 "글 7012 블라인드"입니다. api 의 피드는 노트 08 의 써킷브레이커 → DB 폴백 → Caffeine 이 지키고, 이 장면은 worker 의 캐시 리스너를 봅니다. 시각은 손으로 따라간 계산, 처리 속도(초당 300~1,000개)는 추정입니다.`,
  lanes: { a1: "① 써킷브레이커 valkey (피드)", a3: "③ Caffeine (api 힙)", aw: "글 API (블라인드)", w1: "캐시 리스너 postCache", w2: "회로 cacheListener (리스너 전용)", w3: "리스너 컨테이너", w4: "다른 리스너 (알림 워커 등)" },
  off: [], init: {},
  axis: { max: P.axisMs, ticks: [0, 10000, 20000, 30000, 40000] }, tl: { vk: "Valkey", api: "api 회로 valkey", wcb: "worker 회로", lis: "캐시 리스너", see: "7012 가 보임" },
  ways: {
    now: {
      name: "가 · 지금 (lab step07 그대로)", rule: "ackMode AUTO: 예외면 메시지를 바로 큐로 되돌리고(requeue) 다시 받는다. 쉬는 시간이 없다",
      stages: [
        { t: 0, ...NORMAL(false), patch: { ...NORMAL(false).patch, w2: ["없음 · Valkey 를 바로 부름", "none"] } },
        { t: 0, ...BLIND },
        { t: 200, title: "리스너가 7012 를 받아 ZREM → 200ms 응답 없음 → 예외 → 바로 큐 맨 앞으로 되돌리고 다시 받는다",
          flows: [f("mq:w1", "7012", "같은 7012 를 다시 배달"), f("w1:vk", "ZREM", "ZREM region:42:latest 7012 → 200ms 응답 없음", "bad"), f("w1:mq", "requeue", "reject(requeue=true) → 큐 맨 앞으로", "bad"), f("a1:db", "DB 폴백", "피드: 회로 열림 → DB (가려진 글 뺌)")],
          patch: { ...OPEN_API, w1: ["7012 실패 → 바로 다시", "bad"], unacked: 1, ready: arrived(200) - 1, head: [["7012 처리 중", "bad"], [`그 뒤 ${arrived(200) - 1}개`, ""]], nums: [["같은 메시지 다시 받기", "200ms 마다", "bad"]] } },
        { t: P.outageMs, title: `0~30초: 200ms 마다 같은 7012 를 ${CALC.nowTries}번(계산) 다시 받는다. 뒤 메시지 ${n(CALC.nowBacklog)}개는 그 뒤에 줄 선다`,
          flows: [f("w1:vk", `×${CALC.nowTries}`, `ZREM 7012 → 타임아웃 ${CALC.nowTries}번 (계산)`, "bad"), f("w1:mq", "requeue", `되돌리고 다시 받기 ${CALC.nowTries}번`, "bad")],
          note: "Valkey 가 연결을 바로 거부하는 장애였다면 ms 마다 돈다",
          patch: { ready: CALC.nowBacklog, unacked: 1, head: [["7012 처리 중", "bad"], [`그 뒤 ${n(CALC.nowBacklog)}개`, "hold"]],
            nums: [["같은 메시지 다시 받기", `${CALC.nowTries}번 (계산)`, "bad"], ["Valkey 헛시도 · 예외 로그", `${CALC.nowTries}번 (계산)`, "bad"], ["Ready (줄 선 메시지)", n(CALC.nowBacklog), "hold"]] } },
        { t: P.outageMs, title: `30초: Valkey 가 돌아온다. 다음 시도에서 ZREM 7012 성공 → ack. api 회로는 ${TEXT.apiClose}에 닫히는데 그때는 7012 가 이미 없다`,
          flows: [f("mq:w1", "7012", "7012 다시 배달"), f("w1:vk", "ZREM 7012", "ZREM 7012 · DEL post:7012 성공"), f("w1:mq", "ack", "ack")],
          patch: { vk: ["정상", "ok"], vkNote: "", zset: ["7013", "7011", "7010"], post: ["지움", "ok"], w1: ["7012 지움 · ack", "ok"], unacked: 0, ready: CALC.nowBacklog, head: [[`밀린 ${n(CALC.nowBacklog)}개`, "run"]] } },
        { t: P.axisMs, title: `30~${Math.round(P.outageMs / 1000 + CALC.nowDrain[1])}초: 밀린 ${n(CALC.nowBacklog)}개를 처리한다(${TEXT.nowDrain}초, 추정). 7012 가 보인 시간 0, 대신 같은 메시지를 ${CALC.nowTries}번 다시 받았다`,
          flows: [f("app:a1", "피드", `${TEXT.apiClose}부터 Valkey 에서 읽기`), f("a1:vk", "읽기", "7013 · 7011 · 7010"), f("mq:w1", "배달", "밀린 메시지 차례로")],
          patch: { ...API_CLOSED, app: ["7013 · 7011 · 7010", "7012 안 보임", "ok"], a3: ["7013", "7011", "7010"], a3Note: "Valkey 응답이 다시 들어감", ready: 0, head: [], w1: ["밀린 메시지 처리 → 평소", "ok"],
            nums: [["같은 메시지 다시 받기 · Valkey 헛시도", `${CALC.nowTries}번 (계산)`, "bad"], ["7012 가 보인 시간", "0초", "ok"], ["DLQ", "0", "ok"], ["밀린 메시지 · 처리", `${n(CALC.nowBacklog)}개 · ${TEXT.nowDrain}초 (추정)`, ""]] } },
      ],
      segs: [...tlBase(), ["lis", 0, P.outageMs, "fail", `200ms 마다 같은 7012 · ${CALC.nowTries}번 (계산)`], ["lis", P.outageMs, P.outageMs + CALC.nowDrain[1] * 1000, "ok", `밀린 ${n(CALC.nowBacklog)}개 (추정)`], ["lis", P.outageMs + CALC.nowDrain[1] * 1000, P.axisMs, "valid", "평소"],
        ["see", 0, P.axisMs, "ok", "안 보임 (회복하자마자 지움)"]],
      result: [["같은 메시지 다시 받기", `${CALC.nowTries}번 (계산)`, "bad"], ["DLQ", "0", "ok"], ["7012 가 보인 시간", "0초", "ok"]],
      check: { see: false, dlq: 0 },
    },
    dlq: {
      name: "나 · 바로 2번 더 시도 → DLQ", rule: "리스너 안에서 간격 없이 3번까지(처음 + 2번 더), 그래도 실패면 reject(requeue=false) → DLX → DLQ",
      stages: [
        { t: 0, ...NORMAL(true), patch: { ...NORMAL(true).patch, w2: ["없음 · Valkey 를 바로 부름", "none"] } },
        { t: 0, ...BLIND },
        { t: 600, title: "7012 를 3번 시도(200ms × 3 = 0.6초) 모두 타임아웃 → reject(requeue=false) → 브로커가 cache.dlx 로 보내 DLQ 에 쌓인다",
          flows: [f("mq:w1", "7012", "7012 배달"), f("w1:vk", "ZREM ×3", "ZREM 7012 → 타임아웃 3번 (0.6초)", "bad"), f("w1:mq", "reject", "reject(requeue=false)", "bad"), f("q:dlx", "DLX", "cache.dlx → cache.post-events.dlq", "bad"), f("a1:db", "DB 폴백", "피드: 회로 열림 → DB (가려진 글 뺌)")],
          patch: { ...OPEN_API, w1: ["3번 실패 → DLQ 로", "bad"], ready: arrived(600) - 2, unacked: 1, head: [["다음 것 처리 중", "hold"], [`그 뒤 ${arrived(600) - 2}개`, ""]], dlx: ["→ cache.post-events.dlq", "bad"], dlq: 1,
            xdeath: "x-death: reason rejected · count 1 · queue cache.post-events", alert: ["DLQ 1 > 0", "bad"], nums: [["DLQ 로 간 메시지", "1 (7012)", "bad"]] } },
        { t: P.outageMs, title: `0~30초: 메시지마다 0.6초씩 실패해 DLQ 로 간다. 30초 동안 ${CALC.dlq}개(계산), 7012 가 맨 처음이다`,
          flows: [f("w1:vk", "×3씩", `메시지마다 타임아웃 3번 · 모두 ${CALC.dlqTries}번`, "bad"), f("w1:mq", "reject", `reject(requeue=false) ${CALC.dlq}번`, "bad"), f("q:dlx", "DLX", `DLQ ${CALC.dlq}개 (계산)`, "bad")],
          note: `Valkey 가 연결을 바로 거부했다면 ${n(arrived(P.outageMs))}개 모두 DLQ`,
          patch: { ready: CALC.dlqBacklog, unacked: 0, head: [[`밀린 ${n(CALC.dlqBacklog)}개`, "hold"]], dlq: CALC.dlq, alert: [`DLQ ${CALC.dlq} > 0`, "bad"],
            nums: [["DLQ 로 간 메시지", `${CALC.dlq} (계산)`, "bad"], ["Ready (못 간 메시지)", n(CALC.dlqBacklog), "hold"], ["Valkey 헛시도", `${CALC.dlqTries}번 (계산)`, "bad"]] } },
        { t: API.closeAt, title: `30초: Valkey 가 돌아와 남은 ${n(CALC.dlqBacklog)}개는 성공한다. api 회로가 ${TEXT.apiClose}에 닫혀 Valkey 에서 읽는데, 7012 를 지울 메시지는 DLQ 에 있다`,
          flows: [f("app:a1", "피드", `${TEXT.apiClose}부터 Valkey 에서 읽기`), f("a1:vk", "읽기", "목록 7013 · 7012 · 7011 + 요약 post:7012"), f("mq:w1", "배달", `남은 ${n(CALC.dlqBacklog)}개 차례로`), f("w1:vk", "ZADD · DEL", "남은 메시지는 성공")],
          patch: { ...API_CLOSED, vk: ["정상", "ok"], vkNote: "", w1: ["남은 메시지 처리 중", "ok"], app: ["7013 · 7012 · 7011", "가려진 7012 가 보임", "bad"],
            a3: ["7013", "7012", "7011"], a3Note: "Valkey 응답이 다시 들어감", ready: "줄어드는 중", unacked: 1, head: [["남은 메시지", "run"]], post: ["요약 남음 · 아직 안 지움", "bad"],
            nums: [["DLQ 로 간 메시지", `${CALC.dlq} (계산)`, "bad"], ["Ready", `${n(CALC.dlqBacklog)} (30초) → 줄어드는 중`, "hold"], ["7012", "다시 보임", "bad"]] } },
        { t: P.axisMs, title: `결과: 7012 는 목록과 요약 중 먼저 끝나는 TTL(10분 + 지터, 최대 12분)이나 사람이 DLQ 를 되돌릴 때까지 보인다`,
          flows: [], focus: ["vk"], note: "Valkey 목록과 요약에 가려진 7012 가 남음",
          patch: { ready: 0, unacked: 0, head: [], w1: ["평소", "ok"],
            nums: [["DLQ 로 간 메시지", `${CALC.dlq} (계산)`, "bad"], ["7012 가 보인 시간", `TTL 까지 · ${TEXT.ttl}`, "bad"], ["Valkey 헛시도", `${CALC.dlqTries}번 (계산)`, "bad"], ["밀린 메시지 · 처리", `${n(CALC.dlqBacklog)}개 · ${TEXT.dlqDrain}초 (추정)`, ""]] } },
      ],
      segs: [...tlBase(), ["lis", 0, P.outageMs, "fail", `메시지마다 0.6초 실패 → DLQ ${CALC.dlq}개 (계산)`], ["lis", P.outageMs, P.outageMs + CALC.dlqDrain[1] * 1000, "ok", `밀린 ${n(CALC.dlqBacklog)}개 (추정)`], ["lis", P.outageMs + CALC.dlqDrain[1] * 1000, P.axisMs, "valid", "평소"],
        ["see", 0, API.closeAt, "ok", "안 보임 (DB 폴백)"], ["see", API.closeAt, P.axisMs, "fail", `보임 → TTL 까지 (${TEXT.ttl})`]],
      result: [["DLQ", `${CALC.dlq} (계산)`, "bad"], ["Valkey 헛시도", `${CALC.dlqTries}번 (계산)`, "bad"], ["7012 가 보인 시간", TEXT.ttl, "bad"]],
      check: { see: true, dlq: CALC.dlq },
    },
    design: {
      name: "다 · 리스너를 멈추고, 리스너 전용 회로가 다시 켠다 (합의한 설계)", rule: "Valkey 실패는 큐에 두고 기다린다 · 회로 cacheListener 가 열리면 stop(), 자동 half-open 이면 start() · 시험은 밀린 메시지로",
      stages: [
        { t: 0, ...NORMAL(true), patch: { ...NORMAL(true).patch, w2Note: "최근 10번 중 절반 실패면 연다" } },
        { t: 0, ...BLIND },
        { t: WORKER.segs[0][2], title: `0~${s1(WORKER.segs[0][2])}초: 7012 가 ${P.workerMinCalls}번 실패(200ms씩) → 회로가 열린다. OPEN 이벤트를 받은 다른 스레드가 container.stop() → 컨슈머 0`,
          flows: [f("mq:w1", "7012", "7012 배달"), f("w1:vk", "ZREM ×5", "ZREM 7012 → 타임아웃 5번 (1초)", "bad"), f("w1:mq", "requeue", "큐로 되돌림 (requeue)", "bad"), f("w2:w3", "stop()", "OPEN → 다른 스레드가 container.stop()"), f("a1:db", "DB 폴백", "피드: 회로 열림 → DB (가려진 글 뺌)")],
          patch: { ...OPEN_API, w1: ["멈춤 · 메시지 안 받음", "none"], w2: [`열림 · ${s1(WORKER.segs[0][2])}초`, "bad"], w2Note: "5초 뒤 저절로 half-open", w3: ["멈춤 · stop()", "hold"], consumers: 0, unacked: 0, ready: arrived(WORKER.segs[0][2]),
            head: [["7012 가림", "bad"], [`그 뒤 ${arrived(WORKER.segs[0][2]) - 1}개`, ""]], nums: [["Valkey 헛시도", `${P.workerMinCalls}번 (열리기 전)`, "hold"], ["Unacked · 컨슈머", "0 · 0", "ok"]] } },
        { t: WORKER.trials.at(-2) + P.halfOpenCalls * P.timeoutMs, title: `${s1(WORKER.segs[0][2])}~${s1(WORKER.trials.at(-2) + P.halfOpenCalls * P.timeoutMs)}초: 메시지는 Ready 로 큐에 쌓인다(시간 제한 없음). 5초 뒤마다 저절로 half-open → start() → 7012 로 3번 시험(0.6초) 실패 → 다시 stop(). 시험 ${TEXT.trials}초`,
          flows: [f("db:mq", "발행", "초당 약 50건 → Ready 로 쌓임"), f("w2:w3", "start · stop", "half-open → start() · 시험 실패 → stop()"), f("w1:vk", "시험 ×3", "ZREM 7012 → 타임아웃 3번씩", "bad")],
          patch: { ready: arrived(WORKER.trials.at(-2) + 600), w2: ["열림 · 5초 뒤마다 시험", "bad"], w2Note: `시험 ${WORKER.failedTrials}번 모두 실패`, w4: ["계속 돎 · 이 리스너만 멈춤", "ok"],
            head: [["7012 가림", "bad"], [`그 뒤 ${n(arrived(WORKER.trials.at(-2) + 600) - 1)}개`, "hold"]],
            nums: [["Ready (큐에 쌓임)", `${n(arrived(WORKER.trials.at(-2) + 600))} (${s1(WORKER.trials.at(-2) + 600)}초)`, "hold"], ["Unacked · 컨슈머", "0 · 0", "ok"], ["Valkey 헛시도", `${CALC.workerTries}번 (5 + 시험 ${WORKER.failedTrials}번 × 3)`, "ok"]] } },
        { t: API.closeAt, title: `30초: Valkey 가 돌아온다. api 회로는 ${TEXT.apiClose} 시험에 성공해 닫히고 Valkey 에서 읽는다 → 7012 가 다시 보인다. worker 회로는 ${TEXT.workerClose}까지 기다린다`,
          flows: [f("app:a1", "피드", `${TEXT.apiClose}부터 Valkey 에서 읽기`), f("a1:vk", "읽기", "목록 7013 · 7012 · 7011 + 요약 post:7012")],
          patch: { ...API_CLOSED, vk: ["정상", "ok"], vkNote: "", app: ["7013 · 7012 · 7011", "가려진 7012 가 보임", "bad"], a3: ["7013", "7012", "7011"], a3Note: "Valkey 응답이 다시 들어감",
            ready: arrived(API.closeAt), w2: [`열림 · ${TEXT.workerClose}까지 기다림`, "bad"], w2Note: "", post: ["요약 남음 · 아직 안 지움", "bad"],
            head: [["7012 가림", "bad"], [`그 뒤 ${n(arrived(API.closeAt) - 1)}개`, "hold"]],
            nums: [["api 회로 닫힘", `${TEXT.apiClose} (계산)`, ""], ["worker 회로 다음 시험", `${TEXT.workerClose} (계산)`, "hold"], ["Ready", n(arrived(API.closeAt)), "hold"]] } },
        { t: WORKER.closeAt, title: `${TEXT.workerClose}: 저절로 half-open → start(). 맨 앞 7012 가 첫 시험이다. ZREM 7012 · DEL post:7012 성공, 뒤 2개도 성공 → 회로 닫힘. 7012 가 보인 창 ${TEXT.window}`,
          flows: [f("w2:w3", "start()", "HALF_OPEN → 다른 스레드가 container.start()"), f("mq:w1", "7012", "맨 앞 7012 배달"), f("w1:vk", "ZREM 7012", "ZREM 7012 · DEL post:7012 성공"), f("w1:mq", "ack", "ack · 뒤 2개도 성공 → CLOSED")],
          patch: { w1: ["7012 지움 · ack", "ok"], w2: [`닫힘 · ${TEXT.workerClose}`, "ok"], w3: ["켜짐 · 컨슈머 1개", "ok"], consumers: 1, unacked: 1, zset: ["7013", "7011", "7010"], post: ["지움", "ok"],
            app: ["7013 · 7011 · 7010", "7012 안 보임", "ok"], a3Note: "다음 읽기가 덮어씀", ready: n(CALC.backlogAtRestart - P.halfOpenCalls), head: [[`밀린 ${n(CALC.backlogAtRestart - P.halfOpenCalls)}개`, "run"]],
            nums: [["7012 가 보인 창 (이 시각표)", `${TEXT.window} (${s1(API.closeAt)} → ${s1(WORKER.closeAt)}초)`, "hold"], ["Ready", n(CALC.backlogAtRestart - P.halfOpenCalls), "hold"]] } },
        { t: P.axisMs, title: `${Math.round(WORKER.closeAt / 1000)}~${Math.round(WORKER.closeAt / 1000 + CALC.restartDrain[1])}초: 밀린 약 ${n(CALC.backlogAtRestart)}개를 처리한다(${TEXT.restartDrain}초, 추정). DLQ 0, 잃은 메시지 0, 창 ${TEXT.window} (최악 ${TEXT.worst}, 추정)`,
          flows: [f("mq:w1", "배달", "밀린 메시지 차례로"), f("w1:vk", "ZADD · DEL", "차례로 고침"), f("w1:mq", "ack", "ack")],
          patch: { a3: ["7013", "7011", "7010"], a3Note: "다음 읽기가 덮어씀", ready: 0, unacked: 0, head: [], w1: ["밀린 메시지 처리 → 평소", "ok"],
            nums: [["7012 가 보인 창 (이 시각표)", `${TEXT.window} (${s1(API.closeAt)} → ${s1(WORKER.closeAt)}초)`, "hold"], ["창 = 다시 켜기 대기 + 7012 앞 메시지", "0~5초 + 0~5초 (추정)", ""], ["최악 (추정)", TEXT.worst, "hold"],
              ["밀린 메시지 · 처리", `${n(CALC.backlogAtRestart)}개 · ${TEXT.restartDrain}초 (추정)`, ""], ["DLQ · Valkey 헛시도", `0 · ${CALC.workerTries}번 (계산)`, "ok"]] } },
      ],
      segs: [...tlBase(cbLane("wcb", WORKER, "열림 → stop()")), ...listenerLaneDesign(),
        ["see", 0, API.closeAt, "ok", "안 보임 (DB 폴백)"], ["see", API.closeAt, WORKER.closeAt, "fail", `보임 ${TEXT.window}`], ["see", WORKER.closeAt, P.axisMs, "ok", "안 보임"]],
      result: [["Valkey 헛시도", `${CALC.workerTries}번 (계산)`, "ok"], ["DLQ", "0", "ok"], ["7012 가 보인 시간", `${TEXT.window} · 최악 ${TEXT.worst}`, "hold"]],
      check: { see: false, dlq: 0 },
    },
  },
};

// ── 장면 2: 독이 든 메시지 ──
const POISON_INIT = { zset: ["7012", "7011", "7010"], a3: ["7012", "7011", "7010"], app: ["7012 · 7011 · 7010", "평소 목록", "ok"], post: ["요약 있음", "ok"] };
const POISON_ARRIVE = {
  title: "본문이 잘린 메시지가 큐 맨 앞에 온다. 리스너가 jsonMapper.readValue 에서 JacksonException",
  flows: [f("db:mq", "발행", "릴레이 → 잘린 본문 {\"postId\":70"), f("mq:w1", "깨진 JSON", "배달")],
  patch: { head: [["깨진 JSON", "bad"], ["7013 새 글", ""]], ready: 1, unacked: 1, w1: ["readValue 실패", "bad"], nums: [] },
};
const POISON = {
  label: "독이 든 메시지",
  lead: "Valkey 는 정상입니다. 직렬화 버그로 본문이 잘린 메시지 하나가 큐 맨 앞에 오고, 바로 뒤에 \"7013 새 글\"이 있습니다. 리스너는 JSON 을 직접 읽어서(jsonMapper.readValue) 파싱 예외가 리스너 안에서 납니다. 다시 받아도 결과가 같은 실패입니다.",
  lanes: { a1: "① 써킷브레이커 valkey (피드)", a3: "③ Caffeine (api 힙)", aw: "글 API", w1: "캐시 리스너 postCache", w2: "회로 cacheListener (리스너 전용)", w3: "리스너 컨테이너", w4: "다른 리스너 (알림 워커 등)" },
  off: ["aw"], init: POISON_INIT, axis: null, tl: {},
  ways: {
    now: {
      name: "가 · 지금 (lab step07 그대로)", rule: "파싱 예외도 다른 예외처럼 requeue. 기본 ConditionalRejectingErrorHandler 는 리스너에 들어가기 전의 변환 실패만 버린다",
      stages: [
        { title: "평소: 리스너가 메시지를 읽어 Valkey 를 고치고 ack", flows: [f("mq:w1", "배달", "prefetch 1"), f("w1:vk", "ZADD · DEL", "Valkey 고침"), f("w1:mq", "ack", "ack")], patch: { w1: ["처리 → ack", "ok"], w2: ["없음", "none"] } },
        POISON_ARRIVE,
        { title: "기본 규칙(DefaultExceptionStrategy)에 없는 예외라 \"다시 받으면 될 실패\"로 본다 → requeue → 바로 다시 받는다",
          flows: [f("w1:mq", "requeue", "reject(requeue=true) → 큐 맨 앞으로", "bad"), f("mq:w1", "깨진 JSON", "같은 메시지 다시 배달", "bad")],
          note: "파싱은 µs 단위라 초당 수천 번 (추정) · 그때마다 스택 트레이스 WARN 로그",
          patch: { w1: ["실패 → 바로 다시 (끝없음)", "bad"], nums: [["깨진 메시지 다시 받기", "초당 수천 번 (추정)", "bad"]] } },
        { title: "10초 뒤: 뒤 메시지 500개(초당 50건)가 막혀 있다. Valkey 는 멀쩡한데 새 글 7013 이 목록에 안 들어간다",
          flows: [], focus: ["mq", "w1"], note: "깨진 메시지 하나가 큐 전체를 막음 (사람이 지울 때까지)",
          patch: { ready: arrived(10000), head: [["깨진 JSON", "bad"], ["7013 새 글", "hold"], [`그 뒤 ${arrived(10000) - 1}개`, "hold"]], app: ["7012 · 7011 · 7010", "새 글 7013 이 안 나옴", "bad"],
            nums: [["깨진 메시지 다시 받기", "초당 수천 번 (추정)", "bad"], ["Ready (막힌 메시지)", `${arrived(10000)} (10초)`, "bad"], ["DLQ", "없음", ""]] } },
      ],
      segs: [],
      result: [["깨진 메시지", "끝없이 다시 받음", "bad"], ["뒤 메시지", `막힘 · 10초에 ${arrived(10000)}`, "bad"], ["DLQ", "없음", ""]],
      check: { dlq: 0 },
    },
    design: {
      name: "나 · 독이 든 메시지는 DLQ 로 (합의한 설계)", rule: "파싱 실패 · 모르는 종류 · 처리 버그 → AmqpRejectAndDontRequeueException → reject(requeue=false) → DLX → DLQ. 회로는 Valkey 실패만 센다",
      stages: [
        { title: "평소: cache.post-events 에 x-dead-letter-exchange = cache.dlx. DLQ 는 cache.dlx 에 묶인 평범한 큐", flows: [f("mq:w1", "배달", "prefetch 1"), f("w1:vk", "ZADD · DEL", "Valkey 고침"), f("w1:mq", "ack", "ack")],
          patch: { w1: ["처리 → ack", "ok"], dlx: ["선언함 · 비어 있음", "none"], w2Note: "Valkey 실패만 센다" } },
        POISON_ARRIVE,
        { title: "리스너가 파싱 실패를 잡아 AmqpRejectAndDontRequeueException 으로 던진다 → reject(requeue=false) → 브로커가 cache.dlx 로 보낸다",
          flows: [f("w1:mq", "reject", "reject(requeue=false)", "bad"), f("q:dlx", "DLX", "cache.dlx → cache.post-events.dlq", "bad")],
          patch: { w1: ["DLQ 로 보냄 · 다시 안 받음", "hold"], unacked: 0, ready: 1, head: [["7013 새 글", ""]], dlx: ["→ cache.post-events.dlq", "bad"], dlq: 1,
            xdeath: "x-death: reason rejected · count 1 · queue cache.post-events", alert: ["DLQ 1 > 0", "bad"], w2: ["닫힌 채 · 세지 않음", "ok"], w2Note: "파싱은 회로 밖" } },
        { title: "다음 메시지(7013 새 글)는 평소처럼. 경보(DLQ 깊이 > 0) → 사람이 보고 코드를 고쳐 배포한 뒤 shovel 로 원래 큐에 되돌린다",
          flows: [f("mq:w1", "7013", "다음 메시지 배달"), f("w1:vk", "ZADD 7013", "ZADD region:42:latest 7013"), f("w1:mq", "ack", "ack"), f("app:a1", "피드", "피드 요청"), f("a1:vk", "읽기", "7013 · 7012 · 7011")],
          patch: { w1: ["7013 처리 → ack", "ok"], zset: ["7013", "7012", "7011"], a3: ["7013", "7012", "7011"], app: ["7013 · 7012 · 7011", "새 글 7013 이 나옴", "ok"], ready: 0, unacked: 0, head: [],
            alert: ["DLQ 1 > 0 → 사람이 확인", "bad"],
            nums: [["깨진 메시지", "DLQ 로 한 번에", "ok"], ["뒤 메시지", "평소처럼", "ok"], ["회로 cacheListener", "닫힌 채", "ok"], ["DLQ 경보", "깊이 1 > 0", "hold"]] } },
      ],
      segs: [],
      result: [["깨진 메시지", "DLQ 로 한 번에", "ok"], ["뒤 메시지", "평소처럼", "ok"], ["회로 cacheListener", "닫힌 채", "ok"]],
      check: { dlq: 1 },
    },
  },
};

// ── 장면 3: 컨슈머 둘이면 ──
const ORDER_INIT = {
  zset: ["7011", "7010", "7009"], a3: null, app: ["7011 · 7010 · 7009", "", "ok"], blinded: ["7012"], post: ["없음", "none"],
  head: [["7012 새 글", ""], ["7012 가림", "bad"], ["다음 글", ""]], ready: 3, unacked: 0,
};
const ORDER = {
  label: "컨슈머 둘이면",
  lead: "Valkey 가 막 돌아와 밀린 메시지를 빨리 비우려고 리스너 컨슈머를 둘로 늘린다고 해 봅니다(concurrency 2). 밀린 메시지 안에 \"7012 새 글(PostCreated)\" 바로 뒤에 \"7012 가림(PostBlinded)\"이 있습니다. 쓰자마자 신고로 가려진 글이라, 요약 post:7012 는 아직 Valkey 에 없습니다.",
  lanes: { a1: "① 써킷브레이커 valkey (피드)", a3: "③ Caffeine (api 힙)", aw: "글 API", w1: "캐시 리스너 · 컨슈머 1", w2: "캐시 리스너 · 컨슈머 2", w3: "리스너 컨테이너", w4: "다른 리스너 (알림 워커 등)" },
  off: ["a3", "aw", "dlq"], init: ORDER_INIT, axis: null, tl: {},
  ways: {
    two: {
      name: "가 · 컨슈머 둘 (concurrency 2)", rule: "한 큐에 컨슈머가 둘이면 메시지를 번갈아 나눠 받고(round-robin) 각자 따로 처리한다. 끝나는 순서는 정해져 있지 않다",
      stages: [
        { title: "큐 맨 앞: 7012 새 글 → 7012 가림. Valkey 목록에는 아직 7012 가 없다", flows: [], focus: ["mq"], note: "같은 글의 두 메시지가 나란히", patch: { w1: ["대기", "none"], w2: ["대기", "none"], w3: ["켜짐 · 컨슈머 2개", "ok"], consumers: 2 } },
        { title: "컨슈머 1 이 \"7012 새 글\", 컨슈머 2 가 \"7012 가림\"을 거의 같이 받는다", flows: [f("mq:w1", "새 글", "7012 새 글 → 컨슈머 1"), f("mq:w2", "가림", "7012 가림 → 컨슈머 2")],
          patch: { w1: ["7012 새 글 처리 중", "run"], w2: ["7012 가림 처리 중", "run"], unacked: 2, ready: 1, head: [["다음 글", ""]] } },
        { title: "컨슈머 2 의 ZREM 7012 가 먼저 끝난다(목록에 없어서 아무 일 없음). 그 뒤 컨슈머 1 의 ZADD 7012 가 들어간다",
          flows: [f("w2:vk", "ZREM 7012", "ZREM 7012 · DEL post:7012 (먼저 끝남)"), f("w1:vk", "ZADD 7012", "ZADD 7012 (늦게 끝남)", "bad")],
          patch: { zset: ["7012", "7011", "7010"], w1: ["ZADD 7012 · ack", "bad"], w2: ["ZREM 7012 · ack", "ok"], unacked: 0 } },
        { title: "피드를 읽으면 목록에 7012 가 있지만 요약이 없어 DB 에서 찾고, 가려진 글이라 버린다. 보이지는 않지만 그 동네를 읽을 때마다 DB 를 한 번 더 간다",
          flows: [f("app:a1", "피드", "피드 요청"), f("a1:vk", "읽기", "목록에 7012 · 요약 post:7012 없음"), f("a1:db", "7012", "findAllById(7012) → 가려짐 → 버림", "bad")],
          patch: { app: ["7011 · 7010 · 7009", "DB 를 한 번 더 감", "hold"], w1: ["대기", "none"], w2: ["대기", "none"],
            nums: [["Valkey 목록의 7012", "남음 (가려진 글)", "bad"], ["피드에 보임", "아니오 (요약을 DB 에서 거름)", "ok"], ["그 동네 읽기마다 DB", `+1번 · 목록 TTL ${TEXT.ttl}까지`, "hold"]] } },
      ],
      segs: [],
      result: [["목록에 남은 가려진 글", "7012", "bad"], ["피드에 보임", "아니오", "ok"], ["읽기마다 DB", "+1번 (TTL 까지)", "hold"]],
      check: { stale: true },
    },
    one: {
      name: "나 · 컨슈머 하나 (합의한 설계)", rule: "prefetch 1 · 컨슈머 1개: 큐에 들어온 순서대로 하나씩. 빠르게 하려면 컨슈머를 늘리지 말고 한 메시지를 빨리 끝낸다",
      stages: [
        { title: "큐 맨 앞: 7012 새 글 → 7012 가림. Valkey 목록에는 아직 7012 가 없다", flows: [], focus: ["mq"], note: "같은 글의 두 메시지가 나란히", patch: { w1: ["대기", "none"], w2: ["없음 · 컨슈머 하나", "none"], w3: ["켜짐 · 컨슈머 1개", "ok"], consumers: 1 } },
        { title: "\"7012 새 글\" 먼저: 목록 키가 있으니 ZADD 7012", flows: [f("mq:w1", "새 글", "7012 새 글"), f("w1:vk", "ZADD 7012", "ZADD region:42:latest 7012"), f("w1:mq", "ack", "ack")],
          patch: { zset: ["7012", "7011", "7010"], w1: ["ZADD 7012 · ack", "ok"], ready: 2, head: [["7012 가림", "bad"], ["다음 글", ""]] } },
        { title: "그다음 \"7012 가림\": ZREM 7012 · DEL post:7012", flows: [f("mq:w1", "가림", "7012 가림"), f("w1:vk", "ZREM 7012", "ZREM 7012 · DEL post:7012"), f("w1:mq", "ack", "ack")],
          patch: { zset: ["7011", "7010", "7009"], w1: ["ZREM 7012 · ack", "ok"], ready: 1, head: [["다음 글", ""]] } },
        { title: "피드를 읽으면 목록에도 요약에도 7012 가 없다", flows: [f("app:a1", "피드", "피드 요청"), f("a1:vk", "읽기", "7011 · 7010 · 7009")],
          patch: { app: ["7011 · 7010 · 7009", "7012 안 보임", "ok"], w1: ["대기", "none"],
            nums: [["Valkey 목록의 7012", "없음", "ok"], ["피드에 보임", "아니오", "ok"], ["그 동네 읽기마다 DB", "평소처럼 0번", "ok"]] } },
      ],
      segs: [],
      result: [["목록에 남은 가려진 글", "없음", "ok"], ["피드에 보임", "아니오", "ok"], ["읽기마다 DB", "0번", "ok"]],
      check: { stale: false },
    },
  },
};

export const SCENARIOS = { storm: STORM, poison: POISON, order: ORDER };

/** 단계마다 그때까지 쌓인 상태 */
export function timeline(stages, init = {}) {
  let s = { ...INIT, ...init };
  return stages.map((st) => (s = { ...s, ...st.patch }));
}
