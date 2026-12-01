# 08. 실험 ⑥: Valkey 가 아플 때 (써킷브레이커, 벌크헤드, 로컬 캐시, 무효화 브로드캐스트)

장애 상황 훈련: 저녁 피크에 동네 피드 요청이 초당 2,000건 들어옵니다. 그때 Valkey 노드가 페일오버에 들어가 30초 동안 **죽지는 않고 응답만 멈춥니다**. [07](07-valkey-cache.md)의 코드(lab step06)는 Valkey 명령마다 200ms 를 기다렸다가 500 을 냅니다. 30초 동안 피드는 전부 오류입니다.

"Valkey 가 실패하면 DB 에서 읽자"는 한 줄로 끝나지 않습니다. 캐시가 막아 주던 읽기가 **한꺼번에** DB 로 가고, 같은 커넥션 풀을 쓰는 글 쓰기까지 멈춥니다. 코드는 [lab/step07-valkey-fallback](lab/step07-valkey-fallback), 실험은 `ValkeyFallbackExperimentTest` 입니다.

## 설계를 정한 순서

| 질문 | 결정 | 남은 빈틈 |
|---|---|---|
| 피크 전에 pod 를 늘리면? | 용량 계획으로는 맞다. 하지만 DB 는 하나라 커넥션이 늘수록 DB CPU · `max_connections` 가 한계가 되고, 캐시 장애는 예고 없이 온다(오토스케일은 몇 분, 장애는 30초) | 장애가 난 그 순간에는? |
| Valkey 가 계속 실패하면? | **써킷브레이커**를 연다. 열린 동안은 Valkey 를 부르지 않고(200ms 를 기다리지 않고) 바로 폴백한다 | 폴백이 모두 DB 로 가면? |
| DB 가 다 못 받으면? | 처음 생각은 **레이트 리밋**(초당 500건). 쿼리 20ms 면 500 × 0.02 = 동시 10개로 풀을 꼭 채운다(글 쓰기 몫은 없다) | DB 가 느려져 쿼리가 100ms 가 되면? |
| 쿼리가 100ms 가 되면? | 초당 500건 × 0.1초 = **동시 50개**가 필요한데 풀은 10개. 줄이 쌓이고 글 쓰기 · outbox 릴레이도 같은 줄에 선다. 레이트 리밋은 "초당 몇 명이 들어오나"를 세고, 풀이 버티는 건 "지금 몇 명이 앉아 있나"다 | 무엇을 세서 막나? |
| 무엇을 세나? | 동시에 쓰는 수. 피드 DB 폴백은 **동시 7개까지만**(벌크헤드). 풀 10개 중 3개는 늘 글 쓰기 몫. 히카리 풀 하나로는 이렇게 나눌 수 없어서, 풀은 그대로 두고 폴백 코드 앞에 세마포어 문을 둔다 | 문이 꽉 차면 얼마나 기다리나? |
| 얼마나 기다리나? | **0**. 7개 × 100ms 면 몇 ms 를 기다리든 초당 70건이 한계다. 기다리면 줄만 길어지고 스레드만 붙잡힌다(1초 대기 × 초당 1,900건 = 스레드 1,900개, 톰캣은 200개) | 가상 스레드를 켜면 기다려도 되지 않나? |
| 가상 스레드는? | 기다리는 비용은 싸지지만 **DB 커넥션은 늘지 않는다**. 톰캣 200개가 우연히 하던 상한이 사라져 줄이 끝없이 길어진다. JEP 444 도 "가상 스레드를 풀로 묶어 제한하지 말고 세마포어를 쓰라"고 한다. 벌크헤드와 함께 쓴다 | 문 앞에서 거절된 요청은? |
| 거절된 요청에는? | 500 대신 **덜 정확한 응답**. 각 pod 메모리(Caffeine)의 마지막 목록, 그것도 없으면 빈 목록 + "지금은 덜 정확함" 표시 | Caffeine 은 언제 채우나? |
| 언제 채우나? | 장애 중에는 Valkey 도 DB 문도 막혀 있으니 **정상일 때** 나가는 응답을 같이 넣어 둔다 | 블라인드된 글은? |
| 블라인드된 글은? | 이벤트를 공용 큐 하나로 받으면 **pod 하나만** 지운다. Caffeine 은 pod 힙마다 따로다. pod 마다 **자기 큐**를 만들어 같은 이벤트를 모두 받는다(브로드캐스트) | 그 알림은 Valkey 가 죽었을 때만 보내면 되나? |
| 언제 보내나? | **항상**. Caffeine 은 평소에 채워지므로, 평소에 가려진 글도 평소에 지워야 한다. 그렇지 않으면 장애가 나는 순간 5분 전에 가려진 글이 나온다 | 알림을 놓치면? |
| 놓치면? | pod 가 재시작하면 큐와 힙이 함께 비어 괜찮다. 살아 있는데 RabbitMQ 연결만 끊겼다 붙으면 그 사이 이벤트를 놓친다. **다시 연결되면 Caffeine 을 통째로 비우고**, TTL 을 안전망으로 둔다 | |

## 세 겹

```
피드 요청
 └ ① 써킷브레이커 "valkey"  ── 닫힘 ──▶ Valkey 에서 읽기 (노트 07 · lab step06 그대로) → 같은 응답을 Caffeine 에도 넣기
      │ 열림 또는 이번 호출 실패
      ▼
   ② 벌크헤드 "feedDb" (동시 7, 대기 0)  ── 자리 있음 ──▶ DB 에서 읽기
      │ 가득 참 또는 DB 도 실패
      ▼
   ③ Caffeine 의 마지막 목록 → 없으면 빈 목록
```

`fallback/ResilientFeed.kt` 가 이 순서를 코드로 씁니다. Resilience4j 의 어노테이션(`@CircuitBreaker(fallbackMethod=…)`) 대신 레지스트리에서 꺼내 직접 감쌌습니다. 폴백이 두 겹이라 흐름이 코드에 그대로 보이는 쪽을 골랐습니다. 설정은 `application.yaml` 의 `resilience4j.*` 에 있습니다.

| 설정 | 값 | 뜻 |
|---|---|---|
| `circuitbreaker.instances.valkey.sliding-window-size` · `minimum-number-of-calls` | 20 · 10 | 최근 20번을 보고 판단한다. 10번은 쌓여야 판단한다 |
| `failure-rate-threshold` | 50 | 그중 절반 이상 실패면 연다 |
| `wait-duration-in-open-state` · `permitted-number-of-calls-in-half-open-state` | 5s · 3 | 5초 뒤 3번만 Valkey 로 보내 보고(half-open) 성공하면 닫는다 |
| `bulkhead.instances.feedDb.max-concurrent-calls` | 7 | DB 폴백은 동시에 7개까지 |
| `bulkhead.instances.feedDb.max-wait-duration` | 0 | 자리가 없으면 기다리지 않는다 |

대기 0 이 아닌 값이 쓸모 있는 경우는 하나입니다. 한가할 때 순간적으로 몇 개가 몰리면, 몇 ms 뒤 자리가 날 요청까지 바로 거절됩니다. 5~10ms 정도는 이런 짧은 몰림을 흡수합니다. 쿼리 한 번보다 긴 값은 안 됩니다.

### 응답은 그대로, 헤더만 더함

`GET /regions/{id}/feed` 의 본문(글 요약 목록)은 07 과 같습니다. 앞 단계 클라이언트가 그대로 읽을 수 있게 헤더만 더했습니다.

```
X-Feed-Source:   valkey | db | local | empty
X-Feed-Degraded: true      ← local · empty. 앱은 "잠시 후 다시 불러와요"를 보여 줄 수 있다
```

## 힙은 pod 마다 따로

```
api pod ×4  (HTTP 피드 요청)       worker pod ×N  (RabbitMQ 소비)
 ┌─────────────┐                    ┌─────────────┐
 │ 힙: Caffeine │ ← 여기서 읽음      │ 힙: 따로      │ ← Valkey 캐시 리스너
 └─────────────┘                    └─────────────┘
        \                                /
         └────── Valkey (둘이 같이 봄) ──┘
```

힙은 JVM 프로세스 하나마다 있습니다. 한 프로세스 안의 스레드끼리만 같은 힙을 봅니다. Python 의 `gunicorn -w 4` 에서 모듈 전역 dict 나 `lru_cache` 가 워커마다 따로인 것과 같습니다.

| 캐시 | 사는 곳 | 지우는 리스너가 있을 곳 |
|---|---|---|
| Valkey | 밖에 있는 공용 저장소 | 아무 데나. 하나가 `DEL` 하면 모두에게 반영된다 |
| Caffeine | 각 api pod 의 힙 | **그 api pod 안**. worker 는 api 힙에 손댈 수 없다 |

실습 코드는 앱 하나라 HTTP · 리스너 · 릴레이가 한 프로세스에 있습니다. Spring Boot 앱은 오래 떠 있는 프로세스 하나에서 톰캣 스레드 · `@RabbitListener` 스레드 · `@Scheduled` 스레드가 같이 돕니다. FastAPI 에서도 lifespan 에서 `asyncio.create_task` 로 aio-pika 소비 루프를 띄우면 같지만, 보통은 Celery 같은 별도 worker 로 뺍니다.

## pod 마다 자기 큐 (무효화 브로드캐스트)

```
                                ┌─ spring.gen-…(pod A 전용) ─▶ pod A Caffeine 에서 동네 목록 지움
PostBlinded ─▶ community.events ┼─ spring.gen-…(pod B 전용) ─▶ pod B
   (outbox → 릴레이)    (topic)  │   …
                                └─ cache.post-events (공용 1개) ─▶ 리스너 하나가 Valkey ZREM · DEL (노트 07 그대로)
```

- 같은 큐를 여러 소비자가 읽으면 메시지 하나는 **한 명에게만** 갑니다(일감 나눠 받기). Kafka 의 같은 consumer group 에서도 메시지 하나는 group 안 한 명이 읽습니다(Kafka 는 파티션 단위로 나눠 맡는다는 점이 다릅니다).
- exchange 에 큐가 여러 개 묶여 있으면 메시지가 **큐마다 복사**됩니다. pod 마다 자기 큐를 묶으면 Kafka 에서 pod 마다 group 을 따로 준 것과 같습니다.
- `@Queue()` 처럼 이름을 비우면 Spring AMQP 가 임시 큐(이름 `spring.gen-…` 자동, `exclusive`, `auto-delete`, 비영속)를 만듭니다. 연결이 닫히면(pod 가 사라지면) 큐도 사라집니다. 이름은 앱이 한 번 정해 두어서, 다시 연결하면 **같은 이름으로 다시 선언**합니다.

```kotlin
@RabbitListener(bindings = [QueueBinding(
    value = Queue(),                                            // pod 전용 임시 큐
    exchange = Exchange(value = EVENTS_EXCHANGE, type = ExchangeTypes.TOPIC),
    key = [POST_UPDATED, POST_BLINDED],
)])
fun onMessage(message: Message) {
    local.invalidate(regionIdOf(message))                       // 이 pod 힙의 Caffeine 에서 지움
    scheduler.schedule({ local.invalidate(…) }, now + 1초)        // 1초 뒤 한 번 더 (아래 "순서 문제")
}
```

새 글(`PostCreated`)은 받지 않습니다. 폴백 목록에 새 글이 빠지는 건 괜찮지만, 가려진 글이 보이는 건 안 됩니다. Caffeine 도 Valkey 처럼 **고쳐 넣지 않고 지우기만** 합니다. 다음 읽기가 새로 채웁니다.

평소에는 읽을 때마다 Valkey 응답으로 Caffeine 을 덮어씁니다. 그래서 자주 읽히는 동네는 다음 읽기에서 금방 맞춰집니다. 브로드캐스트가 막는 건 **그 사이**입니다. 가려진 뒤 그 pod 에 다음 읽기가 오기 전에 장애가 나는 경우, 그리고 덜 읽히는 동네입니다.

순서 문제가 하나 남습니다. Caffeine 을 지우는 큐와 Valkey 를 고치는 큐(`cache.post-events`)는 서로 다른 큐라, 어느 쪽이 먼저 처리될지 정해져 있지 않습니다. pod 가 Caffeine 을 먼저 지우고 Valkey 의 `ZREM` 이 아직인 사이에 피드를 읽으면, 가려진 글이 든 Valkey 목록이 Caffeine 에 다시 들어갑니다. 07 의 "늦게 들어온 옛 값"과 같은 모양이라 같은 방법을 씁니다. **1초 뒤 한 번 더 지웁니다**(지연 이중 삭제). 이 두 번째 삭제는 실험으로 재현하지 않았습니다.

### 놓치는 순간

| 순간 | 무슨 일 | 처리 |
|---|---|---|
| pod 재시작 | 큐가 사라졌다 새로 생긴다. 그 사이 이벤트는 못 받는다 | 힙도 비어 있어 지울 게 없다 |
| pod 는 살아 있고 RabbitMQ 연결만 끊김 | `exclusive` 큐라 연결과 함께 지워지고, 다시 붙으면 같은 이름으로 빈 큐가 다시 선언된다. 그 사이 이벤트를 놓쳤는데 Caffeine 에는 옛 목록이 남는다 | **연결이 새로 만들어질 때 통째로 비운다**(`ConnectionListener.onCreate`). Redisson 로컬 캐시의 `ReconnectionStrategy.CLEAR` 와 같은 생각 |
| 그래도 남는 틈 | 비운 뒤 큐가 다시 묶이기 전에 온 이벤트 | `feed.local.ttl`(10분)이 상한 |

### 리소스

어림입니다. 글 수정 · 블라인드가 초당 50건이면 pod 4개 × 50 = 초당 200 메시지로, 피드 읽기 초당 2,000건보다 작습니다. 메시지 수는 이벤트 × pod 수라 pod 가 수십~수백 개면 큐에 쌓지 않는 pub/sub 쪽을 봅니다. Caffeine 은 동네 하나에 요약 20개 × 약 200바이트 = 4KB 라 1,000개 동네면 4MB, 자바 객체 오버헤드를 세 배로 잡아도 pod 당 십여 MB 입니다. 가장 큰 비용은 자원보다 **맞춰야 할 복사본이 하나 더 생기는 복잡도**입니다. "장애 30초 동안 빈 목록을 보여도 되는가"를 먼저 묻고, 된다면 Caffeine 없이 빈 목록으로 끝내는 팀도 많습니다.

## 실험 결과

Valkey 컨테이너를 `docker pause` 로 얼립니다(프로세스와 TCP 연결은 살아 있고 응답만 없음). Valkey 명령 타임아웃 200ms, 커넥션 풀 10개, DB 폴백 쿼리 100ms(`feed.fallback.db-delay`, 폴백이 몰려 느려진 DB), 커넥션 대기 최대 1초(실험값, 기본 30초). 3초 동안 피드 150명(요청 → 20ms 쉼 → 요청 …)과 글 쓰기 3명(요청 → 50ms 쉼 → …)을 함께 돌립니다. 여섯 번 돌린 범위입니다.

| 방법 | 피드 | 글 쓰기 |
|---|---|---|
| 가 폴백 없음 (노트 07 · lab step06 그대로) | 성공 **0**, 실패 1,973~2,009. 요청마다 약 200ms 기다리고 실패(가장 늦은 210~218ms) | 성공 148~155, 실패 0, 가장 늦은 6~24ms |
| 나 써킷브레이커 + DB 폴백 | DB 에서 350~361, 실패 146~154, 가장 늦은 1,267~1,298ms | 성공 **12~19**, 실패 **2~9**, 가장 늦은 1,010~1,015ms |
| 다 + 벌크헤드 7 + Caffeine | 성공 15,432~15,536 (DB 182~186 · Caffeine 15,250~15,350), 실패 **0**, 가장 늦은 311~345ms | 성공 149~154, 실패 **0**, 가장 늦은 5~25ms |

- **나** 는 피드를 살리려다 **글 쓰기를 죽였습니다.** 피드 150명이 커넥션 10개 앞에 줄을 서고, 글 쓰기도 그 줄 뒤에서 1초(대기 상한)를 채우고 실패합니다. 3초 동안 쓴 글이 150여 개에서 20개 아래로 줄었습니다. [02](02-connection-pool.md)의 풀 고갈이 이번에는 캐시 장애에서 시작된 것입니다.
- **다** 는 피드가 DB 커넥션을 7개 넘게 쥐지 못해서 글 쓰기가 평소처럼 돕니다. DB 로 간 피드는 7개 × (3초 / 0.1초) = 210 에 가깝고, 나머지는 Caffeine 이 받았습니다. 가장 늦은 피드 311~345ms 는 회로가 열리기 전 처음 몇 건입니다(Valkey 200ms 기다림 + DB 100ms).

pod 두 개(테스트 안에 Spring 앱을 하나 더 띄움, 같은 Postgres · RabbitMQ · Valkey):

| 장면 | 결과 |
|---|---|
| 라 평소에 블라인드 · 무효화를 **공용 큐 하나**로 | 이벤트를 받은 pod 1개, 가려진 글이 Caffeine 에 **남은 pod 1개** |
| 라 같은 상황 · **pod 전용 큐** | 이벤트를 받은 pod 2개, 남은 pod **0개** |
| 마 RabbitMQ 연결을 끊었다 다시 붙임 | Caffeine 을 통째로 비움. 같은 이름으로 다시 선언한 임시 큐로 다음 블라인드 이벤트도 받아 지움 |

```bash
./gradlew :step07-valkey-fallback:test --tests '*ValkeyFallback*' -i | grep 실험
```

[![Spring Fig 7 Valkey 가 아플 때](figures/step07-valkey-fallback/figure-light.png)](https://kbj804.github.io/java-in-practice/study/spring/figures/step07-valkey-fallback/index-light.html)

움직이는 버전: [라이트](https://kbj804.github.io/java-in-practice/study/spring/figures/step07-valkey-fallback/index-light.html) · [다크](https://kbj804.github.io/java-in-practice/study/spring/figures/step07-valkey-fallback/index.html). 왼쪽부터 이웃 앱 | api pod 두 개 | Valkey · PostgreSQL | RabbitMQ 로 영역을 나눴고, pod A 안에 피드가 지나는 ① → ② → ③ 이 위에서 아래로 있습니다. 아래는 그 단계에 오간 요청과 숫자, Valkey 가 멈춘 장면에는 3초 시간축이 있습니다. 위 버튼으로 장면을 바꿉니다([블라인드 · pod 두 개](figures/step07-valkey-fallback/figure-broadcast-light.png) · [RabbitMQ 재연결](figures/step07-valkey-fallback/figure-reconnect-light.png)).

## 헷갈리기 쉬운 것

- **써킷브레이커는 DB 를 지키지 않습니다.** Valkey 를 그만 부르게 해서 200ms 씩 붙잡히지 않게 할 뿐입니다. 열리는 순간 모든 요청이 DB 로 갑니다(실험 나). DB 를 지키는 건 벌크헤드입니다.
- **레이트 리밋과 벌크헤드는 세는 것이 다릅니다.** 초당 들어오는 수와 지금 동시에 쓰는 수입니다. 동시 수 = 초당 수 × 한 건 시간(리틀의 법칙)이라, 한 건 시간이 늘면 같은 초당 수도 풀을 넘깁니다.
- **기다리는 시간은 처리량을 늘리지 않습니다.** 처리량은 동시 수 ÷ 한 건 시간으로 정해집니다. 대기는 줄 길이와 응답 시간만 늘립니다.
- **히카리 `connection-timeout` 을 줄이면 글 쓰기도 같이 줄어듭니다.** 풀 전체 설정입니다. 피드만 빨리 포기하게 하려면 벌크헤드의 대기 시간으로 정합니다.
- **Caffeine 은 장애 때 채울 수 없습니다.** 평소에 채우고, 그래서 평소에 지웁니다.
- **브로커가 복사하는 곳은 exchange 입니다.** 리스너는 pod 안에 있고, 큐는 RabbitMQ 안에 있습니다.

## 남은 숙제

- **HTTP 층은 재지 않았습니다.** 실험은 서비스 메서드를 스레드 150개로 직접 불렀습니다. 톰캣 스레드(200개)가 차는 모습은 부하 도구(k6 등)로 따로 봐야 합니다.
- **회로가 다시 닫히는 모습.** 5초 뒤 half-open 에서 3번 시험하고 닫히는 과정은 실험에 넣지 않았습니다.
- **쓰기 쪽 캐시 리스너.** Valkey 가 멈추면 `PostCacheListener` 도 실패해 메시지를 큐로 되돌리고 바로 다시 받습니다(재시도 폭주). [06](06-retry-lease-fencing.md)의 재시도 설계(백오프 · 상한)를 다음 단계에서 붙입니다. → [09](09-valkey-listener-recovery.md)
- **pod 마다 다른 회로 상태.** 써킷브레이커는 pod 마다 따로 판단합니다. 회로 상태는 Micrometer 지표로 내보내 경보에 씁니다.
- **Caffeine 은 동네마다 마지막 응답 하나.** `limit` 이 다른 요청이 오면 마지막 것으로 바뀝니다.

## Python에서는?

- 써킷브레이커는 `pybreaker` · `aiobreaker`, 벌크헤드는 `asyncio.Semaphore` 를 `async with` 로 감싸고 `sem.locked()` 면 바로 폴백하는 것이 "대기 0"입니다.
- 로컬 캐시는 `cachetools.TTLCache(maxsize=…, ttl=…)`. 프로세스(워커)마다 따로라는 점이 Caffeine 과 같습니다.
- pod 전용 큐는 aio-pika 에서 `channel.declare_queue(exclusive=True)` 로 이름 없는 큐를 만들어 exchange 에 묶습니다. RabbitMQ 튜토리얼 3번(Publish/Subscribe)이 바로 이 모양입니다.

## 정리: 캐시가 아플 때 지킬 것

1. **기다리지 않게 한다.** 호출 타임아웃은 짧게, 계속 실패하면 회로를 열어 아예 부르지 않는다.
2. **폴백이 원본을 죽이지 않게 한다.** 폴백 앞에 동시 수 상한(벌크헤드)을 두고, 다른 기능 몫을 남긴다.
3. **넘친 요청은 바로 덜 정확한 응답으로.** 줄 세우지 않는다. 오래된 목록이나 빈 목록 + 표시.
4. **로컬 캐시는 평소에 채우고 평소에 지운다.** 지우는 이벤트는 pod 마다 받는다(브로드캐스트).
5. **놓쳤을 수 있으면 믿지 않는다.** 다시 연결되면 비우고, TTL 을 상한으로 둔다.

## 출처

- [Resilience4j 문서: CircuitBreaker](https://resilience4j.readme.io/docs/circuitbreaker) · [Bulkhead (maxWaitDuration 기본 0)](https://resilience4j.readme.io/docs/bulkhead)
- [JEP 444: Virtual Threads ("Do not pool virtual threads", 세마포어로 동시 수 제한)](https://openjdk.org/jeps/444)
- [Microsoft Azure 아키텍처 패턴: Circuit Breaker](https://learn.microsoft.com/en-us/azure/architecture/patterns/circuit-breaker) · [Bulkhead](https://learn.microsoft.com/en-us/azure/architecture/patterns/bulkhead)
- [Spring AMQP 문서: 브로커 설정 (AnonymousQueue: durable false, exclusive · autoDelete true)](https://docs.spring.io/spring-amqp/reference/amqp/broker-configuration.html)
- [RabbitMQ 튜토리얼 3: Publish/Subscribe (임시 큐 + exchange 로 모두에게)](https://www.rabbitmq.com/tutorials/tutorial-three-java)
- [Redisson 문서: 로컬 캐시 (syncStrategy INVALIDATE, reconnectionStrategy CLEAR)](https://redisson.org/docs/data-and-services/collections/)
- [Caffeine 위키: Efficiency (W-TinyLFU)](https://github.com/ben-manes/caffeine/wiki/Efficiency)
