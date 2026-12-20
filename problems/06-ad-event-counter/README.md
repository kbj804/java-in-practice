# 06. 광고 이벤트 집계: 중복 확인, 집계, outbox 기록을 Lua 하나로 묶기

## 상황

광고 노출과 클릭을 HTTP로 받아 시간별로 집계하고, 같은 이벤트를 외부 측정 서비스로도 보내는 서버를 가정합니다.
캠페인별, 앱별 시간 합계를 조회할 수 있어야 하고, 서버는 여러 대입니다.

단순하게 만들면 세 군데서 숫자가 틀어집니다.

| 단순한 방법 | 생기는 문제 |
|---|---|
| 요청마다 `INCR` | 클라이언트가 재시도하면 같은 이벤트를 두 번 센다 |
| `SET NX`로 중복을 거른 뒤 따로 `INCR` | 두 명령 사이에 서버가 죽으면, 재시도도 중복으로 걸러져 이벤트가 사라진다 |
| 요청 안에서 외부 서비스를 바로 호출 | 외부가 느려지면 수집도 같이 느려진다 |

## 설계

중복 확인, 집계, outbox 기록을 [Lua 스크립트 하나](src/main/resources/lua/record_event.lua)로 묶습니다. Redis는 스크립트를 실행하는 동안 다른 명령을 끼워 넣지 않습니다.

| 키 | 종류 | 필드 또는 값 |
|---|---|---|
| `stats:campaign:{campaign_id}:date:{date}` | Hash | `{app_id}:{event_type}:{hour}` |
| `stats:app:{app_id}:date:{date}` | Hash | `{event_type}:{hour}` |
| `stats:campaigns:date:{date}` | Set | `{campaign_id}` |
| `dedup:{event_type}:{event_id}` | String | 중복 확인용 |
| `outbox:events` | Stream | 외부로 보낼 이벤트 |
| `outbox:dropped` | String | 상한을 넘어 전송을 포기한 건수 |

- 리포트는 `KEYS` 검색 없이 날짜별 Hash만 읽습니다.
- outbox에는 상한을 둡니다. 전송이 오래 막혀도 Redis 메모리가 차서 집계까지 멈추지 않게 하고, 포기한 건수는 따로 셉니다.
