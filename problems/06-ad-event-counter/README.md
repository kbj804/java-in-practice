# 06. 광고 이벤트 집계: 중복 확인, 집계, outbox 기록을 Lua 하나로 묶기

## 상황

광고 노출과 클릭을 HTTP로 받아 시간별로 집계하고, 같은 이벤트를 외부 파트너로도 보내는 서버를 가정합니다.
광고별, 지면별 시간 합계를 조회할 수 있어야 하고, 서버는 여러 대입니다.

여기서 파트너는 이 서버가 받은 이벤트를 넘겨받아 쓰는 다른 시스템입니다.
예를 들어 같은 회사의 광고 어드민 페이지가 노출·클릭을 바로 보여 주려고 이벤트를 받아 갈 수 있습니다.
파트너마다 받을 URL과 받을 이벤트 종류(노출, 클릭)를 설정에 적어 두고, 요청에 `partner`가 붙어 오면 그 파트너에게 보냅니다.

단순하게 만들면 세 군데서 숫자가 틀어집니다.

| 단순한 방법 | 생기는 문제 |
|---|---|
| 요청마다 `INCR` | 클라이언트가 재시도하면 같은 이벤트를 두 번 센다 |
| `SET NX`로 중복을 거른 뒤 따로 `INCR` | 두 명령 사이에 서버가 죽으면, 재시도도 중복으로 걸러져 이벤트가 사라진다 |
| 요청 안에서 외부 서비스를 바로 호출 | 외부가 느려지면 수집도 같이 느려진다 |

![명령을 따로 보낼 때와 Lua 하나로 묶을 때, 서버가 중간에 죽으면](figure/2-why-lua.svg)

## 설계

![전체 흐름: 수집은 Lua 한 번, 전송과 배치는 요청 밖에서](figure/1-flow.svg)

중복 확인, 집계, outbox 기록을 [Lua 스크립트 하나](src/main/resources/lua/record_event.lua)로 묶습니다. Redis는 스크립트를 실행하는 동안 다른 명령을 끼워 넣지 않습니다.

| 키 | 종류 | 필드 또는 값 |
|---|---|---|
| `hourly:ad:{ad_id}:{date}` | Hash | `{placement_id}:{event_type}:{hour}` |
| `hourly:placement:{placement_id}:{date}` | Hash | `{event_type}:{hour}` |
| `hourly:ads:{date}` | Set | `{ad_id}` |
| `dedup:{event_type}:{event_id}` | String | 중복 확인용 |
| `outbox:events` | Stream | 외부로 보낼 이벤트 |
| `outbox:dropped` | String | 상한을 넘어 전송을 포기한 건수 |

- 리포트는 `KEYS` 검색 없이 날짜별 Hash만 읽습니다.
- outbox에는 상한을 둡니다. 전송이 오래 막혀도 Redis 메모리가 차서 집계까지 멈추지 않게 하고, 포기한 건수는 따로 셉니다.

![outbox 상한: 테스트에서 상한 5건에 이벤트 8건을 넣었을 때](figure/3-outbox-limit.svg)
- `event_id`는 클라이언트가 이벤트마다 만들고, 재시도할 때도 같은 값을 보냅니다. 없으면 중복을 거를 수 없어 그대로 셉니다.

## Python에서는

FastAPI로 만들 때 흔히 나오는 첫 버전은 이렇습니다. 동기 핸들러가 `redis-py`로 `INCR`과 `EXPIRE`를 따로 보내고, 이어서 `requests`로 외부 서비스를 호출한 뒤 응답합니다.
외부 호출이 느려지면 스레드 풀이 차고, 외부 전송이 실패해 500을 돌려주면 클라이언트가 재시도해서 이미 센 이벤트를 또 셉니다.

## Java에서는

Java 21, Spring Boot 4.2, Redis, MySQL을 씁니다. Lua 스크립트는 언어와 관계없이 그대로 쓸 수 있고, 달라지는 것은 그 주변입니다.

| 할 일 | 구현 |
|---|---|
| 수집 | [`EventController`](src/main/java/kr/aloui/adevents/event/EventController.java) → [`EventCounter`](src/main/java/kr/aloui/adevents/event/EventCounter.java)가 Lua를 한 번 실행하고 바로 응답한다 |
| 외부 전송 | [`OutboxRelay`](src/main/java/kr/aloui/adevents/outbox/OutboxRelay.java)가 Stream에서 꺼내 가상 스레드로 동시에 보낸다 |
| 전송 실패 | 지우지 않고 남겨 30초 뒤 다시 보낸다. 10번 실패하면 `outbox:dead`로 옮긴다 |
| 일 배치 | [`DailyStatisticsJob`](src/main/java/kr/aloui/adevents/report/DailyStatisticsJob.java)이 매일 00:10에 최근 3일을 MySQL로 옮긴다. 더하지 않고 덮어써서 여러 번 돌려도 같다 |
| 리포트 | 그제까지는 MySQL, 어제와 오늘은 Redis에서 읽는다. 어제 00시를 경계로 나눠 겹치는 시간이 없다 |

- **가상 스레드**: `async`/`await` 없이 동기 코드로 쓰면서도, 외부 호출을 기다리는 동안 플랫폼 스레드를 붙잡지 않습니다.
- **요청 검증**: `int`, `UUID` 타입과 `@Positive`만으로 잘못된 값은 400이 됩니다.
- **시각**: `Clock`을 주입받아, 자정 경계를 테스트에서 시각을 옮겨 가며 확인합니다.

## 확인

`./gradlew test` (Docker 필요, 실제 Redis와 MySQL을 띄웁니다)

| 확인한 것 | 결과 |
|---|---|
| 같은 `event_id`를 동시에 200번 | 1건만 집계 |
| 서로 다른 이벤트 1,000건을 동시에 | 광고 합계 1,000, 지면 합계 500 |
| outbox 상한 5건에 8건 | 5건 저장, 3건은 포기로 기록, 집계는 8건 |
| 전송 실패 뒤 복구 | 남아 있다가 전송되고 outbox에서 지워진다 |
| 계속 실패하는 이벤트 | `outbox:dead`로 옮기고 재시도를 멈춘다 |
| 일 배치를 두 번 | 값이 그대로고, 리포트에 겹치거나 빠진 시간이 없다 |

중복 확인, outbox 상한, 배치의 덮어쓰기, 조회 경계를 하나씩 일부러 망가뜨리면 해당 테스트가 실패하는 것도 확인했습니다.

그림은 `figure/build.mjs`로 만듭니다(`node build.mjs`).

## 실행

```bash
docker compose up -d
./gradlew bootRun
curl "localhost:8080/events/click?placement_id=1&ad_id=10&device_id=$(uuidgen)&event_id=$(uuidgen)"
curl localhost:8080/reports/ads/10
```

## 남은 한계

- 외부 전송은 최소 한 번이라 같은 이벤트가 두 번 나갈 수 있습니다. 받는 쪽이 `eventId`로 걸러야 합니다.
- `event_id`가 없는 이벤트는 클라이언트 재시도뿐 아니라, 연결이 끊겼을 때 Lettuce가 명령을 다시 보내는 경우에도 두 번 셀 수 있습니다.
- Redis가 데이터를 잃으면 아직 MySQL로 옮기지 않은 집계와 outbox도 함께 사라집니다.
- Redis Cluster에서는 키마다 슬롯이 달라 이 스크립트를 그대로 쓸 수 없습니다.
- 처리량은 재지 않았습니다.
