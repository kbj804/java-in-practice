# 01. 재고 예약을 Redis 에서 MySQL 로: 행을 나눠 경합 줄이기

Shopify 가 재고 예약을 Redis 에서 MySQL 로 옮긴 사례를 정리했습니다. "동시성 처리는 Redis" 라는 통념과 반대로 간 이야기입니다. [bear_dba 의 Threads 글](https://www.threads.com/@bear_dba/post/DhAIKF4D5Yv)로 알게 됐고, 숫자와 설명은 [Shopify Engineering 원문](https://shopify.engineering/scaling-inventory-reservations)과 대조했습니다.

## 세 줄 요약

1. **옮긴 이유는 속도가 아니라 정합성입니다.** 예약(Redis)과 재고 원장(MySQL)이 다른 시스템에 있어 한 트랜잭션으로 묶을 수 없었습니다.
2. **옮길 수 있었던 이유는 행을 나눴기 때문입니다.** 상품당 한 행이 아니라 재고 1개당 한 행을 두고, 잠긴 행은 `SKIP LOCKED` 로 건너뜁니다.
3. **마지막 병목은 쿼리가 아니라 커넥션이었습니다.** 같은 DB 를 쓰는 다른 코드가 커넥션을 오래 쥐고 있었습니다.

[인터랙티브 그림 열기](https://kbj804.github.io/java-in-practice/study/etc/figures/inventory-reservation/index-light.html) (장면 5개, 단계별 재생)

## 먼저 알아둘 말

| 말 | 뜻 |
|---|---|
| 예약 (reserve) | 결제가 진행되는 몇 분 동안 재고를 잠깐 잡아 두는 일 |
| 확정 (claim) | 결제가 성공한 뒤 원장에서 재고를 영구히 빼는 일 |
| 원장 (ledger) | 진짜 재고 수량. 기준이 되는 값 |
| 오버셀 / 언더셀 | 없는 재고를 파는 것 / 있는 재고를 못 파는 것 |

## 1. 왜 옮겼나: 두 시스템은 한 번에 못 바꾼다

![예약 정리 직전에 서버가 죽었을 때: 두 시스템과 한 DB](figures/inventory-reservation/figure-atomic-light.png)

Redis 방식은 상품마다 수량 키를 두고 예약이면 `DECR`, 풀면 `INCR` 했습니다. 동시성은 잘 버텼습니다. 문제는 확정입니다. MySQL 원장을 줄이는 일과 Redis 예약을 지우는 일이 따로라서, 그 사이에 실패하면 어긋납니다.

| 무엇이 빠졌나 | 결과 |
|---|---|
| 원장 차감이 빠짐 (팔렸는데 안 줄어듦) | 오버셀 |
| 예약 삭제가 빠짐 (줄었는데 예약도 남음) | 언더셀 |

둘을 같은 MySQL 에 두면 한 트랜잭션이라 둘 다 되거나 둘 다 안 됩니다. Redis 방식은 여러 창고 위치를 구분하지 못했고, 클러스터를 따로 운영하는 부담도 있었습니다.

## 2. 어떻게 버텼나: 재고 1개당 한 행

![상품당 한 행은 줄을 서고, 재고 1개당 한 행은 동시에 잡는다](figures/inventory-reservation/figure-rows-light.png)

예전에 MySQL 로 시도했을 때는 상품당 한 행에 수량 컬럼을 뒀습니다. 인기 상품일수록 모두가 같은 행의 잠금을 기다려 실패했습니다.

이번에는 재고가 10개면 행도 10개입니다. 3개를 예약하면 행 3개를 가져갑니다. 다른 트랜잭션이 잠근 행은 기다리지 않고 건너뜁니다. 흐름을 SQL 로 옮기면 이렇습니다(설명용으로 쓴 것으로, 원문의 쿼리가 아닙니다).

```sql
BEGIN;
SELECT id FROM reservation_units
 WHERE shop_id = ? AND inventory_item_id = ? AND inventory_group_id = ?
 LIMIT 3 FOR UPDATE SKIP LOCKED;          -- 잠긴 행은 건너뛰고 3개

DELETE FROM reservation_units WHERE ...;  -- 잡은 3개를 풀에서 빼고
INSERT INTO reserved_quantities ...;      -- 예약 기록을 남긴다
COMMIT;
```

## 3. 행이 너무 많아지지 않나: 최대 1,000행만 두고 채운다

![풀이 비었을 때 REPEATABLE READ 와 READ COMMITTED](figures/inventory-reservation/figure-refill-light.png)

재고 5만 개에 위치가 10곳이면 50만 행입니다. 그래서 상품 · 위치마다 **최대 1,000행**만 풀에 두고, 줄어들면 원장을 보고 채웁니다. 1,000 은 플래시 세일 때의 예약 속도를 보고 정한 값입니다.

풀이 비면 예약하던 트랜잭션이 직접 채웁니다. 잠금으로 **한 명만** 채우고 나머지는 기다립니다. 그 예약은 조금 늦어지지만, 재고가 있는데 품절이라고 하지는 않습니다.

여기서 격리 수준이 걸렸습니다. MySQL 기본값 `REPEATABLE READ` 에서는 빈 범위를 `FOR UPDATE` 로 읽어도 갭 잠금이 남아, 채우려는 `INSERT` 를 막고 데드락까지 날 수 있었습니다. 이 트랜잭션만 `READ COMMITTED` 로 바꿔 풀었습니다.

## 4. 성패를 가른 세부 설계

![자동 증가 기본키는 잠금 6개, 복합 기본키는 3개](figures/inventory-reservation/figure-locks-light.png)

| 문제 | 해결 |
|---|---|
| 자동 증가 `id` 가 기본키라 보조 인덱스와 실제 행을 둘 다 잠금 (행당 2개) | 조건 컬럼을 담은 복합 기본키 `(shop_id, inventory_item_id, inventory_group_id, id)` → 행당 1개 |
| 예약과 확정이 두 테이블을 다른 순서로 잠가 데드락 | 예약은 항상 `reservation_units` 삭제 → `reserved_quantities` 추가 순서. 확정은 둘 중 `reserved_quantities` 만 건드림 |
| 장바구니에 상품이 여럿이면 왕복이 늘어남 | `UNION ALL` 로 묶어 한 번에 |

## 5. 진짜 병목: 커넥션

![다른 코드가 커넥션을 오래 쥐면 빠른 예약도 줄을 선다](figures/inventory-reservation/figure-conn-light.png)

쿼리를 다듬었는데도 처리량이 목표보다 한참 아래에서 막혔습니다. 예약 지연은 괜찮았고 CPU 도 꽉 차지 않았습니다.

- **찾은 방법**: SQL 마다 `/* conn_tag:checkout_completion */` 같은 업무 이름표를 달고, ProxySQL(앱과 MySQL 사이의 프록시)에서 이름표별로 커넥션을 쥔 시간을 더했습니다.
- **원인**: 예약만의 문제가 아니었습니다. 결제 경로의 다른 코드도 커넥션을 필요 이상으로 오래 쥐어, 풀이 이미 바닥에 가까웠습니다.
- **조치**: 결제 경로를 정리해 주 DB 의 읽기 50%, 트랜잭션 33% 를 없앴습니다. 몇 년 전에 낮게 잡아 둔 InnoDB 스레드 동시성 설정도 올렸습니다.
- **결과**: 플래시 세일 때도 라이터(쓰기 DB) CPU 50% 아래, 리더(읽기 복제본) CPU 16% 아래였습니다.

## 6. 바꾸는 방법: 한 번에 켜지 않는다

1. **섀도 모드**: 모든 예약을 Redis 와 MySQL 에 같이 씁니다. 기준은 아직 Redis 입니다.
2. **비교**: 실제 트래픽에서 두 결과와 성능을 견줍니다.
3. **전환**: 트래픽이 적은 pod(상점들을 나눠 담은 독립 구역) 부터 기준을 MySQL 로 바꿉니다.
4. **되돌리기**: 두 곳에 계속 쓰고 있으니, 문제가 생기면 스위치로 Redis 로 돌아갑니다.

## 오해하지 않기

- **Redis 가 느려서 버린 것이 아닙니다.** 원장이 MySQL 에 있었기 때문에 예약도 그쪽으로 간 것입니다.
- **원문의 "분당 510만 달러"(2025 블랙프라이데이 최고치)는 플랫폼 전체 매출입니다.** 예약 처리량이 아닙니다. 초당 몇 건인지는 원문에 없습니다.
- **`SKIP LOCKED` 만 붙인다고 되지 않습니다.** 풀 상한, 기본키, 격리 수준, 잠금 순서, 커넥션까지 같이 손봤습니다.

## 가져갈 것

- 함께 바뀌어야 하는 두 값은 먼저 **같은 트랜잭션에 넣을 수 있는지** 봅니다. 저장소가 나뉠 수밖에 없다면 [Outbox](../spring/04-transactional-outbox.md) 같은 방법이 필요합니다.
- 한 행에 줄을 선다면 잠금을 빠르게 하기 전에 **행을 나눌 수 있는지** 봅니다.
- CPU 는 남는데 줄이 길면 **누가 커넥션을 오래 쥐는지** 봅니다. [커넥션 풀 고갈 실습](../spring/02-connection-pool.md)과 같은 문제입니다.
- 몇 년 전의 "안 된다"와 설정값은 다시 확인합니다. `SKIP LOCKED` 는 MySQL 8 에서 들어왔습니다.
