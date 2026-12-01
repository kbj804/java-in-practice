# 09. 설계: Valkey 가 멈춘 동안 캐시 리스너 — 리스너 멈춤, 써킷브레이커로 다시 켜기, DLQ

장애 상황 훈련: [08](08-valkey-fallback.md)에서 Valkey 가 30초 동안 응답을 멈춰도 **피드 읽기**는 버티게 했습니다. 그런데 같은 30초 동안 **쓰기 쪽**, 곧 outbox 이벤트를 받아 Valkey 목록을 고치는 캐시 리스너(`PostCacheListener`)는 그대로입니다. 08 의 남은 숙제였던 "캐시 리스너 재시도 폭주"를 따라가고, 실패를 어떻게 나누고 누가 리스너를 다시 켤지 정합니다.

이 단계는 **실험 코드 없이 설계만** 정리합니다. 구현은 다음 실습 단계에서 이 노트를 기준으로 합니다. 그림의 시각표는 아래 규칙으로 손으로 따라간 계산이고, 처리 속도는 추정입니다.

운영에서는 api pod(HTTP: 피드 읽기 · 글 쓰기)와 worker pod(RabbitMQ 소비)가 따로 뜹니다. 실습 코드는 둘을 한 JVM 에서 돌립니다([08 의 "힙은 pod 마다 따로"](08-valkey-fallback.md#힙은-pod-마다-따로)). 아래에서 "api", "worker" 는 역할을 뜻합니다.

## 문제: 지금 코드는 같은 메시지를 쉬지 않고 다시 받는다

lab step07 의 리스너는 기본 ackMode(AUTO)입니다. 정상으로 끝나면 ack, 예외면 메시지를 큐로 되돌리고(requeue) 다시 받습니다. 되돌린 메시지는 **원래 자리, 곧 큐 맨 앞**으로 돌아가서 바로 다시 배달됩니다. Valkey 가 멈추면 이렇게 됩니다.

- 리스너가 `ZREM` 을 보내고 200ms(명령 타임아웃)를 기다린 뒤 실패 → requeue → 같은 메시지를 바로 다시 받음. 30초 동안 **150번**. Valkey 가 연결을 바로 거부하는 장애였다면 ms 마다 돕니다. RabbitMQ 문서도 이것을 "requeue/redelivery loop"라 부르고 네트워크와 CPU 를 쓴다고 적습니다.
- 그 메시지 뒤의 1,499개는 줄을 섭니다(prefetch 1, 컨슈머 하나).

"간격 없이 2번 더 시도하고 그래도 실패면 DLQ" 도 답이 아닙니다. 메시지마다 0.6초(200ms × 3)를 쓰고 DLQ 로 보내니, 30초 동안 **50개**가 DLQ 로 갑니다. 연결 거부처럼 바로 실패하는 장애였다면 1,500개 모두입니다. 맨 처음 메시지가 "글 7012 블라인드"였다면 Valkey 가 돌아온 뒤에도 7012 는 목록에 남습니다. api 회로가 닫혀 다시 Valkey 에서 읽는 순간부터 가려진 글이 보이고, 목록 `region:42:latest` 와 요약 `post:7012` 중 먼저 끝나는 TTL(10분 + 지터, 최대 12분)까지 이어집니다. 요약이 먼저 끝나면 DB 에서 다시 읽으며 가려진 글을 거르고, 목록이 먼저 끝나면 다시 만드는 쿼리가 가려진 글을 뺍니다. **장애가 끝난 뒤에 더 나빠지는** 셈입니다.

## 설계를 정한 순서

| 질문 | 결정 | 남은 빈틈 |
|---|---|---|
| 실패한 메시지를 다시 받으면 되나? | 실패를 둘로 나눈다. **메시지가 나쁜가, 기대는 곳이 나쁜가.** 결제 PG 의 400(요청이 틀림)과 500(상대가 아픔)을 나누는 것과 같다 | 기대는 곳이 아프면 어디서 기다리나? |
| 어디서 기다리나? | 메시지를 붙잡고 기다리지 않고 **리스너를 멈춘다**. 메시지는 durable 큐에 Ready 로 남는다 | 누가 다시 켜나? |
| 누가 다시 켜나? | 리스너 **전용 써킷브레이커** `cacheListener`. 열리면 `stop()`, half-open 이면 `start()` | 멈춘 리스너는 호출이 없는데 half-open 이 오나? |
| half-open 은 언제? | 기본은 "열림 시간이 지난 뒤 **다음 호출** 때"라 멈춘 리스너는 영원히 멈춘다. `automatic-transition-from-open-to-half-open-enabled: true` | 시험 호출은 무엇으로? |
| 시험은? | 회로는 Valkey 를 따로 찔러 보지 않는다. **큐 맨 앞의 밀린 메시지**가 시험이다. 성공하면 닫히고 이어서 비운다, 실패하면 다시 열리고 메시지는 큐로 돌아간다 | 피드 회로 `valkey` 를 같이 쓰면? |
| 회로를 나누나? | 나눈다. 같은 JVM 인 실습에서 같이 쓰면 피드 읽기 실패가 리스너를 멈춘다. 회로 상태는 Caffeine 처럼 **JVM 마다 따로**라 운영에서도 worker 와 api pod 는 각자 판단한다 | 메시지가 나쁜 경우는? |
| 나쁜 메시지는? | `AmqpRejectAndDontRequeueException` → reject(requeue=false) → **DLX → DLQ**. 사람이 보고 고친 뒤 되돌린다 | Valkey 가 돌아온 직후, 리스너가 다시 켜지기 전에는? |
| 회복 직후는? | **막지 않고 받아들인다.** 가려진 글이 잠깐 보이는 창 = 다시 켜기 대기 + 앞에 밀린 메시지 처리. 최악 약 10초(추정). 열림 시간을 줄여 짧게 하고, TTL 이 마지막 상한 | 빨리 비우려고 컨슈머를 늘리면? |
| 컨슈머를 늘리나? | 늘리지 않는다. 같은 글의 "새 글"과 "가림"이 순서가 뒤집혀 목록에 가려진 ID 가 남는다. **컨슈머 하나, 들어온 순서대로** | |

## 실패를 둘로 나눈다

| 실패 | 예 | 다시 받으면? | 처리 |
|---|---|---|---|
| 기대는 곳이 아픔 (일시) | Valkey 타임아웃 · 연결 실패(`DataAccessException`), 회로가 열려 거절(`CallNotPermittedException`) | 기다리면 성공 | 큐에 둔다(requeue). 회로가 리스너를 멈춘다 |
| 메시지가 나쁨 (독) | JSON 이 깨짐, 필드가 빠짐, 모르는 이벤트 종류, 처리 코드 버그 | 몇 번을 받아도 같다 | DLQ 로. 다시 받지 않는다 |

**리스너가 JSON 을 직접 읽어서 생기는 함정이 있습니다.** Spring AMQP 의 기본 오류 처리기 `ConditionalRejectingErrorHandler` 는 몇 가지 예외만 "고칠 수 없음"으로 보고 requeue 하지 않습니다. `MessageConversionException`(두 종류), `MethodArgumentNotValidException`, `MethodArgumentTypeMismatchException`, `NoSuchMethodException`, `ClassCastException` 입니다. 문서도 "이 예외들은 보통 리스너가 불리기 **전에** 난다"고 적습니다. lab 의 리스너는 `Message` 를 그대로 받아 `jsonMapper.readValue` 를 직접 부르므로, 파싱 실패는 리스너 **안에서** 나는 Jackson 예외입니다. 기본 규칙에 없어서 일시 실패처럼 requeue 되고, 그림의 "독이 든 메시지" 장면처럼 영원히 맨 앞에서 돌고, 돌 때마다 스택 트레이스가 든 WARN 로그를 남깁니다. 그래서 리스너가 직접 나눕니다.

```kotlin
@RabbitListener(id = "postCache", queues = [CACHE_QUEUE])     // id 로 컨테이너를 찾는다
fun onMessage(message: AmqpMessage) {
    val event = try {
        jsonMapper.readValue(message.body, PostEventPayload::class.java)
    } catch (e: JacksonException) {
        throw AmqpRejectAndDontRequeueException("읽을 수 없는 메시지", e)   // 독: DLQ 로
    }
    val type = message.messageProperties.type
    if (type == null || type !in KNOWN_TYPES) throw AmqpRejectAndDontRequeueException("모르는 종류 $type")
    try {
        circuitBreaker.executeRunnable { apply(type, event) }           // Valkey 를 고치는 부분만 회로 안에서
    } catch (e: Exception) {
        when (e) {
            is QueryTimeoutException, is RedisConnectionFailureException,
            is CallNotPermittedException -> throw e                         // 일시: 큐로 되돌리고 기다린다
            else -> throw AmqpRejectAndDontRequeueException("처리 실패", e)   // 그 밖은 독으로 본다
        }
    }
}
```

일시 실패를 **이름으로 고르고** 나머지는 DLQ 로 보냅니다. 모르는 예외를 일시 실패로 두면 독이 든 메시지가 다시 맨 앞에서 돌기 때문입니다. `DataAccessException` 전체를 고르지 않은 것도 같은 이유입니다. Spring Data Redis 는 타임아웃을 `QueryTimeoutException`, 연결 실패를 `RedisConnectionFailureException` 으로 바꾸는데, 키 종류가 틀린 명령(`WRONGTYPE`) 같은 오류도 `RedisSystemException`(역시 `DataAccessException`)으로 오므로 이것까지 기다리면 끝나지 않습니다. 같은 이유로 회로도 Valkey 실패만 세게 합니다(`record-exceptions`). 파싱은 회로 밖이라, 깨진 메시지 하나가 회로를 열어 리스너를 멈추지 않습니다. 오류 처리기의 `DefaultExceptionStrategy.isUserCauseFatal` 을 고쳐 Jackson 예외를 "고칠 수 없음"에 더하는 방법도 문서에 있습니다.

## 붙잡고 기다리기 대신 멈추기

일시 실패 동안 메시지를 어디에 둘지 두 가지를 비교했습니다.

| | 붙잡고 기다림 (ack 안 하고 sleep · 재시도) | 리스너를 멈춤 (`container.stop()`) |
|---|---|---|
| 메시지 | worker 메모리에 Unacked 로 (prefetch 만큼) | durable 큐에 Ready 로 |
| 리스너 스레드 | 재시도하거나 자며 붙잡힘 | 놀고 있음 |
| 시간 제한 | RabbitMQ `consumer_timeout`(기본 30분)을 넘기면 컨슈머를 취소하거나 채널을 닫고 메시지를 큐로 돌린다 | 없음 |
| 같은 worker 의 다른 리스너 | 스레드는 컨테이너마다 따로라 막히지 않는다. 다만 재시도를 컨테이너 팩토리에 걸면 같은 팩토리로 만든 리스너 모두에 걸린다 | 이 리스너 컨테이너만 멈춤. 알림 워커 등은 계속 돈다 |

`consumer_timeout` 은 RabbitMQ 4.3 부터 쿼럼 큐에만 걸립니다. lab 은 RabbitMQ 4.1 의 classic 큐라 걸립니다.

멈추고 켜는 방법은 `@RabbitListener(id = "postCache")` 로 이름을 붙이고 `RabbitListenerEndpointRegistry.getListenerContainer("postCache")` 의 `stop()` · `start()` 를 부르는 것입니다. 어노테이션으로 만든 컨테이너는 빈으로 등록되지 않아 레지스트리로 찾습니다. 멈추면 컨슈머를 취소하고, 이미 받은 메시지(prefetch 1 이라 손에 든 하나)는 처리한 뒤 멈춥니다. Kafka 의 `@KafkaListener` 에서는 같은 자리에 `pause()` · `resume()` 이 있습니다. 멈춘 동안에도 poll 은 계속해 consumer group 에서 빠지지 않고(리밸런스 없음) 레코드만 받지 않습니다.

## 누가 다시 켜나: 리스너 전용 회로

```yaml
resilience4j:
  circuitbreaker:
    instances:
      cacheListener:                 # 피드의 valkey 와 따로. worker 의 캐시 리스너 전용
        sliding-window-type: COUNT_BASED
        sliding-window-size: 10
        minimum-number-of-calls: 5   # 5번은 쌓여야 판단한다. 처음부터 실패면 5번(200ms × 5 = 1초)째에 연다
        failure-rate-threshold: 50
        wait-duration-in-open-state: 5s                            # 1s 로 줄이면 다시 켜기 대기도 0~1초
        permitted-number-of-calls-in-half-open-state: 3
        automatic-transition-from-open-to-half-open-enabled: true  # 멈춘 리스너는 호출이 없어서 꼭 필요
        record-exceptions:
          - org.springframework.dao.QueryTimeoutException                          # Valkey 타임아웃과
          - org.springframework.data.redis.RedisConnectionFailureException         # 연결 실패만 센다
```

```kotlin
@Component
class CacheListenerSwitch(registry: RabbitListenerEndpointRegistry, circuitBreakers: CircuitBreakerRegistry) {
    private val worker = Executors.newSingleThreadExecutor()   // 리스너 스레드가 아닌 곳에서, 순서대로

    init {
        circuitBreakers.circuitBreaker("cacheListener").eventPublisher.onStateTransition { e ->
            val container = registry.getListenerContainer("postCache") ?: return@onStateTransition
            when (e.stateTransition.toState) {
                CircuitBreaker.State.OPEN -> worker.execute { container.stop() }
                CircuitBreaker.State.HALF_OPEN -> worker.execute { container.start() }
                else -> Unit
            }
        }
    }

    @PreDestroy
    fun close() = worker.shutdown()
}
```

- **OPEN 이벤트는 실패한 호출을 한 스레드, 곧 리스너 스레드에서 옵니다.** Spring AMQP 문서는 리스너를 부르는 스레드에서 `container.stop()` 을 부르지 말라고 합니다. 늘 지연과 불필요한 로그가 생긴다고 적고, 다른 스레드에 넘기라고 합니다(`stop()` 은 처리 중인 메시지가 끝나기를 `shutdownTimeout`, 기본 5초까지 기다리는데 그 메시지를 처리하는 게 자기 자신입니다). 스레드 하나짜리 실행기에 넘기면 `stop()` 과 `start()` 의 순서도 지켜집니다.
- **half-open 시험은 큐 맨 앞의 밀린 메시지입니다.** 3번이 끝나면 실패율을 보고, 50% 이상이면 다시 OPEN(메시지는 requeue, 잃는 것 없음), 아니면 CLOSED 로 닫히고 이어서 밀린 메시지를 비웁니다.
- `stop()` 이 끝나기 전 잠깐 사이에 메시지가 한두 번 더 오면, 회로가 열려 있어 `CallNotPermittedException` 으로 바로 거절되고 큐로 돌아갑니다. Valkey 를 부르지 않으니 몇 ms 입니다.

## DLQ 는 서비스가 아니라 큐의 속성

DLQ 를 위한 별도 장치는 없습니다. 원래 큐에 "죽은 메시지는 이 exchange 로" 라는 인수를 달아 두면, 아래 경우에 **브로커가 직접** 그 exchange 로 다시 보냅니다.

- 컨슈머가 `basic.reject` · `basic.nack` 을 `requeue=false` 로 보냄 (`AmqpRejectAndDontRequeueException` 이 이것)
- 메시지 TTL 이 지남
- 큐 길이 상한을 넘어 밀려남
- 쿼럼 큐에서 다시 배달한 횟수가 `delivery-limit` 을 넘음

```kotlin
@Bean fun cacheDlx() = DirectExchange("cache.dlx")                         // 평범한 exchange
@Bean fun cacheDlq() = QueueBuilder.durable("cache.post-events.dlq").build() // 평범한 큐
@Bean fun cacheDlqBinding(cacheDlq: Queue, cacheDlx: DirectExchange) =
    BindingBuilder.bind(cacheDlq).to(cacheDlx).with("cache.post-events.dlq")
@Bean fun cacheQueue(): Queue = QueueBuilder.durable(CACHE_QUEUE)
    .deadLetterExchange("cache.dlx")                    // x-dead-letter-exchange
    .deadLetterRoutingKey("cache.post-events.dlq")      // x-dead-letter-routing-key (없으면 원래 라우팅 키)
    .build()
```

- 이미 만들어진 큐에 인수를 더해 다시 선언하면 브로커가 `406 PRECONDITION_FAILED` 로 거절합니다. RabbitMQ 문서도 `x-` 인수를 코드에 박기보다 **정책(policy)** 으로 걸기를 권합니다. 정책은 앱을 다시 배포하지 않고 바꿀 수 있습니다. 위 코드는 무엇이 붙는지 보이려고 쓴 것이고, lab 의 `cache.post-events` 는 이미 인수 없이 있으므로 구현 단계에서는 정책으로 걸거나, 새 단계의 스키마처럼 큐를 새로 만들어 시작합니다.
- DLQ 로 간 메시지에는 `x-death` 헤더가 붙습니다. 원래 큐(`queue`), 이유(`reason`: `rejected` · `expired` · `maxlen` · `delivery_limit`), 횟수(`count`), 시각(`time`) 등이 들어 있습니다.
- **DLQ 에 자동으로 재시도하는 컨슈머를 붙이지 않습니다.** 독이 든 메시지는 다시 넣어도 다시 DLQ 로 옵니다. DLQ 깊이 > 0 을 경보로 걸고, 사람이 `x-death` 와 본문을 보고, 코드를 고쳐 배포한 뒤 되돌립니다. 되돌릴 때는 동적 shovel 을 `src-delete-after: queue-length` 로 만들면 지금 쌓인 수만큼만 원래 큐로 옮기고 스스로 지워집니다.

## 회복 직후의 창 (막지 않고 받아들인 것)

리스너가 멈춘 사이 Valkey 가 돌아오면, api 회로가 먼저 닫혀 Valkey 에서 읽기 시작합니다. 그때 worker 는 아직 7012 를 지우지 못했습니다. 이 사이에는 가려진 글이 보입니다.

- **api 는 worker 가 밀려 있는지 모릅니다.** api 는 outbox 행만 쓰고 릴레이가 보내므로, 밀린 메시지 수와 컨슈머 수를 아는 곳은 브로커뿐입니다. 경보도 브로커에서 겁니다(`cache.post-events` 의 Ready 가 늘거나 컨슈머가 0 인 채로 몇 초 넘게, DLQ 깊이 > 0).
- **읽을 때마다 DB 에서 블라인드 여부를 확인하면 막을 수 있지만** 그러면 캐시를 둔 의미가 없습니다. 평소에도 릴레이 주기(1초)만큼의 창은 이미 있습니다. 장애는 그 창을 늘릴 뿐이라, 짧게 줄이는 쪽을 택했습니다.

**창 = 다시 켜기 대기 + 7012 앞에 밀린 메시지 처리**

| 부분 | 값 | 근거 |
|---|---|---|
| 다시 켜기 대기 | 0~약 5초 | api 회로도 worker 회로도 5초 열림 뒤 시험하지만, 회복과 시험 시각이 어긋나는 정도가 다르다. 최악의 예: worker 의 시험이 29.2초에 시작해 29.8초에 3번 모두 실패 → 30.0초에 Valkey 회복, api 시험은 바로 성공 → worker 는 34.8초에 다시 켜짐. 시험 3번 중 2번 이상이 30.0초 전에 시작해야 실패라, 대기는 5초를 조금(최대 약 0.2초) 넘을 수 있다 |
| 앞 메시지 처리 | 0~5초 (추정) | 밀린 수 ÷ 처리 속도. prefetch 1 · 컨슈머 하나로 한 메시지 1~3ms 라 보면 초당 300~1,000개. 30초 장애 × 초당 50건 = 1,500개 → 1.5~5초. 7012 가 맨 앞이면 0 |
| 합 | 최악 약 10초 (추정) | 측정이 아니라 어림이다. 다음 실습 단계에서 잰다 |

줄이는 방법:

- **worker 회로의 열림 시간을 1초로.** 시험이 실패해도 메시지는 큐로 돌아갈 뿐이고, 사용자 요청이 기다리지도 않아서 자주 시험해도 비용이 작습니다. 같은 규칙으로 따라가면 30초 동안 Valkey 헛시도가 20번에서 59번으로 늘지만(지금 코드는 150번), 다시 켜기 대기는 0~1초가 됩니다. 그림의 시각표에서는 worker 가 30.8초에 다시 켜져 api(31.2초)보다 먼저라 창이 0 이 됩니다.
- **컨슈머는 늘리지 않습니다.** 아래 "순서" 참고.
- **TTL 이 마지막 상한**입니다. 무엇을 놓쳐도 요약 `post:{id}` 와 목록의 TTL(10분 + 지터 최대 2분)이 지나면 사라집니다.

### 순서: 컨슈머를 늘리면 생기는 일

밀린 메시지 안에 "7012 새 글(PostCreated)"과 바로 뒤 "7012 가림(PostBlinded)"이 있다고 해 봅니다. 컨슈머가 둘이면 두 메시지를 나눠 받아 동시에 처리하고, `ZREM 7012` 가 `ZADD 7012` 보다 먼저 끝날 수 있습니다. 그러면 가려진 7012 가 목록에 남습니다.

lab 코드에서는 이것이 **화면에 보이지는 않습니다.** 목록에는 ID 만 있고, 요약 `post:7012` 가 Valkey 에 없으면 DB 에서 읽는데 이때 가려진 글을 거르기 때문입니다(`PostCache.loadFromDb`). 대신 걸러진 글은 캐시에 다시 들어가지 않아서, **그 동네를 읽을 때마다 DB 를 한 번 더** 갑니다. 목록 TTL 이 끝날 때까지입니다. 새 글 이벤트가 요약까지 써 넣는 구조였다면 가려진 글이 그대로 보였을 것입니다. 어느 쪽이든 "이벤트를 들어온 순서대로 적용한다"는 가정이 깨지는 것이라 컨슈머는 하나로 둡니다.

- RabbitMQ 는 한 큐의 컨슈머들에게 메시지를 번갈아 나눠 줍니다(round-robin). 한 채널 안의 배달 순서는 지키지만 처리는 각자 합니다.
- 운영에서 worker pod 가 여럿이면 같은 큐에 컨슈머가 pod 수만큼 붙습니다. 큐에 `x-single-active-consumer: true` 를 주면 한 번에 하나만 받고, 그 컨슈머가 죽으면 다음 컨슈머가 이어받습니다.
- Kafka 라면 키(동네 ID 또는 글 ID)로 파티션을 나눠, 컨슈머를 늘려도 같은 키는 순서대로 처리하게 합니다.

[![Spring Fig 8 Valkey 가 멈춘 동안 캐시 리스너](figures/step08-valkey-listener-recovery/figure-light.png)](https://kbj804.github.io/java-in-practice/study/spring/figures/step08-valkey-listener-recovery/index-light.html)

움직이는 버전: [라이트](https://kbj804.github.io/java-in-practice/study/spring/figures/step08-valkey-listener-recovery/index-light.html) · [다크](https://kbj804.github.io/java-in-practice/study/spring/figures/step08-valkey-listener-recovery/index.html). 왼쪽부터 이웃 앱 | api pod(파랑) · worker pod(주황) | Valkey · PostgreSQL(초록) · RabbitMQ(보라)로 영역을 나눴습니다. RabbitMQ 상자에는 `cache.post-events` 의 Ready · Unacked · 컨슈머 수와 큐 맨 앞 메시지, DLX · DLQ 가 있습니다. 아래는 그 단계에 오간 요청과 숫자, Valkey 30초 멈춤 장면에는 45초 시간축이 있습니다. 위 버튼으로 장면을 바꿉니다([독이 든 메시지](https://kbj804.github.io/java-in-practice/study/spring/figures/step08-valkey-listener-recovery/index-light.html?s=poison) · [컨슈머 둘이면](https://kbj804.github.io/java-in-practice/study/spring/figures/step08-valkey-listener-recovery/index-light.html?s=order), 정지 화면: [독이 든 메시지](figures/step08-valkey-listener-recovery/figure-poison-light.png) · [컨슈머 둘이면](figures/step08-valkey-listener-recovery/figure-order-light.png)).

## 세 방법 (Valkey 30초 멈춤)

이벤트 초당 50건, 멈춘 직후 첫 메시지가 "7012 블라인드". 손으로 계산한 값이고, 처리 시간은 추정입니다.

| 방법 | Valkey 헛시도 | DLQ | 7012 가 보인 시간 | 밀린 메시지 · 처리 |
|---|---|---|---|---|
| 가 지금 (requeue 바로) | **150번** (같은 메시지) | 0 | 0초 | 1,499개 · 1.6~6.0초 |
| 나 바로 2번 더 → DLQ | 150번 (메시지마다 3번) | **50** | **TTL 까지, 최대 12분** | 1,450개 · 1.5~5.8초 |
| 다 리스너 멈춤 + 전용 회로 | 20번 | 0 | 2.8초 (최악 약 10초) | 1,700개 · 1.8~6.8초 |

가 는 오히려 창이 0 입니다. 맨 앞의 7012 를 200ms 마다 다시 시도하다 회복하자마자 지우고, api 회로는 그 뒤(31.2초)에 닫히기 때문입니다. 대가는 쉬지 않는 재시도입니다. Valkey 가 바로 거부하는 장애였다면 같은 30초에 수만 번(추정)이 되고, 메시지가 독이었다면 끝나지 않습니다(그림의 "독이 든 메시지" 장면). 다 는 헛시도를 20번으로 줄이고 독은 DLQ 로 보내는 대신, 회복 직후 몇 초의 창을 받아들입니다. 밀린 메시지 처리 시간은 비우는 동안에도 초당 50건이 더 들어오는 것을 넣어 `밀린 수 ÷ (처리 속도 − 50)` 으로 계산했습니다.

### 다 의 시각표 (손으로 따라감)

- 규칙: 시도 한 번은 Valkey 가 멈춰 있으면 200ms 뒤 실패, 돌아왔으면 약 2ms 에 성공. api 회로는 08 의 부하(초당 2,000건)라면 첫 200ms 안에 10번 넘게 실패해 약 0.2초에 열리고(계산), 요청이 계속 있어 5초가 지나면 바로 half-open 시험(3번 동시)을 한다. worker 는 한 번에 하나씩 3번 시험한다.
- **0초**: Valkey 멈춤, 7012 블라인드가 큐 맨 앞에.
- **1.0초**: 7012 가 5번 실패 → worker 회로 OPEN → `stop()`. Ready 가 초당 50씩 늘기 시작.
- **6.0 · 11.6 · 17.2 · 22.8 · 28.4초**(열림 5초 + 시험 0.6초 간격): 자동 half-open → `start()` → 7012 로 3번 시험(0.6초) 실패 → OPEN → `stop()`.
- api 회로: 0.2초 열림, 5.2 · 10.4 · 15.6 · 20.8 · 26.0초 시험 실패.
- **30.0초**: Valkey 회복.
- **31.2초**: api 시험 성공 → 닫힘 → Valkey 에서 읽음. 목록과 요약에 7012 가 아직 있어 **보이기 시작**. api 는 같은 응답을 Caffeine 에도 넣는다.
- **34.0초**: worker half-open → `start()` → 7012 의 `ZREM` · `DEL post:7012` 성공, 뒤 2개도 성공 → 닫힘. **창 2.8초.** Ready 약 1,700.
- **35.8~40.8초**: 밀린 메시지를 다 비운다(추정). Caffeine 의 7012 는 다음 정상 읽기가 덮어쓴다.

## 헷갈리기 쉬운 것

- **써킷브레이커는 Valkey 를 들여다보지 않습니다.** 상태를 바꾸는 근거는 실제 호출의 성공 · 실패뿐입니다. 리스너를 멈추면 호출이 없으니, 자동 half-open 을 켜지 않으면 영원히 멈춥니다.
- **회로 상태는 JVM 마다 따로입니다.** worker 의 회로와 api pod 마다의 회로는 서로 모르고 각자 열고 닫습니다. "Valkey 가 돌아왔다"를 알게 되는 시각도 다릅니다.
- **멈춘다고 큐가 사라지지는 않습니다.** `cache.post-events` 는 durable 에 auto-delete 가 아니라 메시지가 디스크에 남습니다. auto-delete 큐는 마지막 컨슈머가 떠나면 지워지므로, 08 의 pod 전용 임시 큐(`spring.gen-…`) 같은 곳에는 이 방법을 쓰면 안 됩니다.
- **requeue 는 "나중에"가 아니라 "지금 다시"입니다.** 되돌린 메시지는 원래 자리(맨 앞)로 가서 바로 다시 배달됩니다. 기다리게 하려면 리스너를 멈추거나 지연을 두는 다른 장치가 필요합니다.
- **DLQ 는 재시도 장치가 아닙니다.** 고칠 수 없는 메시지를 치워 두고 사람을 부르는 곳입니다. 일시 실패를 DLQ 로 보내면 장애가 끝난 뒤에 할 일이 남습니다.
- **창 동안 api 의 Caffeine 에도 7012 가 들어갑니다.** 회로가 닫히면 Valkey 응답을 Caffeine 에 넣기 때문입니다. worker 가 지운 뒤 다음 정상 읽기가 덮어쓰고, 그 전에 다시 장애가 나서 DB 문(벌크헤드)까지 차면 Caffeine 이 7012 를 보여 줄 수 있습니다. 상한은 Caffeine TTL(10분)입니다.
- **처리 속도 1~3ms 는 추정입니다.** 실제로는 Valkey 왕복 시간과 지연 이중 삭제 예약까지 포함해 재야 합니다.

## 남은 숙제

- **구현과 실험.** 다음 실습 단계에서 리스너 id · 전용 회로 · `stop()`/`start()` · DLX/DLQ 를 붙이고, `docker pause` 30초 동안 헛시도 수, DLQ 수, 회복 뒤 창, 처리 속도를 잽니다.
- **노트 06 의 재시도 설계(백오프 · 상한 · 펜싱) 구현**은 아직입니다.
- **한 메시지를 빨리 끝내기.** 컨슈머를 늘리는 대신 여러 메시지를 모아 Valkey 파이프라인 한 번으로 보내는 방법을 봅니다(순서는 유지).
- **경보.** `cache.post-events` 의 Ready · 컨슈머 수, DLQ 깊이, 회로 상태(Micrometer `resilience4j.circuitbreaker.state`)를 지표로 냅니다.
- **worker pod 여럿.** `x-single-active-consumer` 와 회로를 함께 쓸 때, 멈춘 pod 대신 다른 pod 가 받아 가는 모습을 봅니다.

## Python에서는?

- aio-pika 에서 리스너를 멈추고 켜는 것은 `await queue.cancel(consumer_tag)` 와 `await queue.consume(callback)` 입니다. Celery 라면 워커 원격 제어의 `app.control.cancel_consumer("queue")` · `add_consumer("queue")` 입니다.
- `pybreaker` 도 열림 시간이 지난 뒤 **다음 호출** 때 half-open 이 됩니다. 멈춘 소비자를 다시 켜려면 타이머로 직접 시험해야 합니다. 상태가 바뀔 때는 `CircuitBreakerListener.state_change` 로 알 수 있습니다.
- aio-pika 의 `message.reject(requeue=False)` 가 `AmqpRejectAndDontRequeueException` 과 같고, DLX 는 큐를 선언할 때 `arguments={"x-dead-letter-exchange": "cache.dlx"}` 로 줍니다. 브로커 쪽 동작은 언어와 상관없이 같습니다.

## 정리: 메시지를 처리하다 실패할 때 지킬 것

1. **실패를 나눈다.** 메시지가 나쁜가(DLQ), 기대는 곳이 나쁜가(큐에 두고 기다림). 일시 실패는 이름으로 고르고, 모르는 예외는 DLQ 로.
2. **기다릴 때는 메시지를 붙잡지 말고 소비를 멈춘다.** 메시지는 브로커의 durable 큐가 가장 안전하게 들고 있다.
3. **다시 켜는 주체를 정한다.** 리스너 전용 회로 + 자동 half-open. 시험은 밀린 메시지로.
4. **DLQ 는 사람이 본다.** 깊이를 경보로 걸고, 고친 뒤 되돌린다. 자동 재시도를 붙이지 않는다.
5. **회복 직후의 창을 계산해 둔다.** 다시 켜기 대기 + 밀린 메시지. 줄일 수 있는 만큼 줄이고, TTL 을 상한으로.
6. **순서가 필요한 이벤트는 컨슈머 하나로.** 빠르게 하려면 컨슈머 수가 아니라 한 메시지의 시간을 줄인다.

## 출처

- [Resilience4j 문서: CircuitBreaker (automaticTransitionFromOpenToHalfOpenEnabled 기본 false, half-open 판단, recordExceptions, onStateTransition)](https://resilience4j.readme.io/docs/circuitbreaker)
- [Spring AMQP 문서: Exception Handling (ConditionalRejectingErrorHandler 의 fatal 목록, AmqpRejectAndDontRequeueException, isUserCauseFatal)](https://docs.spring.io/spring-amqp/reference/amqp/exception-handling.html)
- [Spring AMQP 문서: Container Management (RabbitListenerEndpointRegistry, getListenerContainer, stop 때 prefetch 처리)](https://docs.spring.io/spring-amqp/reference/amqp/receiving-messages/async-annotation-driven/container-management.html)
- [Spring AMQP 문서: Detecting Idle Asynchronous Consumers (리스너 스레드에서 container.stop() 을 부르지 말 것)](https://docs.spring.io/spring-amqp/reference/amqp/receiving-messages/idle-containers.html)
- [Spring AMQP 문서: Message Listener Container Configuration (shutdownTimeout 5초, forceStop, defaultRequeueRejected, prefetchCount)](https://docs.spring.io/spring-amqp/reference/amqp/containerAttributes.html)
- [RabbitMQ 문서: Dead Letter Exchanges (죽는 네 경우, x-death, 정책 권장)](https://www.rabbitmq.com/docs/dlx)
- [RabbitMQ 문서: Consumers (Delivery Acknowledgement Timeout 기본 30분, Single Active Consumer)](https://www.rabbitmq.com/docs/consumers)
- [RabbitMQ 문서: Consumer Acknowledgements (requeue 는 원래 자리로, requeue/redelivery loop)](https://www.rabbitmq.com/docs/confirms)
- [RabbitMQ 문서: Queues (auto-delete, 다른 인수로 다시 선언하면 406 PRECONDITION_FAILED)](https://www.rabbitmq.com/docs/queues)
- [RabbitMQ 문서: Dynamic Shovels (src-delete-after: queue-length 로 큐 옮기기)](https://www.rabbitmq.com/docs/shovel-dynamic)
- [Spring for Apache Kafka 문서: Pausing and Resuming Listener Containers](https://docs.spring.io/spring-kafka/reference/kafka/pause-resume.html)
