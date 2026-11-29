// 7단계 그림의 모델: Valkey 가 아플 때 피드를 어떻게 주는지, 그리고 pod 마다 따로인 Caffeine 을 어떻게 맞추는지.
// 실험(ValkeyFallbackExperimentTest)의 숫자를 그대로 쓰고, 모델의 마지막 상태가 TEST 와 다르면 빌드가 멈춘다.
//
// 설계 (fallback/ResilientFeed.kt)
//   ① 써킷브레이커 valkey   닫힘이면 Valkey 에서 읽고 같은 응답을 Caffeine 에도 넣는다. 열림이면 Valkey 를 부르지 않는다.
//   ② 벌크헤드 feedDb       DB 폴백은 동시 7개까지, 기다리지 않는다. 커넥션 풀 10개 중 3개는 글 쓰기 몫.
//   ③ Caffeine              ②가 가득 차면 pod 힙의 마지막 목록, 없으면 빈 목록.
//   무효화                   PostUpdated · PostBlinded 를 pod 마다 자기 큐(임시 큐)로 받아 Caffeine 에서 지운다. 다시 연결되면 통째로 비운다.

export const STAGE_SECONDS = 1.7;

/** 실험 결과(여섯 번 중 다섯 번째 실행). 여섯 번 돌린 범위는 노트 08 에 적었다. */
export const TEST = {
  none: { feedOk: 0, feedFail: 2005, feedMaxMs: 211, writeOk: 153, writeFail: 0, writeMaxMs: 22 },
  noDoor: { db: 357, feedFail: 146, feedMaxMs: 1298, writeOk: 13, writeFail: 8, writeMaxMs: 1011 },
  full: { db: 184, local: 15294, feedFail: 0, feedMaxMs: 311, writeOk: 153, writeFail: 0, writeMaxMs: 6 },
  shared: { got: 1, left: 1 },
  broadcast: { got: 2, left: 0 },
};

export const NODES = { app: "이웃 앱", vk: "Valkey", db: "PostgreSQL", mq: "RabbitMQ" };
// 화살표 id → [보낸 곳, 받은 곳]. a* 는 pod A 안의 줄, b* 는 pod B 안의 줄.
export const FLOWS = {
  "app:a1": ["app", "a1"], "app:aw": ["app", "aw"],
  "a1:vk": ["a1", "vk"], "a1:db": ["a1", "db"], "a1:a2": ["a1", "a2"], "a2:a3": ["a2", "a3"], "a2:db": ["a2", "db"], "aw:db": ["aw", "db"],
  "db:mq": ["db", "mq"], "mq:aq": ["mq", "aq"], "mq:bq": ["mq", "bq"], "mq:bv": ["mq", "bv"], "bv:vk": ["bv", "vk"],
};

// 상태
//   app        [첫 줄, 둘째 줄, 색]
//   cb         [회로 상태, 색]  cbNote 오른쪽 설명               (써킷브레이커 ①)
//   door       null(이 방식엔 없음) | 쓰는 자리 수(7개 중)  doorNote  (벌크헤드 ②)
//   aLocal     null(없음) | 글 ID 배열   aLocalNote              (pod A Caffeine ③)
//   aw         [글 쓰기 줄, 색]   aq [pod A 무효화 리스너, 색]
//   bv bq      [pod B 줄, 색]     bLocal  pod B Caffeine            bLocalNote
//   vk         [Valkey 상태, 색]  vkNote 그 아래 설명   vkList  region:42:latest 글 ID 칸 (null 이면 칸 대신 vkKey)
//   feedConn writeConn  피드 · 글 쓰기가 쓰는 커넥션 수   queue  커넥션을 기다리는 요청 수   dbNote
//   mq         { 큐 이름: [토큰, 색] }
//   nums       [[이름, 값, 색], …] 오른쪽 아래 숫자 상자 (4줄까지)
const INIT = {
  app: ["대기", "", "none"], cb: ["닫힘", "ok"], cbNote: "", door: null, doorNote: "", aLocal: null, aLocalNote: "",
  aw: ["대기", "none"], aq: ["대기", "none"], bv: ["대기", "none"], bq: ["대기", "none"], bLocal: null, bLocalNote: "",
  vk: ["정상", "ok"], vkList: null, vkNote: "", vkKey: "", feedConn: 0, writeConn: 0, queue: 0, dbNote: "", mq: {}, nums: [],
};

const f = (id, label, text, kind = "run") => ({ id, label, text, kind });
const n = (v) => v.toLocaleString();

const OUT_NORMAL = (way) => ({
  app: ["피드 150명 · 글 쓰기 3명", "평소처럼 열림", "ok"],
  cb: way === "none" ? ["없음 · Valkey 를 바로 부름", "none"] : ["닫힘 · Valkey 로 보냄", "ok"],
  door: way === "full" ? 0 : null, doorNote: way === "full" ? "동시 7개까지 · 대기 0" : "이 방식엔 없음",
  aLocal: way === "full" ? ["30", "29", "28"] : null, aLocalNote: way === "full" ? "평소 응답을 같이 넣어 둠 (20개)" : "이 방식엔 없음",
  aw: ["글 쓰기 · 커넥션 1개씩 잠깐", "ok"], vk: ["정상", "ok"], vkNote: "", vkKey: "글 30개", writeConn: 1,
  nums: [["피드", "평소처럼", "ok"], ["글 쓰기", "평소처럼", "ok"]],
});
const PAUSE = { vk: ["멈춤 · docker pause · 응답 없음", "bad"], vkNote: "프로세스와 TCP 연결은 살아 있어서 바로 끊기지 않는다", vkKey: "못 읽음" };

export const SCENARIOS = {
  outage: {
    label: "Valkey 가 멈춘 3초",
    lead: "저녁 피크: 피드 150명(요청 → 20ms 쉼 → 요청 …)과 글 쓰기 3명이 함께 돌아가는 중에 Valkey 가 응답을 멈춥니다. Valkey 명령 타임아웃 200ms, 커넥션 풀 10개, DB 폴백 쿼리 100ms(폴백이 몰려 느려진 DB), 커넥션 대기 최대 1초(실험값). pod B 와 RabbitMQ 는 이 장면에서 쓰지 않습니다.",
    lanes: { a1: "① 써킷브레이커 valkey", a2: "② 벌크헤드 feedDb", a3: "③ Caffeine (pod A 힙)", aw: "글 쓰기", aq: "Caffeine 무효화 리스너", bv: "Valkey 캐시 리스너", bq: "Caffeine 무효화 리스너", b3: "③ Caffeine (pod B 힙)" },
    off: ["aq", "bv", "bq", "b3", "mq"],
    mqRows: [],
    unit: "ms", axis: { max: 3000, ticks: [0, 1000, 2000, 3000] }, tl: { vk: "Valkey", cb: "① 회로", feed: "피드 요청", write: "글 쓰기" },
    ways: {
      none: {
        name: "가 · 폴백 없음 (노트 07 · lab step06 그대로)", rule: "Valkey 명령이 200ms 안에 답이 없으면 그대로 오류(500)",
        stages: [
          { title: "평소: 피드는 Valkey 에서, 글 쓰기는 PostgreSQL 에. 둘은 서로 상관없다", flows: [f("app:a1", "피드", "피드 150명"), f("a1:vk", "읽기", "목록 · 요약 읽기"), f("app:aw", "글 쓰기", "글 쓰기 3명"), f("aw:db", "INSERT", "글 + outbox 커밋")], patch: OUT_NORMAL("none") },
          { title: "Valkey 가 멈춘다. 피드 요청은 평소처럼 Valkey 로 가지만 답이 오지 않는다", flows: [f("app:a1", "피드", "피드 150명"), f("a1:vk", "응답 없음", "ZREVRANGE → 답이 없음", "bad")], patch: { ...PAUSE, app: ["피드 150명", "기다리는 중", "hold"], cb: ["없음 · Valkey 를 바로 부름", "none"], nums: [["피드", "Valkey 답을 기다림", "hold"], ["글 쓰기", "평소처럼", "ok"]] } },
          { title: "200ms: 타임아웃 → 피드는 오류(500). 다음 요청도 똑같이 200ms 를 기다린다", flows: [f("a1:vk", "타임아웃", "타임아웃 → 500", "bad")], patch: { app: ["피드 150명", "200ms 기다리고 500", "bad"], nums: [["피드 성공", "0", "bad"], ["피드 실패 (누적)", "계속 늘어남", "bad"], ["글 쓰기", "평소처럼", "ok"]] } },
          { title: "글 쓰기는 Valkey 를 쓰지 않아 평소처럼 커밋된다", flows: [f("app:aw", "글 쓰기", "글 쓰기 3명"), f("aw:db", "INSERT", "글 + outbox 커밋")], patch: { aw: ["평소처럼 커밋", "ok"] } },
          { title: `3초 끝: 피드 성공 0 · 실패 ${n(TEST.none.feedFail)}. 글 쓰기는 ${TEST.none.writeOk}건 모두 성공`, flows: [], focus: ["db"], note: "피드는 3초 내내 오류, 글 쓰기는 멀쩡함", patch: { app: ["피드 전부 오류", `글 쓰기 ${TEST.none.writeOk}건 성공`, "bad"], writeConn: 0, nums: [["피드 성공", "0", "bad"], ["피드 실패", n(TEST.none.feedFail), "bad"], ["글 쓰기 성공 · 실패", `${TEST.none.writeOk} · ${TEST.none.writeFail}`, "ok"], ["가장 늦은 피드 · 글 쓰기", `${TEST.none.feedMaxMs}ms · ${TEST.none.writeMaxMs}ms`, ""]] } },
        ],
        segs: [["vk", 0, 3000, "down", "멈춤"], ["feed", 0, 3000, "fail", "요청마다 200ms 기다리고 500"], ["write", 0, 3000, "ok", "평소처럼"]],
        result: [["피드 성공 · 실패", `0 · ${n(TEST.none.feedFail)}`, "bad"], ["글 쓰기 성공 · 실패", `${TEST.none.writeOk} · ${TEST.none.writeFail}`, "ok"], ["가장 늦은 글 쓰기", `${TEST.none.writeMaxMs}ms`, "ok"]],
        check: { feedOk: TEST.none.feedOk, writeFail: TEST.none.writeFail },
      },
      noDoor: {
        name: "나 · 써킷브레이커 + DB 폴백", rule: "회로가 열리면 Valkey 를 건너뛰고 모두 DB 에서 읽는다. DB 앞에 문(벌크헤드)이 없다",
        stages: [
          { title: "평소: 회로는 닫혀 있고 피드는 Valkey 에서 읽는다", flows: [f("app:a1", "피드", "피드 150명"), f("a1:vk", "읽기", "목록 · 요약 읽기"), f("app:aw", "글 쓰기", "글 쓰기 3명"), f("aw:db", "INSERT", "글 + outbox 커밋")], patch: OUT_NORMAL("noDoor") },
          { title: "Valkey 가 멈춘다. 처음 요청들은 200ms 를 기다리고 실패한다. 회로가 실패를 센다", flows: [f("app:a1", "피드", "피드 150명"), f("a1:vk", "타임아웃", "타임아웃 → 실패로 셈", "bad")], patch: { ...PAUSE, app: ["피드 150명", "200ms 기다림", "hold"], cb: ["닫힘 · 실패를 세는 중", "hold"], cbNote: "최근 20번 중 절반 실패면 연다", nums: [["피드", "200ms 기다리고 실패", "hold"], ["글 쓰기", "평소처럼", "ok"]] } },
          { title: "약 200ms(계산): 실패가 10번 넘게 쌓여 회로가 열린다. 이제 Valkey 를 부르지 않고 모두 DB 로 간다", flows: [f("a1:db", "쿼리 ×150", "회로 열림 → 문 없이 150명이 DB 에서 직접 읽기 (100ms)", "bad")], patch: { cb: ["열림 · 바로 DB 로", "bad"], cbNote: "5초 뒤 3번만 시험", door: null, aw: ["커넥션 차례를 기다림", "hold"], feedConn: 10, writeConn: 0, queue: 140, dbNote: "피드 쿼리 100ms · 140명 줄 섬", app: ["피드 150명", "DB 에서 읽는 중", "hold"], nums: [["피드", "DB 커넥션 줄 140명", "bad"], ["글 쓰기", "커넥션 차례를 기다림", "hold"]] } },
          { title: "글 쓰기도 같은 줄 뒤에 선다. 커넥션 10개를 피드가 다 쥐고 있다", flows: [f("app:aw", "글 쓰기", "글 쓰기 3명"), f("aw:db", "줄 섬", "커넥션을 기다림", "bad")], patch: { aw: ["커넥션을 기다림 (줄 뒤)", "hold"], queue: 143, dbNote: "글 쓰기도 줄 섬 · 143명", nums: [["피드", "DB 커넥션 줄", "bad"], ["글 쓰기", "같은 줄 뒤에서 기다림", "bad"]] } },
          { title: "1초(대기 상한)를 넘긴 요청은 실패한다. 피드도 글 쓰기도 실패가 섞인다", flows: [f("aw:db", "1초 초과", "커넥션 대기 1초 초과 → 실패", "bad"), f("a1:db", "1초 초과", "피드도 1초 넘으면 실패", "bad")], patch: { aw: ["1초 기다리다 실패 섞임", "bad"], app: ["피드 · 글 쓰기", "1초 넘게 기다리다 실패", "bad"], nums: [["피드", "1초 넘으면 실패", "bad"], ["글 쓰기", "1초 넘으면 실패", "bad"]] } },
          { title: `3초 끝: 피드 DB ${TEST.noDoor.db} · 실패 ${TEST.noDoor.feedFail}. 글 쓰기 성공 ${TEST.noDoor.writeOk} · 실패 ${TEST.noDoor.writeFail}. 피드를 살리려다 글 쓰기를 멈췄다`, flows: [], focus: ["db"], note: "글 쓰기 150여 건 → 20건 아래", patch: { feedConn: 0, queue: 0, writeConn: 0, dbNote: "", aw: [`성공 ${TEST.noDoor.writeOk} · 실패 ${TEST.noDoor.writeFail}`, "bad"], app: ["글 쓰기가 멈춤", `가장 늦게 ${n(TEST.noDoor.writeMaxMs)}ms`, "bad"], nums: [["피드 성공 (DB)", n(TEST.noDoor.db), "hold"], ["피드 실패", n(TEST.noDoor.feedFail), "bad"], ["글 쓰기 성공 · 실패", `${TEST.noDoor.writeOk} · ${TEST.noDoor.writeFail}`, "bad"], ["가장 늦은 피드 · 글 쓰기", `${n(TEST.noDoor.feedMaxMs)}ms · ${n(TEST.noDoor.writeMaxMs)}ms`, "bad"]] } },
        ],
        segs: [["vk", 0, 3000, "down", "멈춤"], ["cb", 0, 200, "valid", "닫힘"], ["cb", 200, 3000, "wrong", "열림 (약 200ms 부터, 계산)"], ["feed", 0, 200, "hold", "200ms"], ["feed", 200, 3000, "hold", "DB 커넥션 줄 · 가장 늦게 1.3초"], ["write", 0, 200, "ok"], ["write", 200, 1200, "hold", "피드 뒤에 줄 섬"], ["write", 1200, 3000, "fail", "1초 넘게 기다린 요청은 실패 · 성공도 1초 가까이"]],
        result: [["피드 성공(DB) · 실패", `${TEST.noDoor.db} · ${TEST.noDoor.feedFail}`, "hold"], ["글 쓰기 성공 · 실패", `${TEST.noDoor.writeOk} · ${TEST.noDoor.writeFail}`, "bad"], ["가장 늦은 글 쓰기", `${n(TEST.noDoor.writeMaxMs)}ms`, "bad"]],
        check: { writeOk: TEST.noDoor.writeOk, writeFail: TEST.noDoor.writeFail },
      },
      full: {
        name: "다 · 써킷브레이커 + 벌크헤드 7 + Caffeine", rule: "열리면 DB 로, DB 문(동시 7)이 차면 기다리지 않고 Caffeine 의 마지막 목록",
        stages: [
          { title: "평소: Valkey 에서 읽고, 같은 응답을 pod A 의 Caffeine 에도 넣어 둔다", flows: [f("app:a1", "피드", "피드 150명"), f("a1:vk", "읽기", "목록 · 요약 읽기 → Caffeine 에도 넣음"), f("app:aw", "글 쓰기", "글 쓰기 3명"), f("aw:db", "INSERT", "글 + outbox 커밋")], patch: { ...OUT_NORMAL("full") } },
          { title: "Valkey 가 멈춘다. 처음 요청들은 200ms 를 기다리고 실패 → 이번 요청은 ②로 넘어간다", flows: [f("app:a1", "피드", "피드 150명"), f("a1:vk", "타임아웃", "타임아웃 → 실패로 셈", "bad"), f("a1:a2", "실패", "이번 요청은 ② 로")], patch: { ...PAUSE, app: ["피드 150명", "200ms 기다림", "hold"], cb: ["닫힘 · 실패를 세는 중", "hold"], cbNote: "최근 20번 중 절반 실패면 연다", nums: [["피드", "200ms 기다리고 실패", "hold"], ["글 쓰기", "평소처럼", "ok"]] } },
          { title: "회로가 열린다. ② 문으로 7명만 DB 에 들어가고(100ms), 나머지는 기다리지 않고 ③으로", flows: [f("a1:a2", "열림", "회로 열림 → 바로 ②"), f("a2:db", "7개만", "DB 에서 읽기 · 동시 7개"), f("a2:a3", "가득 참", "기다리지 않고 ③")], patch: { cb: ["열림 · Valkey 안 부름", "bad"], cbNote: "5초 뒤 3번만 시험", door: 7, doorNote: "7/7 · 넘친 요청은 바로 ③", feedConn: 7, dbNote: "피드 7개 · 100ms", aLocalNote: "마지막 목록을 돌려줌 (degraded)", app: ["DB 7개 + Caffeine", "degraded 표시", "hold"], nums: [["피드", "DB 7개씩 + 나머지 Caffeine", "hold"], ["피드 실패", "0", "ok"], ["글 쓰기", "평소처럼", "ok"]] } },
          { title: "글 쓰기는 남은 커넥션 3개로 평소처럼 커밋된다", flows: [f("app:aw", "글 쓰기", "글 쓰기 3명"), f("aw:db", "INSERT", "남은 3개 중 하나로 커밋")], patch: { aw: ["남은 3개로 평소처럼", "ok"], writeConn: 1, nums: [["피드", "DB 7개씩 + 나머지 Caffeine", "hold"], ["피드 실패", "0", "ok"], ["글 쓰기", "남은 3개로 평소처럼", "ok"]] } },
          { title: `3초 끝: 피드 실패 0 (DB ${TEST.full.db} · Caffeine ${n(TEST.full.local)}). 글 쓰기 ${TEST.full.writeOk}건 모두 성공`, flows: [], focus: ["db"], note: "피드는 덜 정확해도 나가고, 글 쓰기는 평소처럼", patch: { feedConn: 0, writeConn: 0, door: 0, doorNote: "동시 7개까지 · 대기 0", dbNote: "", app: ["피드 실패 0", `글 쓰기 ${TEST.full.writeOk}건 성공`, "ok"], nums: [["피드 성공 (DB · Caffeine)", `${TEST.full.db} · ${n(TEST.full.local)}`, "ok"], ["피드 실패", "0", "ok"], ["글 쓰기 성공 · 실패", `${TEST.full.writeOk} · ${TEST.full.writeFail}`, "ok"], ["가장 늦은 피드 · 글 쓰기", `${TEST.full.feedMaxMs}ms · ${TEST.full.writeMaxMs}ms`, "ok"]] } },
        ],
        segs: [["vk", 0, 3000, "down", "멈춤"], ["cb", 0, 200, "valid", "닫힘"], ["cb", 200, 3000, "wrong", "열림 (약 200ms 부터, 계산)"], ["feed", 0, 300, "hold", "처음 몇 건 ~300ms"], ["feed", 300, 3000, "ok", "DB 7개씩 + 나머지 Caffeine · 실패 0"], ["write", 0, 3000, "ok", "남은 3개로 평소처럼"]],
        result: [["피드 실패", "0", "ok"], ["글 쓰기 성공 · 실패", `${TEST.full.writeOk} · ${TEST.full.writeFail}`, "ok"], ["가장 늦은 글 쓰기", `${TEST.full.writeMaxMs}ms`, "ok"]],
        check: { feedFail: TEST.full.feedFail, writeFail: TEST.full.writeFail },
      },
    },
  },
  broadcast: {
    label: "블라인드 · pod 두 개",
    lead: "pod A 와 pod B 가 각자 동네 42 피드를 열어 자기 힙의 Caffeine 에 글 #3 · #2 · #1 을 넣어 둔 상태에서, 평소에(Valkey 정상) 글 #3 이 신고로 가려집니다. 같은 PostBlinded 를 공용 큐 하나로 받을 때와 pod 마다 자기 큐로 받을 때를 비교합니다.",
    lanes: { a1: "① 써킷브레이커 valkey", a2: "② 벌크헤드 feedDb", a3: "③ Caffeine (pod A 힙)", aw: "글 API (블라인드)", aq: "Caffeine 무효화 리스너", bv: "Valkey 캐시 리스너 (공용 큐)", bq: "Caffeine 무효화 리스너", b3: "③ Caffeine (pod B 힙)" },
    off: ["a2"],
    unit: null, axis: null, tl: {},
    ways: {
      shared: {
        name: "공용 큐 하나로 Caffeine 무효화", rule: "Caffeine 무효화 큐도 이름 있는 큐 하나. 두 pod 가 나눠 받는다",
        mqRows: [["cache.post-events", "공용 · Valkey 캐시 리스너"], ["experiment.local-feed.shared", "공용 · Caffeine 무효화 (두 pod 가 나눠 받음)"]],
        stages: [
          { title: "평소: 두 pod 가 각자 피드를 열어 자기 Caffeine 에 #3 · #2 · #1 을 넣어 둔다", flows: [f("app:a1", "피드", "피드 요청 (pod B 도 똑같이)"), f("a1:vk", "읽기", "Valkey 에서 읽고 Caffeine 에 넣음")], patch: { app: ["동네 42 피드", "#3 · #2 · #1", "ok"], cb: ["닫힘 · Valkey 로 보냄", "ok"], aLocal: ["3", "2", "1"], bLocal: ["3", "2", "1"], aLocalNote: "평소 응답", bLocalNote: "평소 응답", vkList: ["3", "2", "1"], mq: { "cache.post-events": ["비어 있음", "none"], "experiment.local-feed.shared": ["비어 있음", "none"] }, aq: ["공용 큐에서 나눠 받음", "none"], bq: ["공용 큐에서 나눠 받음", "none"], bv: ["대기", "none"] } },
          { title: "글 #3 신고 블라인드: blinded_at 과 outbox 행을 한 트랜잭션에 커밋 → 릴레이가 PostBlinded 를 community.events 로", flows: [f("app:aw", "블라인드", "POST /posts/3/blind"), f("aw:db", "UPDATE", "blinded_at + outbox 커밋"), f("db:mq", "PostBlinded", "릴레이 → community.events")], patch: { aw: ["#3 가림", "run"], app: ["신고 처리", "#3 블라인드", "run"], mq: { "cache.post-events": ["PostBlinded #3", "run"], "experiment.local-feed.shared": ["PostBlinded #3 (1부)", "run"] } } },
          { title: "exchange 가 묶인 큐마다 한 부씩 복사한다. 공용 큐의 한 부는 두 pod 중 하나(여기선 A)만 받는다", flows: [f("mq:aq", "1부 → A 만", "공용 큐 1부 → pod A"), f("mq:bv", "PostBlinded", "cache.post-events → Valkey 리스너"), f("bv:vk", "ZREM 3", "ZREM region:42:latest 3 · DEL post:3")], patch: { aq: ["받음 → 동네 42 지움", "run"], bq: ["못 받음 (A 가 가져감)", "bad"], bv: ["ZREM 3 · DEL post:3", "run"], aLocal: null, aLocalNote: "지움 · 다음 읽기가 채움", vkList: ["2", "1"], mq: { "cache.post-events": ["비어 있음", "none"], "experiment.local-feed.shared": ["비어 있음", "none"] } } },
          { title: `결과: 이벤트를 받은 pod ${TEST.shared.got}개, 가려진 #3 이 Caffeine 에 남은 pod ${TEST.shared.left}개(B)`, flows: [], focus: ["b3"], note: "pod B Caffeine 에 #3 이 남음", patch: { aw: ["대기", "none"], bv: ["대기", "none"], aq: ["대기", "none"], bLocalNote: "#3 이 남음 (가려진 글)", nums: [["이벤트를 받은 pod", `${TEST.shared.got}개 (A)`, "hold"], ["#3 이 남은 pod", `${TEST.shared.left}개 (B)`, "bad"]] } },
          { title: "이때 Valkey 가 멈추고 DB 문도 꽉 차면 pod B 는 ③에서 가려진 #3 을 보여 준다 (Caffeine 에 남은 것으로 계산)", flows: [], focus: ["b3", "vk"], note: "pod B: #3 · #2 · #1 (가려진 글 포함)", patch: { vk: ["멈춤 (이어지는 장애)", "bad"], vkList: null, vkKey: "못 읽음", nums: [["이벤트를 받은 pod", `${TEST.shared.got}개 (A)`, "hold"], ["#3 이 남은 pod", `${TEST.shared.left}개 (B)`, "bad"], ["장애 때 pod B ③", "#3 · #2 · #1", "bad"]], app: ["pod B 로 간 사람", "가려진 #3 을 봄", "bad"] } },
        ],
        segs: [],
        result: [["이벤트를 받은 pod", `${TEST.shared.got}개`, "hold"], ["#3 이 남은 pod", `${TEST.shared.left}개`, "bad"], ["장애 때 pod B ③", "#3 포함", "bad"]],
        check: { left: TEST.shared.left },
      },
      broadcast: {
        name: "pod 마다 자기 큐 (브로드캐스트)", rule: "@Queue() 임시 큐를 pod 마다 하나씩 community.events 에 묶는다. 같은 이벤트가 큐마다 한 부씩",
        mqRows: [["cache.post-events", "공용 · Valkey 캐시 리스너"], ["spring.gen-…A", "pod A 전용 · 임시 큐"], ["spring.gen-…B", "pod B 전용 · 임시 큐"]],
        stages: [
          { title: "평소: 두 pod 가 각자 피드를 열어 자기 Caffeine 에 #3 · #2 · #1 을 넣어 둔다", flows: [f("app:a1", "피드", "피드 요청 (pod B 도 똑같이)"), f("a1:vk", "읽기", "Valkey 에서 읽고 Caffeine 에 넣음")], patch: { app: ["동네 42 피드", "#3 · #2 · #1", "ok"], cb: ["닫힘 · Valkey 로 보냄", "ok"], aLocal: ["3", "2", "1"], bLocal: ["3", "2", "1"], aLocalNote: "평소 응답", bLocalNote: "평소 응답", vkList: ["3", "2", "1"], mq: { "cache.post-events": ["비어 있음", "none"], "spring.gen-…A": ["비어 있음", "none"], "spring.gen-…B": ["비어 있음", "none"] }, aq: ["자기 큐 구독 중", "none"], bq: ["자기 큐 구독 중", "none"], bv: ["대기", "none"] } },
          { title: "글 #3 신고 블라인드: blinded_at 과 outbox 행을 한 트랜잭션에 커밋 → 릴레이가 PostBlinded 를 community.events 로", flows: [f("app:aw", "블라인드", "POST /posts/3/blind"), f("aw:db", "UPDATE", "blinded_at + outbox 커밋"), f("db:mq", "PostBlinded", "릴레이 → community.events")], patch: { aw: ["#3 가림", "run"], app: ["신고 처리", "#3 블라인드", "run"], mq: { "cache.post-events": ["PostBlinded #3", "run"], "spring.gen-…A": ["PostBlinded #3", "run"], "spring.gen-…B": ["PostBlinded #3", "run"] } } },
          { title: "exchange 가 큐 세 개에 한 부씩 복사한다. 두 pod 가 각자 받아 자기 Caffeine 을 지우고, 1초 뒤 한 번 더 지운다", flows: [f("mq:aq", "PostBlinded", "pod A 전용 큐 → pod A"), f("mq:bq", "PostBlinded", "pod B 전용 큐 → pod B"), f("mq:bv", "PostBlinded", "cache.post-events → Valkey 리스너"), f("bv:vk", "ZREM 3", "ZREM region:42:latest 3 · DEL post:3")], patch: { aq: ["받음 → 지움 · 1초 뒤 한 번 더", "run"], bq: ["받음 → 지움 · 1초 뒤 한 번 더", "run"], bv: ["ZREM 3 · DEL post:3", "run"], aLocal: null, bLocal: null, aLocalNote: "지움 · 다음 읽기가 채움", bLocalNote: "지움 · 다음 읽기가 채움", vkList: ["2", "1"], mq: { "cache.post-events": ["비어 있음", "none"], "spring.gen-…A": ["비어 있음", "none"], "spring.gen-…B": ["비어 있음", "none"] } } },
          { title: `결과: 이벤트를 받은 pod ${TEST.broadcast.got}개, #3 이 남은 pod ${TEST.broadcast.left}개`, flows: [], focus: ["a3", "b3"], note: "두 pod 모두 지움", patch: { aw: ["대기", "none"], bv: ["대기", "none"], aq: ["자기 큐 구독 중", "none"], bq: ["자기 큐 구독 중", "none"], nums: [["이벤트를 받은 pod", `${TEST.broadcast.got}개 (A · B)`, "ok"], ["#3 이 남은 pod", `${TEST.broadcast.left}개`, "ok"]] } },
          { title: "다음 평소 읽기가 Valkey 의 새 목록(#2 · #1)으로 다시 채운다. 그 전에 장애가 나도 ③은 빈 목록 + degraded 라 가려진 글은 안 나온다", flows: [f("app:a1", "피드", "피드 요청 (pod B 도 똑같이)"), f("a1:vk", "읽기", "#2 · #1 → Caffeine 에 넣음")], patch: { aLocal: ["2", "1"], bLocal: ["2", "1"], aLocalNote: "새 목록", bLocalNote: "새 목록", app: ["동네 42 피드", "#2 · #1", "ok"], aq: ["자기 큐 구독 중", "none"], bq: ["자기 큐 구독 중", "none"], bv: ["대기", "none"] } },
        ],
        segs: [],
        result: [["이벤트를 받은 pod", `${TEST.broadcast.got}개`, "ok"], ["#3 이 남은 pod", `${TEST.broadcast.left}개`, "ok"], ["장애 때 ③", "빈 목록 또는 #2 · #1", "ok"]],
        check: { left: TEST.broadcast.left },
      },
    },
  },
  reconnect: {
    label: "RabbitMQ 재연결",
    lead: "pod A 는 살아 있는데 RabbitMQ 연결만 잠깐 끊깁니다. pod A 전용 임시 큐(exclusive)가 연결과 함께 지워지고, 다시 연결하면 Spring AMQP 가 같은 이름으로 다시 선언합니다(빈 큐). 그 사이에 온 이벤트는 받을 수 없었을 수 있습니다. 실험은 연결을 강제로 닫아(resetConnection) 재현했습니다.",
    lanes: { a1: "① 써킷브레이커 valkey", a2: "② 벌크헤드 feedDb", a3: "③ Caffeine (pod A 힙)", aw: "글 API (블라인드)", aq: "Caffeine 무효화 리스너", bv: "Valkey 캐시 리스너 (공용 큐)", bq: "Caffeine 무효화 리스너", b3: "③ Caffeine (pod B 힙)" },
    off: ["a2", "bq", "b3"],
    unit: null, axis: null, tl: {},
    ways: {
      clear: {
        name: "다시 연결되면 Caffeine 을 통째로 비운다", rule: "ConnectionListener.onCreate → invalidateAll (Redisson 로컬 캐시의 ReconnectionStrategy.CLEAR 와 같은 생각)",
        mqRows: [["cache.post-events", "공용 · Valkey 캐시 리스너"], ["spring.gen-…A", "pod A 전용 · 임시 큐"]],
        stages: [
          { title: "평소: pod A 가 피드를 열어 Caffeine 에 #3 · #2 · #1 을 넣어 두고, 자기 임시 큐를 구독 중", flows: [f("app:a1", "피드", "피드 요청"), f("a1:vk", "읽기", "Valkey 에서 읽고 Caffeine 에 넣음")], patch: { app: ["동네 42 피드", "#3 · #2 · #1", "ok"], cb: ["닫힘 · Valkey 로 보냄", "ok"], aLocal: ["3", "2", "1"], aLocalNote: "평소 응답", vkList: ["3", "2", "1"], mq: { "cache.post-events": ["비어 있음", "none"], "spring.gen-…A": ["구독 중", "ok"] }, aq: ["자기 큐 구독 중", "ok"], bv: ["대기", "none"] } },
          { title: "RabbitMQ 연결이 끊긴다. exclusive · auto-delete 인 pod A 전용 큐가 함께 지워진다", flows: [f("mq:aq", "연결 끊김", "연결이 닫힘 → 임시 큐 삭제", "bad")], patch: { aq: ["연결 끊김", "bad"], mq: { "cache.post-events": ["비어 있음", "none"], "spring.gen-…A": ["지워짐", "bad"] } } },
          { title: "그 사이 다른 pod 의 릴레이가 보낸 PostBlinded 는 공용 큐로만 가고, pod A 전용 큐가 없어 Caffeine 은 못 지운다 (이럴 수 있다는 그림)", flows: [f("app:aw", "블라인드", "POST /posts/3/blind"), f("aw:db", "UPDATE", "blinded_at + outbox 커밋"), f("db:mq", "PostBlinded", "릴레이 → community.events"), f("mq:bv", "PostBlinded", "cache.post-events → Valkey 리스너"), f("bv:vk", "ZREM 3", "ZREM region:42:latest 3")], patch: { aw: ["#3 가림", "run"], bv: ["ZREM 3 · DEL post:3", "run"], vkList: ["2", "1"], aLocalNote: "#3 이 남았을 수 있음", mq: { "cache.post-events": ["비어 있음", "none"], "spring.gen-…A": ["없음 · 놓침", "bad"] } } },
          { title: "다시 연결: 새 연결이 만들어지는 순간(onCreate) Caffeine 을 통째로 비우고, 같은 이름의 임시 큐를 다시 선언해 묶는다 (지워졌던 동안의 메시지는 없음)", flows: [f("mq:aq", "다시 선언", "다시 연결 → 같은 이름 spring.gen-… 큐 다시 선언")], patch: { aw: ["대기", "none"], aq: ["큐 다시 구독 · Caffeine 비움", "run"], aLocal: null, aLocalNote: "통째로 비움 (invalidateAll)", bv: ["대기", "none"], mq: { "cache.post-events": ["비어 있음", "none"], "spring.gen-…A": ["다시 선언 · 구독 중", "ok"] } } },
          { title: "다음 평소 읽기가 Valkey 의 새 목록(#2 · #1)으로 Caffeine 을 다시 채운다", flows: [f("app:a1", "피드", "피드 요청"), f("a1:vk", "읽기", "#2 · #1 → Caffeine 에 넣음")], patch: { aLocal: ["2", "1"], aLocalNote: "새 목록", app: ["동네 42 피드", "#2 · #1", "ok"], aq: ["큐 구독 중", "ok"], nums: [["재연결 때 Caffeine", "통째로 비움", "ok"]] } },
          { title: "그 뒤 #2 가 가려지면 다시 선언한 큐로 받아 지운다 (실험: 다시 연결한 뒤 블라인드 이벤트를 받아 목록을 지움)", flows: [f("aw:db", "UPDATE", "#2 blinded_at + outbox 커밋"), f("db:mq", "PostBlinded", "릴레이 → PostBlinded #2"), f("mq:aq", "PostBlinded", "pod A 큐로 받음 → 지움"), f("mq:bv", "PostBlinded", "cache.post-events → Valkey 리스너"), f("bv:vk", "ZREM 2", "ZREM region:42:latest 2")], patch: { aw: ["#2 가림", "run"], app: ["동네 42 피드", "다음 읽기부터 #1", "ok"], aq: ["받음 → 지움 · 1초 뒤 한 번 더", "run"], aLocal: null, aLocalNote: "지움", bv: ["ZREM 2 · DEL post:2", "run"], vkList: ["1"], nums: [["재연결 때 Caffeine", "통째로 비움", "ok"], ["다시 선언한 큐로 다음 이벤트", "받아서 지움", "ok"]] } },
        ],
        segs: [],
        result: [["재연결 때 Caffeine", "통째로 비움", "ok"], ["임시 큐", "같은 이름으로 다시 선언", "ok"], ["다음 블라인드 이벤트", "받아서 지움", "ok"]],
        check: {},
      },
    },
  },
};

/** 단계마다 그때까지 쌓인 상태 */
export function timeline(stages) {
  let s = { ...INIT };
  return stages.map((st) => (s = { ...s, ...st.patch }));
}
