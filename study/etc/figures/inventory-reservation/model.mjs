// 재고 예약 그림의 장면 모델. 장면마다 카드 둘(바꾸기 전 · 바꾼 뒤)이 같은 시계로 움직인다.
// 단계의 set 은 앞 단계 위에 덮어쓴다: 칩은 id: [글자, 종류], 칸은 id: [글자, 종류]. 종류: none run ok hold bad
// 재고 10개, 커넥션 10개 같은 숫자는 설명용 예시다. 원문의 숫자: 재고 5만 개, 풀 상한 1,000행, 읽기 50% · 트랜잭션 33% 감소, CPU 50% · 16%.
export const STAGE_SECONDS = 3;

const chip = (id, x, y, w, label, h = 42) => ({ id, x, y, w, h, label });
const cells = (prefix, n, { x, y, w, h, cols, gap = 6 }) =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i + 1}`, x: x + (i % cols) * (w + gap), y: y + Math.floor(i / cols) * (h + gap), w, h }));
const fill = (prefix, from, to, text, kind) =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [`${prefix}${from + i}`, [text ?? `#${from + i}`, kind]]));

const buyers = [["A", "1개"], ["B", "3개"], ["C", "1개"], ["D", "1개"]];
const buyerChips = buyers.map(([k, n], i) => chip(k, 8, 10 + i * 53, 170, `결제 ${k} · ${n} 예약`));
const buyerArrows = Object.fromEntries(buyers.map(([k], i) => [k, `M178 ${31 + i * 53} H226`]));

export const SCENES = {
  atomic: {
    label: "1. 두 시스템 → 한 DB",
    lead: "결제가 끝나면 원장을 줄이고 예약을 지워야 합니다. 그 사이에 서버가 죽으면 어떻게 될까요? (재고 10개, 1개 구매)",
    cards: [
      {
        key: "before", tag: "Redis 시절", name: "Redis 예약 + MySQL 원장", sub: "두 저장소라 한 트랜잭션으로 못 묶는다",
        boxes: [["결제 서버", 8, 10, 150, 208], ["Redis", 226, 10, 306, 88], ["MySQL", 226, 118, 306, 100]],
        chips: [chip("step", 16, 40, 134, "하는 일"), chip("pay", 16, 92, 134, "결제"), chip("resv", 238, 40, 282, "예약"), chip("ledger", 238, 152, 282, "재고 원장")],
        arrows: { r: "M158 54 H226", m: "M158 168 H226" },
        init: { step: ["시작", "none"], pay: ["아직", "none"], resv: ["0개", "none"], ledger: ["10개", "ok"] },
        stages: [
          { title: "예약: Redis 에 1개를 잡아 둔다", on: { r: "run" }, set: { step: ["예약", "run"], resv: ["1개 잡아 둠", "hold"] } },
          { title: "결제 성공", set: { step: ["결제 확인", "run"], pay: ["성공", "ok"] } },
          { title: "MySQL 원장을 먼저 줄인다 (커밋됨)", on: { m: "run" }, set: { step: ["원장 차감", "run"], ledger: ["9개 · 커밋됨", "ok"] } },
          { title: "Redis 예약을 지우기 직전에 서버가 죽는다", on: { r: "bad" }, set: { step: ["죽음 ×", "bad"] } },
          { title: "원장은 줄었는데 예약도 남았다 → 팔 수 있는 1개를 못 판다", set: { resv: ["1개 · 안 지워짐", "bad"] } },
        ],
        result: [["원장", "9개"], ["남은 예약", "1개"], ["팔 수 있다고 보는 수", "8개 (실제 9개)", "bad"]],
      },
      {
        key: "after", tag: "바꾼 뒤", name: "예약도 원장도 MySQL", sub: "한 트랜잭션이라 둘 다 되거나 둘 다 안 된다",
        boxes: [["결제 서버", 8, 10, 150, 208], ["MySQL", 226, 10, 306, 208]],
        chips: [chip("step", 16, 40, 134, "하는 일"), chip("pay", 16, 92, 134, "결제"), chip("tx", 238, 40, 282, "트랜잭션"), chip("resv", 238, 96, 282, "예약 (reserved_quantities)"), chip("ledger", 238, 152, 282, "재고 원장")],
        arrows: { m: "M158 114 H226" },
        init: { step: ["시작", "none"], pay: ["아직", "none"], tx: ["없음", "none"], resv: ["0개", "none"], ledger: ["10개", "ok"] },
        stages: [
          { title: "예약: MySQL 에 1개를 잡아 둔다", on: { m: "run" }, set: { step: ["예약", "run"], tx: ["커밋됨", "ok"], resv: ["1개 잡아 둠", "hold"] } },
          { title: "결제 성공", set: { step: ["결제 확인", "run"], pay: ["성공", "ok"], tx: ["없음", "none"] } },
          { title: "한 트랜잭션에서 예약 삭제 + 원장 차감 (커밋 전)", on: { m: "run" }, set: { step: ["확정 중", "run"], tx: ["열림 · 커밋 전", "run"], resv: ["0개 · 커밋 전", "run"], ledger: ["9개 · 커밋 전", "run"] } },
          { title: "커밋 직전에 서버가 죽는다 → 둘 다 되돌아간다", on: { m: "bad" }, set: { step: ["죽음 ×", "bad"], tx: ["롤백", "bad"], resv: ["1개 잡아 둠", "hold"], ledger: ["10개", "ok"] } },
          { title: "확정을 다시 실행하면 둘이 함께 바뀐다", on: { m: "run" }, set: { step: ["다시 확정", "run"], tx: ["커밋됨", "ok"], resv: ["0개", "ok"], ledger: ["9개", "ok"] } },
        ],
        result: [["원장", "9개"], ["남은 예약", "0개"], ["팔 수 있다고 보는 수", "9개 (실제 9개)", "ok"]],
      },
    ],
  },
  rows: {
    label: "2. 한 행 → 1개당 한 행",
    lead: "인기 상품 하나(재고 10개)에 결제 넷이 동시에 들어옵니다. A 1개, B 3개, C 1개, D 1개를 예약합니다.",
    cards: [
      {
        key: "before", tag: "실패한 시도", name: "상품당 한 행, 수량 컬럼", sub: "UPDATE … SET quantity = quantity - n",
        boxes: [["MySQL", 226, 10, 306, 201]],
        chips: [...buyerChips, chip("row", 238, 74, 282, "상품 행 · quantity", 60)],
        arrows: buyerArrows,
        init: { row: ["10", "ok"] },
        stages: [
          { title: "A 가 행을 잠근다. B · C · D 는 줄을 선다", on: { A: "run", B: "wait", C: "wait", D: "wait" }, set: { A: ["잠금 쥠", "run"], B: ["기다림", "hold"], C: ["기다림", "hold"], D: ["기다림", "hold"], row: ["10 · A 가 잠금", "run"] } },
          { title: "A 끝, B 차례. C · D 는 계속 기다린다", on: { B: "run", C: "wait", D: "wait" }, set: { A: ["끝 ✓", "ok"], B: ["잠금 쥠", "run"], row: ["9 · B 가 잠금", "run"] } },
          { title: "B 끝, C 차례. D 는 계속 기다린다", on: { C: "run", D: "wait" }, set: { B: ["끝 ✓", "ok"], C: ["잠금 쥠", "run"], row: ["6 · C 가 잠금", "run"] } },
          { title: "C 끝, 드디어 D 차례", on: { D: "run" }, set: { C: ["끝 ✓", "ok"], D: ["잠금 쥠", "run"], row: ["5 · D 가 잠금", "run"] } },
          { title: "모두 끝. 인기 상품일수록 줄이 길어진다", set: { D: ["끝 ✓", "ok"], row: ["4", "ok"] } },
        ],
        result: [["줄을 선 결제", "3건", "bad"], ["D 의 차례", "네 번째"], ["남은 재고", "4개"]],
      },
      {
        key: "after", tag: "바꾼 뒤", name: "재고 1개당 한 행", sub: "SELECT … LIMIT n FOR UPDATE SKIP LOCKED",
        boxes: [["MySQL · 한 칸 = 재고 1개", 226, 10, 306, 201]],
        chips: buyerChips, arrows: buyerArrows,
        cells: cells("u", 10, { x: 240, y: 50, w: 50, h: 66, cols: 5, gap: 7 }),
        init: fill("u", 1, 10, null, "ok"),
        stages: [
          { title: "잠긴 행은 건너뛰고(SKIP LOCKED) 각자 다른 행을 잡는다", on: { A: "run", B: "run", C: "run", D: "run" }, set: { A: ["#1 잠금", "run"], B: ["#2 · #3 · #4 잠금", "run"], C: ["#5 잠금", "run"], D: ["#6 잠금", "run"], u1: ["A", "run"], ...fill("u", 2, 4, "B", "run"), u5: ["C", "run"], u6: ["D", "run"] } },
          { title: "넷이 동시에 끝난다. 잡은 행은 풀에서 지운다", set: { A: ["끝 ✓", "ok"], B: ["끝 ✓", "ok"], C: ["끝 ✓", "ok"], D: ["끝 ✓", "ok"], ...fill("u", 1, 6, "–", "none") } },
        ],
        result: [["줄을 선 결제", "0건", "ok"], ["D 의 차례", "바로"], ["남은 재고", "4개"]],
      },
    ],
  },
  refill: {
    label: "3. 빈 풀 채우기",
    lead: "재고 5만 개를 모두 행으로 만들 수는 없어, 상품 · 위치마다 최대 1,000행만 두고 원장에서 채웁니다. 풀이 비었을 때 A 와 B 가 동시에 오면?",
    cards: [
      {
        key: "before", tag: "처음 설정", name: "REPEATABLE READ (MySQL 기본값)", sub: "빈 범위를 FOR UPDATE 로 읽으면 갭 잠금이 남는다",
        boxes: [["MySQL", 226, 10, 306, 208]],
        chips: [chip("A", 8, 40, 170, "결제 A"), chip("B", 8, 152, 170, "결제 B"), chip("pool", 238, 40, 282, "예약 풀 (최대 1,000행)"), chip("gap", 238, 96, 282, "빈 범위의 갭 잠금"), chip("lock", 238, 152, 282, "채우기 잠금 (한 명만)")],
        arrows: { A: "M178 61 H226", B: "M178 173 H226" },
        init: { A: ["도착", "none"], B: ["도착", "none"], pool: ["0행", "hold"], gap: ["없음", "none"], lock: ["없음", "none"] },
        stages: [
          { title: "A 와 B 가 풀을 읽는다 → 0행", on: { A: "run", B: "run" }, set: { A: ["읽음 · 0행", "run"], B: ["읽음 · 0행", "run"] } },
          { title: "0행인데도 빈 범위에 갭 잠금이 걸린다", set: { gap: ["A 와 B 둘 다 쥠", "bad"] } },
          { title: "A 가 채우기 잠금을 얻고, B 는 기다린다", on: { A: "run", B: "wait" }, set: { A: ["채우기 담당", "run"], B: ["A 를 기다림", "hold"], lock: ["A 가 쥠", "run"] } },
          { title: "A 의 INSERT 가 B 의 갭 잠금에 막힌다", on: { A: "bad", B: "wait" }, set: { A: ["INSERT 막힘 ×", "bad"] } },
          { title: "A 는 B 를, B 는 A 를 기다린다 → 데드락 위험", on: { A: "bad", B: "bad" }, set: { A: ["B 를 기다림", "bad"], B: ["A 를 기다림", "bad"] } },
        ],
        result: [["풀", "0행"], ["INSERT", "막힘", "bad"], ["A · B", "서로 기다림", "bad"]],
      },
      {
        key: "after", tag: "바꾼 뒤", name: "READ COMMITTED", sub: "이 트랜잭션만 격리 수준을 바꿨다",
        boxes: [["MySQL", 226, 10, 306, 208]],
        chips: [chip("A", 8, 40, 170, "결제 A"), chip("B", 8, 152, 170, "결제 B"), chip("pool", 238, 40, 282, "예약 풀 (최대 1,000행)"), chip("gap", 238, 96, 282, "빈 범위의 갭 잠금"), chip("lock", 238, 152, 282, "채우기 잠금 (한 명만)")],
        arrows: { A: "M178 61 H226", B: "M178 173 H226" },
        init: { A: ["도착", "none"], B: ["도착", "none"], pool: ["0행", "hold"], gap: ["없음", "none"], lock: ["없음", "none"] },
        stages: [
          { title: "A 와 B 가 풀을 읽는다 → 0행", on: { A: "run", B: "run" }, set: { A: ["읽음 · 0행", "run"], B: ["읽음 · 0행", "run"] } },
          { title: "빈 범위에 갭 잠금이 남지 않는다", set: { gap: ["없음", "ok"] } },
          { title: "A 가 채우기 잠금을 얻고, B 는 기다린다", on: { A: "run", B: "wait" }, set: { A: ["채우기 담당", "run"], B: ["A 를 기다림", "hold"], lock: ["A 가 쥠", "run"] } },
          { title: "A 가 원장을 보고 풀을 1,000행으로 채운다", on: { A: "run", B: "wait" }, set: { A: ["INSERT 성공", "ok"], pool: ["1,000행", "ok"] } },
          { title: "A 와 B 가 1행씩 예약한다. 조금 늦었을 뿐 품절이 아니다", on: { A: "run", B: "run" }, set: { A: ["예약 ✓", "ok"], B: ["예약 ✓", "ok"], lock: ["풀림", "none"], pool: ["998행", "ok"] } },
        ],
        result: [["풀", "998행"], ["INSERT", "한 명만 실행", "ok"], ["A · B", "둘 다 예약", "ok"]],
      },
    ],
  },
  locks: {
    label: "4. 잠금 2개 → 1개",
    lead: "재고 3개를 예약할 때 InnoDB 가 거는 행 잠금을 셉니다. 기본키를 어떻게 잡느냐에 따라 두 배 차이가 납니다.",
    cards: [
      {
        key: "before", tag: "첫 시제품", name: "자동 증가 id 가 기본키", sub: "PRIMARY KEY (id) + 상품으로 찾는 보조 인덱스",
        boxes: [["보조 인덱스 (상품으로 찾기)", 8, 10, 524, 94], ["클러스터드 인덱스 (실제 행)", 8, 124, 524, 94]],
        cells: [...cells("s", 3, { x: 24, y: 42, w: 156, h: 48, cols: 3, gap: 12 }), ...cells("c", 3, { x: 24, y: 156, w: 156, h: 48, cols: 3, gap: 12 })],
        arrows: { a1: "M102 104 V124", a2: "M270 104 V124", a3: "M438 104 V124" },
        init: { ...fill("s", 1, 3, "열림", "none"), ...fill("c", 1, 3, "열림", "none") },
        stages: [
          { title: "WHERE 조건에 맞는 행을 보조 인덱스에서 찾는다", set: fill("s", 1, 3, "찾음", "hold") },
          { title: "보조 인덱스에 잠금 3개", set: fill("s", 1, 3, "잠금", "run") },
          { title: "실제 행에도 잠금 3개", on: { a1: "run", a2: "run", a3: "run" }, set: fill("c", 1, 3, "잠금", "run") },
        ],
        result: [["예약", "3개"], ["행 잠금", "6개", "bad"], ["재고 1개당", "2개"]],
      },
      {
        key: "after", tag: "바꾼 뒤", name: "조건 컬럼을 담은 복합 기본키", sub: "PRIMARY KEY (shop_id, inventory_item_id, inventory_group_id, id)",
        boxes: [["클러스터드 인덱스 (찾기 = 실제 행)", 8, 10, 524, 94]],
        cells: cells("c", 3, { x: 24, y: 42, w: 156, h: 48, cols: 3, gap: 12 }),
        notes: [["보조 인덱스를 거치지 않는다", 24, 160]],
        arrows: {},
        init: fill("c", 1, 3, "열림", "none"),
        stages: [
          { title: "WHERE 조건에 맞는 행을 기본키에서 바로 찾는다", set: fill("c", 1, 3, "찾음", "hold") },
          { title: "실제 행에 잠금 3개", set: fill("c", 1, 3, "잠금", "run") },
          { title: "더 잠글 곳이 없다", set: {} },
        ],
        result: [["예약", "3개"], ["행 잠금", "3개", "ok"], ["재고 1개당", "1개"]],
      },
    ],
  },
  conn: {
    label: "5. 진짜 병목: 커넥션",
    lead: "쿼리도 빠르고 CPU 도 남는데 처리량이 막혔습니다. 커넥션 10개를 나눠 쓰고, 예약 6건이 한꺼번에 들어옵니다.",
    cards: [
      {
        key: "before", tag: "정리 전", name: "처리량이 막혔을 때", sub: "결제 경로의 다른 코드가 커넥션을 오래 쥔다",
        boxes: [["커넥션 풀 (예시 10개)", 8, 10, 524, 82], ["줄 선 예약", 8, 104, 254, 114], ["보이는 지표", 278, 104, 254, 114]],
        cells: [...cells("p", 10, { x: 20, y: 40, w: 44, h: 40, cols: 10, gap: 7 }), ...cells("w", 4, { x: 20, y: 140, w: 50, h: 50, cols: 4, gap: 8 })],
        chips: [chip("cpu", 290, 130, 230, "CPU", 38), chip("who", 290, 174, 230, "누가 커넥션을 쥐었나", 38)],
        arrows: {},
        init: { ...fill("p", 1, 10, "빔", "none"), ...fill("w", 1, 4, "–", "none"), cpu: ["여유", "ok"], who: ["모름", "none"] },
        stages: [
          { title: "다른 결제 코드가 커넥션 8개를 오래 쥐고 있다", set: fill("p", 1, 8, "다른", "hold") },
          { title: "예약 6건이 온다. 2건만 들어가고 4건은 줄을 선다", set: { ...fill("p", 9, 10, "예약", "run"), ...fill("w", 1, 4, "예약", "bad") } },
          { title: "CPU 와 쿼리 속도만 보면 문제가 없어 보인다", set: { cpu: ["여유 · 쿼리도 빠름", "ok"] } },
          { title: "SQL 마다 업무 이름표를 달아 쥔 시간을 잰다", set: { who: ["다른 결제 코드가 오래 쥠", "bad"] } },
        ],
        result: [["바로 들어간 예약", "2건"], ["줄 선 예약", "4건", "bad"], ["범인", "오래 쥔 커넥션"]],
      },
      {
        key: "after", tag: "정리 후", name: "목표 처리량에 닿은 뒤", sub: "주 DB 의 읽기 50% · 트랜잭션 33% 를 없앴다",
        boxes: [["커넥션 풀 (예시 10개)", 8, 10, 524, 82], ["줄 선 예약", 8, 104, 254, 114], ["보이는 지표", 278, 104, 254, 114]],
        cells: [...cells("p", 10, { x: 20, y: 40, w: 44, h: 40, cols: 10, gap: 7 }), ...cells("w", 4, { x: 20, y: 140, w: 50, h: 50, cols: 4, gap: 8 })],
        chips: [chip("cpu", 290, 130, 230, "CPU (원문의 플래시 세일)", 38), chip("who", 290, 174, 230, "누가 커넥션을 쥐었나", 38)],
        arrows: {},
        init: { ...fill("p", 1, 10, "빔", "none"), ...fill("w", 1, 4, "–", "none"), cpu: ["–", "none"], who: ["업무별로 보임", "ok"] },
        stages: [
          { title: "다른 코드는 필요한 만큼만 쥔다 (예시 4개)", set: fill("p", 1, 4, "다른", "hold") },
          { title: "예약 6건이 모두 바로 들어간다", set: fill("p", 5, 10, "예약", "run") },
          { title: "예약은 짧게 쓰고 돌려준다", set: fill("p", 5, 10, "빔", "none") },
          { title: "CPU 도 여유가 있다", set: { cpu: ["라이터 50% · 리더 16% 아래", "ok"] } },
        ],
        result: [["바로 들어간 예약", "6건"], ["줄 선 예약", "0건", "ok"], ["범인", "없음"]],
      },
    ],
  },
};

// 앞 단계 위에 덮어쓴 단계별 상태
export const timeline = (card) => {
  let s = { ...card.init };
  return card.stages.map((st) => (s = { ...s, ...st.set }));
};
