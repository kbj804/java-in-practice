// 그림의 시각은 실제 사고(카드 전취소) 로그 값이다.
export const sec = (hms) => { const [h, m, s] = hms.split(":").map(Number); return h * 3600 + m * 60 + s; };
export const hms = (t) => [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map((v) => String(v).padStart(2, "0")).join(":");

export const APPROVED = sec("19:49:28");   // 승인
export const WINDOW_END = sec("19:58:04"); // 대사 구간 끝 = 실행 시각 - 2분
export const CANCELED = sec("19:59:09");   // 취소
export const QUERIED = sec("20:00:04");    // 나이스페이 조회 시각

// 그 시점까지 일어난 일로 본 이 거래의 상태
export const stateAt = (until) => (until >= CANCELED ? "취소" : until >= APPROVED ? "승인" : "없음");

// 각 쪽이 어느 시점까지 반영하나. 수정 전 나이스페이는 조회 시각, 수정 후에는 구간 끝.
export const seen = { before: { nicepay: QUERIED, db: WINDOW_END }, after: { nicepay: WINDOW_END, db: WINDOW_END } };
