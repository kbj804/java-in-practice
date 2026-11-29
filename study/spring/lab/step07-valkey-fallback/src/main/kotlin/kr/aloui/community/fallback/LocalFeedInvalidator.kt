package kr.aloui.community.fallback

import kr.aloui.community.message.EVENTS_EXCHANGE
import kr.aloui.community.post.POST_BLINDED
import kr.aloui.community.post.POST_UPDATED
import kr.aloui.community.post.PostEventPayload
import org.springframework.amqp.core.ExchangeTypes
import org.springframework.amqp.rabbit.annotation.QueueBinding
import org.springframework.amqp.rabbit.annotation.RabbitListener
import org.springframework.amqp.rabbit.connection.Connection
import org.springframework.amqp.rabbit.connection.ConnectionFactory
import org.springframework.amqp.rabbit.connection.ConnectionListener
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Configuration
import org.springframework.scheduling.TaskScheduler
import org.springframework.stereotype.Component
import tools.jackson.databind.json.JsonMapper
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import org.springframework.amqp.core.Message as AmqpMessage
import org.springframework.amqp.rabbit.annotation.Exchange as RabbitExchange
import org.springframework.amqp.rabbit.annotation.Queue as RabbitQueue

/**
 * pod 마다 자기 큐를 하나씩 만들어 제목 수정·블라인드 이벤트를 **모든 pod** 가 받게 한다(브로드캐스트).
 *
 * 공용 큐(cache.post-events)는 여러 pod 가 나눠 받아서 메시지 하나가 pod 하나에만 간다. Valkey 는 모두가 같이 보는
 * 저장소라 그걸로 충분하지만, Caffeine 은 pod 힙마다 따로라 pod 마다 받아야 한다.
 *
 * `@Queue()` 처럼 이름을 비우면 Spring AMQP 가 임시 큐(이름 자동, exclusive, auto-delete, non-durable)를 만든다.
 * 이 pod 의 연결이 끊기면 큐도 사라진다. 그 사이 온 이벤트는 못 받으므로, 다시 연결되면 Caffeine 을 비운다(아래 LocalFeedReconnect).
 *
 * Valkey 가 살아 있든 죽었든 **항상** 지운다. Caffeine 은 평소에 채워지므로, 평소에 블라인드된 글도 평소에 지워야 한다.
 * 새 글(PostCreated)은 받지 않는다. 폴백 목록에 새 글이 빠지는 건 괜찮지만, 블라인드된 글이 보이는 건 안 된다.
 *
 * 1초 뒤 한 번 더 지운다(07 의 지연 이중 삭제와 같다). 이 리스너와 Valkey 를 고치는 캐시 리스너는 서로 다른 큐라 순서가 정해져 있지 않다.
 * 이 pod 가 먼저 지우고, Valkey 의 ZREM 이 아직인 사이에 피드를 읽으면 가려진 글이 든 목록을 Caffeine 에 다시 넣는다. 두 번째 삭제가 그걸 지운다.
 */
@Component
class LocalFeedInvalidator(
    private val local: LocalFeedCache,
    private val jsonMapper: JsonMapper,
    private val scheduler: TaskScheduler,
    @Value("\${cache.post.double-delete-delay:PT1S}") private val delay: Duration,
) {
    /** 처리한 메시지 수. 테스트가 기다리는 데 쓴다. */
    val handled = AtomicInteger()

    @RabbitListener(
        bindings = [
            QueueBinding(
                value = RabbitQueue(),
                exchange = RabbitExchange(value = EVENTS_EXCHANGE, type = ExchangeTypes.TOPIC),
                key = [POST_UPDATED, POST_BLINDED],
            ),
        ],
    )
    fun onMessage(message: AmqpMessage) {
        val event = jsonMapper.readValue(message.body, PostEventPayload::class.java)
        // 제목이 바뀐 글도, 가려진 글도 그 동네 목록 하나를 통째로 지운다. 다음 읽기가 Valkey 에서 새로 채운다.
        local.invalidate(event.regionId)
        if (!delay.isZero) scheduler.schedule({ local.invalidate(event.regionId) }, scheduler.clock.instant().plus(delay))
        handled.incrementAndGet()
    }
}

/**
 * RabbitMQ 연결이 새로 만들어질 때(처음 뜰 때, 끊겼다 다시 붙을 때) Caffeine 을 통째로 비운다.
 * 끊긴 사이 임시 큐가 지워져 놓친 이벤트가 있을 수 있으니, 그 전에 채운 목록은 믿지 않는다.
 * (Redisson 로컬 캐시의 ReconnectionStrategy.CLEAR 와 같은 생각)
 */
@Configuration
class LocalFeedReconnect(connectionFactory: ConnectionFactory, private val local: LocalFeedCache) {
    /** 비운 횟수. 테스트에서 센다. */
    val clears = AtomicInteger()

    init {
        connectionFactory.addConnectionListener(
            object : ConnectionListener {
                override fun onCreate(connection: Connection?) {
                    local.invalidateAll()
                    clears.incrementAndGet()
                }
            },
        )
    }
}
