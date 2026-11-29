package kr.aloui.community.fallback

import com.github.benmanes.caffeine.cache.Cache
import com.github.benmanes.caffeine.cache.Caffeine
import kr.aloui.community.cache.PostSummary
import org.springframework.beans.factory.annotation.Value
import org.springframework.stereotype.Component
import java.time.Duration

/**
 * api pod 힙 안의 동네 목록 복사본(Caffeine). ③ 2차 폴백 때만 꺼낸다.
 *
 * - 채우기: 평소 Valkey 에서 읽은 응답(ID + 요약)을 그대로 넣는다. 꺼내는 건 Valkey 도 못 읽고 DB 문(벌크헤드)도 꽉 찼을 때뿐이다.
 * - 지우기: 제목 수정·블라인드 이벤트를 pod 마다 따로 받아 지운다(LocalFeedInvalidator). 고쳐 넣지 않고 지우기만 한다.
 * - 안전망: 놓친 이벤트가 있어도 ttl 이 지나면 사라진다. RabbitMQ 에 다시 연결되면 통째로 비운다(LocalFeedReconnect).
 *
 * 힙은 pod(JVM 프로세스)마다 따로라서, 이 캐시는 pod 수만큼 따로 있다. 한 pod 에서 지워도 다른 pod 에는 남는다.
 */
@Component
class LocalFeedCache(
    @Value("\${feed.local.max-regions:1000}") maxRegions: Long,
    @Value("\${feed.local.ttl:PT10M}") ttl: Duration,
) {
    // maximumSize 를 넘으면 Caffeine 이 덜 읽히는 동네부터 뺀다(W-TinyLFU). 동네 하나는 요약 20개, 수 KB 다.
    private val cache: Cache<Long, List<PostSummary>> =
        Caffeine.newBuilder().maximumSize(maxRegions).expireAfterWrite(ttl).build()

    /** 동네마다 마지막으로 나간 응답 하나. limit 이 다른 요청이 오면 마지막 것으로 바뀐다. */
    fun put(regionId: Long, items: List<PostSummary>) = cache.put(regionId, items)

    fun get(regionId: Long): List<PostSummary>? = cache.getIfPresent(regionId)

    fun invalidate(regionId: Long) = cache.invalidate(regionId)

    fun invalidateAll() = cache.invalidateAll()
}
