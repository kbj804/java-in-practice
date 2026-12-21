# java-in-practice

Python(FastAPI)으로 백엔드를 해 온 개발자가 Java를 공부하면서 남기는 기록입니다.

- **problems/**: 현업에서 실제로 부딪힌 문제를 Java로 다시 풀어 봅니다. Python에서는 어떻게 풀었는지, Java에서는 무엇이 달라지는지를 함께 적습니다.
- **study/**: JVM, Spring 같은 기본기를 공부하며 정리한 노트입니다. 다른 회사의 설계 사례처럼 주제가 다른 공부는 `study/etc/`(기타)에 둡니다.

## 목차

### study

| 주제 | 노트 |
|---|---|
| JVM | [01. JVM은 어떻게 동작하나 (식당 주방 비유)](study/jvm/01-how-jvm-works.md) |
| JVM | [02. Heap을 세대로 나누는 이유와 Minor GC·Full GC](study/jvm/02-generational-gc.md) |
| JVM | [03. G1 vs ZGC: 왜 GC가 두 개고, 각각 어떻게 동작하나](study/jvm/03-g1-vs-zgc.md) |
| JVM | [04. 가상 스레드 vs 플랫폼 스레드 (JDK 21)](study/jvm/04-virtual-threads.md) |
| JVM | [05. JVM 메이저 버전을 올린 직후 서버가 몇 시간마다 죽는다면](study/jvm/05-jvm-upgrade-periodic-crash.md) |
| JVM | [06. Kotlin 코루틴 vs 가상 스레드](study/jvm/06-kotlin-coroutines-vs-virtual-threads.md) |
| Spring | [01. 게시글 API로 본 Spring Boot 기본기 (FastAPI와 비교)](study/spring/01-spring-basics.md) |
| Spring | [02. 트랜잭션 안의 외부 호출과 커넥션 풀 고갈](study/spring/02-connection-pool.md) |
| Spring | [03. 동시 처리 상한이 없을 때: 타임아웃, 벌크헤드, 서킷 브레이커](study/spring/03-concurrency-limits.md) |
| Spring | [04. 커밋 후 이벤트 유실과 Transactional Outbox](study/spring/04-transactional-outbox.md) |
| Spring | [05. RabbitMQ 로 받은 이벤트를 두 번 처리하지 않기: inbox 와 리스](study/spring/05-rabbitmq-inbox.md) |
| Spring | [06. 재시도와 리스: 느린 외부 API, 장애, 늦게 돌아온 워커, 너무 늦은 알림](study/spring/06-retry-lease-fencing.md) |
| Spring | [07. Valkey 캐시로 동네 목록 읽기: 몰린 요청, 이벤트로 고치기, 늦게 들어온 옛 값, 동시 만료](study/spring/07-valkey-cache.md) |
| Spring | [08. Valkey 가 아플 때: 써킷브레이커, 벌크헤드, 로컬 캐시, 무효화 브로드캐스트](study/spring/08-valkey-fallback.md) |
| Spring | [09. 설계: Valkey 가 멈춘 동안 캐시 리스너 — 리스너 멈춤, 써킷브레이커로 다시 켜기, DLQ](study/spring/09-valkey-listener-recovery.md) |
| Spring 실습 | [단계별 Kotlin + Spring Boot 코드와 그림](study/spring/lab/README.md) |
| AI 에이전트 | [01. LLM 에이전트는 어떻게 도나: 실행 루프, 도구, 대화 기억, 멈춤](study/ai-agent/01-llm-agent-loop.md) |
| 기타 | [01. 재고 예약을 Redis 에서 MySQL 로: 행을 나눠 경합 줄이기 (Shopify 사례)](study/etc/01-inventory-reservation-mysql.md) |

### problems

작성 방식은 [problems/README.md](problems/README.md)에 있습니다.

| 문제 | 노트 |
|---|---|
| 동시성 | [01. 결제 승인을 두 곳이 동시에 돌릴 때: 조건부 UPDATE 대신 "시간으로 비켜 가기"](problems/01-approval-race-without-lock/README.md) |
| 배치·대사 | [02. 거래대사가 가끔 "1건 더 많다"고 울리고 다음 실행에선 맞는 이유: 두 쪽이 다른 시점을 읽었다](problems/02-recon-cancel-after-window/README.md) |
| 결제·정합성 | [03. 포인트가 빠졌는데 주문은 실패: 결과를 모르는 호출을 "불명" 상태로 남기고 나중에 확정하기](problems/03-point-loss-indeterminate/README.md) |
| 인증·보안 | [04. JWT 서명 키를 로그아웃 없이 바꾸기: `kid` 로 두 키를 함께 받고, 받아 주는 기간은 서버 쪽 상태로 정한다](problems/04-jwt-key-rotation-without-logout/README.md) |
| 인증·보안 | [05. 서명 키 사본을 없애고, 키 교체를 혼자 끝내기: 발급 API 와 JWKS 기준 검증](problems/05-token-issuer-and-jwks-verifier/README.md) |
| 집계·멱등성 | [06. 광고 이벤트 집계: 중복 확인, 집계, outbox 기록을 Lua 하나로 묶기](problems/06-ad-event-counter/README.md) |
