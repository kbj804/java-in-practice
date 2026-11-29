package kr.aloui.community.fallback

import io.github.resilience4j.bulkhead.BulkheadFullException
import io.github.resilience4j.bulkhead.BulkheadRegistry
import io.github.resilience4j.circuitbreaker.CallNotPermittedException
import io.github.resilience4j.circuitbreaker.CircuitBreakerRegistry
import kr.aloui.community.cache.PostSummary
import kr.aloui.community.cache.RegionFeed
import org.springframework.beans.factory.annotation.Value
import org.springframework.dao.DataAccessException
import org.springframework.jdbc.core.simple.JdbcClient
import org.springframework.stereotype.Component
import org.springframework.stereotype.Service
import java.time.Duration

/** 응답이 어디서 나왔나. LOCAL·EMPTY 는 "지금은 덜 정확한 응답"이다. */
enum class FeedSource { VALKEY, DB, LOCAL, EMPTY }

data class FeedPage(val items: List<PostSummary>, val source: FeedSource) {
    val degraded: Boolean get() = source == FeedSource.LOCAL || source == FeedSource.EMPTY
}

/**
 * Valkey 가 아플 때도 피드가 500 이 되지 않게, 그리고 피드 때문에 글 쓰기까지 멈추지 않게 세 겹으로 감싼다.
 *
 * ```
 * ① 써킷브레이커 "valkey"  ── 닫힘 ──▶ Valkey 에서 읽기 (step06 그대로) → 같은 응답을 Caffeine 에도 넣기
 *      │ 열림(최근 실패가 많음) 또는 이번 호출 실패
 *      ▼
 * ② 벌크헤드 "feedDb"  ── 자리 있음 ──▶ DB 에서 직접 읽기 (동시 7개까지, 풀 10개 중 3개는 글 쓰기 몫)
 *      │ 가득 참(기다리지 않음) 또는 DB 도 실패
 *      ▼
 * ③ Caffeine 의 마지막 목록 → 없으면 빈 목록
 * ```
 */
@Service
class ResilientFeed(
    private val feed: RegionFeed,
    private val db: FeedDbReader,
    private val local: LocalFeedCache,
    circuitBreakers: CircuitBreakerRegistry,
    bulkheads: BulkheadRegistry,
) {
    // 설정은 application.yaml 의 resilience4j.circuitbreaker.instances.valkey / resilience4j.bulkhead.instances.feedDb
    val valkey = circuitBreakers.circuitBreaker("valkey")
    val dbDoor = bulkheads.bulkhead("feedDb")

    fun latest(regionId: Long, limit: Int = 20): FeedPage {
        try {
            val items = valkey.executeSupplier { feed.latest(regionId, limit) }
            local.put(regionId, items)
            return FeedPage(items, FeedSource.VALKEY)
        } catch (_: CallNotPermittedException) {
            // 회로가 열려 있다. Valkey 를 부르지 않고(200ms 를 기다리지 않고) 바로 ②로 간다
        } catch (_: DataAccessException) {
            // 이번 호출이 실패했다(타임아웃·연결 실패). 써킷브레이커가 실패 하나로 센다
        }
        return fallback(regionId, limit)
    }

    private fun fallback(regionId: Long, limit: Int): FeedPage {
        try {
            return FeedPage(dbDoor.executeSupplier { db.latest(regionId, limit) }, FeedSource.DB)
        } catch (_: BulkheadFullException) {
            // 피드가 DB 커넥션을 이미 7개 쓰고 있다. 줄 서지 않고 바로 ③으로 간다
        } catch (_: DataAccessException) {
            // DB 도 실패했다(커넥션 대기 시간 초과 등)
        }
        return local.get(regionId)?.let { FeedPage(it.take(limit), FeedSource.LOCAL) }
            ?: FeedPage(emptyList(), FeedSource.EMPTY)
    }
}

/** ② DB 에서 목록과 요약을 쿼리 한 번으로 읽는다. 가려진 글은 뺀다. 인덱스 (region_id, id desc) where blinded_at is null 을 탄다. */
@Component
class FeedDbReader(
    private val jdbc: JdbcClient,
    @Value("\${feed.fallback.db-delay:PT0S}") private val delay: Duration,
) {
    fun latest(regionId: Long, limit: Int): List<PostSummary> = jdbc.sql(
        """
        with slow as materialized (select pg_sleep(:delay))
        select p.id, p.region_id, p.author_id, p.title, p.created_at from post p, slow
        where p.region_id = :regionId and p.blinded_at is null
        order by p.id desc limit :limit
        """.trimIndent(),
    )
        .param("delay", delay.toMillis() / 1000.0) // 실험용: 폴백이 몰려 DB 가 느려진 상황(100ms). 0 이면 바로 돈다
        .param("regionId", regionId)
        .param("limit", limit)
        .query { rs, _ ->
            PostSummary(rs.getLong(1), rs.getLong(2), rs.getLong(3), rs.getString(4), rs.getTimestamp(5).toInstant())
        }
        .list()
}
