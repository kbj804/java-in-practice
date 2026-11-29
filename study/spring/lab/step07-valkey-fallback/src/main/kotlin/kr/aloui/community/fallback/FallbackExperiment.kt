package kr.aloui.community.fallback

import io.github.resilience4j.circuitbreaker.CallNotPermittedException
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry
import kr.aloui.community.cache.RegionFeed
import kr.aloui.community.post.POST_BLINDED
import kr.aloui.community.post.POST_UPDATED
import kr.aloui.community.post.PostEventPayload
import org.springframework.amqp.core.Declarables
import org.springframework.amqp.core.BindingBuilder
import org.springframework.amqp.core.Queue
import org.springframework.amqp.core.QueueBuilder
import org.springframework.amqp.core.TopicExchange
import org.springframework.amqp.rabbit.annotation.RabbitListener
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.dao.DataAccessException
import org.springframework.stereotype.Component
import org.springframework.stereotype.Service
import tools.jackson.databind.json.JsonMapper
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import org.springframework.amqp.core.Message as AmqpMessage

// 실험 ⑥: Valkey 가 아플 때의 설계에서 한 겹씩 빼 보면 무엇이 깨지나.

/** 나: 써킷브레이커 + DB 폴백만. 벌크헤드가 없어 피드가 커넥션 풀을 다 가져갈 수 있다. DB 도 실패하면 그대로 예외(500). */
@Service
class NoBulkheadFeed(private val feed: RegionFeed, private val db: FeedDbReader, circuitBreakers: CircuitBreakerRegistry) {
    private val valkey = circuitBreakers.circuitBreaker("valkey")

    fun latest(regionId: Long, limit: Int = 20): FeedPage {
        try {
            return FeedPage(valkey.executeSupplier { feed.latest(regionId, limit) }, FeedSource.VALKEY)
        } catch (_: CallNotPermittedException) {
        } catch (_: DataAccessException) {
        }
        return FeedPage(db.latest(regionId, limit), FeedSource.DB)
    }
}

/** 라 비교용: Caffeine 무효화를 공용 큐 하나로 받으면. 여러 pod 가 이 큐를 나눠 받아 pod 하나만 지운다. */
const val EXPERIMENT_SHARED_LOCAL_QUEUE = "experiment.local-feed.shared"

@Configuration
class FallbackExperimentQueues {
    @Bean
    fun sharedLocalQueue(): Queue = QueueBuilder.durable(EXPERIMENT_SHARED_LOCAL_QUEUE).build()

    // 진짜 이벤트와 같은 exchange(community.events)에 같은 키로 묶는다. pod 전용 큐와 다른 점은 "이름 있는 공용 큐 하나"라는 것뿐
    @Bean
    fun sharedLocalBindings(sharedLocalQueue: Queue, eventsExchange: TopicExchange) = Declarables(
        listOf(POST_UPDATED, POST_BLINDED).map { BindingBuilder.bind(sharedLocalQueue).to(eventsExchange).with(it) },
    )
}

/** 이 pod 의 "공용 큐로 지우는" Caffeine. 진짜 LocalFeedCache 와 따로 둔 실험용 복사본이다. */
@Component
class SharedQueueLocalFeed(private val jsonMapper: JsonMapper) {
    val cache = LocalFeedCache(maxRegions = 1000, ttl = Duration.ofMinutes(10))
    val handled = AtomicInteger()

    @RabbitListener(queues = [EXPERIMENT_SHARED_LOCAL_QUEUE])
    fun onMessage(message: AmqpMessage) {
        cache.invalidate(jsonMapper.readValue(message.body, PostEventPayload::class.java).regionId)
        handled.incrementAndGet()
    }
}
