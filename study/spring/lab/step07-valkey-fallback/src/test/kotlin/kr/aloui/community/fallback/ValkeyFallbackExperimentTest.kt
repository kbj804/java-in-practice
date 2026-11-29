package kr.aloui.community.fallback

import kr.aloui.community.CommunityApplication
import kr.aloui.community.TestcontainersConfiguration
import kr.aloui.community.cache.RegionFeed
import kr.aloui.community.outbox.OutboxRelay
import kr.aloui.community.post.PostService
import org.assertj.core.api.Assertions.assertThat
import org.awaitility.kotlin.atMost
import org.awaitility.kotlin.await
import org.awaitility.kotlin.until
import org.junit.jupiter.api.Test
import org.springframework.amqp.rabbit.connection.CachingConnectionFactory
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Qualifier
import org.springframework.boot.WebApplicationType
import org.springframework.boot.builder.SpringApplicationBuilder
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.ConfigurableApplicationContext
import org.springframework.context.annotation.Import
import org.springframework.jdbc.core.simple.JdbcClient
import org.testcontainers.DockerClientFactory
import org.testcontainers.containers.GenericContainer
import org.testcontainers.postgresql.PostgreSQLContainer
import org.testcontainers.rabbitmq.RabbitMQContainer
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * 실험 ⑥. 저녁 피크에 Valkey 가 죽지 않고 응답만 멈췄을 때(docker pause), 피드와 글 쓰기가 어떻게 되나.
 * 결과는 "[실험⑥]" 으로 시작하는 줄로 출력한다.
 *
 * - Valkey 명령 타임아웃 200ms(application.yaml), 커넥션 풀 10개.
 * - DB 폴백 쿼리는 100ms 가 걸리게 해 둔다(feed.fallback.db-delay). 폴백이 몰려 느려진 DB.
 * - 커넥션을 기다리는 최대 시간은 1초(실험값, 기본 30초). 기다리다 넘으면 그 요청은 실패한다.
 */
@SpringBootTest(
    properties = [
        "outbox.relay.enabled=false", "notification.sweeper.enabled=false",
        "feed.fallback.db-delay=PT0.1S", "spring.datasource.hikari.connection-timeout=1000",
        "cache.feed.jitter=PT0S", "cache.post.jitter=PT0S",
    ],
)
@Import(TestcontainersConfiguration::class)
class ValkeyFallbackExperimentTest(
    @Autowired private val jdbc: JdbcClient,
    @Autowired private val postService: PostService,
    @Autowired private val relay: OutboxRelay,
    @Autowired private val regionFeed: RegionFeed,
    @Autowired private val resilient: ResilientFeed,
    @Autowired private val noBulkhead: NoBulkheadFeed,
    @Autowired private val local: LocalFeedCache,
    @Autowired private val invalidator: LocalFeedInvalidator,
    @Autowired private val shared: SharedQueueLocalFeed,
    @Autowired private val reconnect: LocalFeedReconnect,
    @Autowired private val connectionFactory: CachingConnectionFactory,
    @Autowired private val postgres: PostgreSQLContainer,
    @Autowired private val rabbit: RabbitMQContainer,
    @Autowired @Qualifier("valkeyContainer") private val valkey: GenericContainer<*>,
) {
    @Test
    fun `가 나 다 - Valkey 가 멈춘 3초 동안 150명이 피드를 열고 3명이 글을 쓴다`() {
        val region = seedRegion(posts = 30)
        resilient.latest(region) // 평소: Valkey 에서 읽고, 같은 응답을 Caffeine 에도 넣어 둔다
        assertThat(local.get(region)).hasSize(20)

        val variants = listOf<Pair<String, () -> FeedPage>>(
            "가 폴백 없음 (노트 07 · step06 그대로)" to { FeedPage(regionFeed.latest(region), FeedSource.VALKEY) },
            "나 써킷브레이커 + DB 폴백" to { noBulkhead.latest(region) },
            "다 + 벌크헤드 7 + Caffeine" to { resilient.latest(region) },
        )
        val results = LinkedHashMap<String, Load>()
        pause(valkey)
        try {
            for ((name, call) in variants) {
                resilient.valkey.reset() // 회로가 닫힌 상태에서 시작
                val load = load(call)
                results[name] = load
                println("[실험⑥] $name · $load")
                Thread.sleep(1_500) // 앞 장면에서 커넥션을 기다리던 요청이 다 끝나게
            }
        } finally {
            unpause(valkey)
        }

        val (none, noDoor, full) = results.values.toList()
        assertThat(none.feedOk).isZero() // 피드는 전부 실패
        assertThat(none.writeFail).isZero() // 글 쓰기는 Valkey 와 상관없어 멀쩡하다
        assertThat(noDoor.writeFail).isPositive() // 피드 폴백이 풀을 다 가져가 글 쓰기가 커넥션을 못 받는다
        assertThat(full.feedFail).isZero()
        assertThat(full.bySource[FeedSource.DB]).isPositive()
        assertThat(full.bySource[FeedSource.LOCAL]).isPositive()
        assertThat(full.writeFail).isZero() // 커넥션 3개가 글 쓰기 몫으로 남아 있다
    }

    @Test
    fun `라 - pod 두 개, 평소에 블라인드된 글이 공용 큐로 지우면 한 pod 의 Caffeine 에 남고 pod 전용 큐로 지우면 둘 다 지워진다`() {
        resilient.valkey.reset()
        val podB = startPodB()
        try {
            val b = Pod(podB)
            val region = seedRegion(posts = 3)
            // 평소: 두 pod 가 각자 피드를 열어 자기 Caffeine 을 채운다. 비교용 "공용 큐" Caffeine 에도 같은 목록을 넣는다
            val pageA = resilient.latest(region)
            val pageB = b.resilient.latest(region)
            shared.cache.put(region, pageA.items)
            b.shared.cache.put(region, pageB.items)
            val target = pageA.items.first().id

            // 정상일 때 신고로 가려진다. 릴레이가 PostBlinded 를 community.events 로 보낸다
            val before = listOf(invalidator.handled.get(), b.invalidator.handled.get(), shared.handled.get() + b.shared.handled.get())
            postService.blind(target)
            relayAll()
            await atMost WAIT until {
                invalidator.handled.get() == before[0] + 1 && b.invalidator.handled.get() == before[1] + 1 &&
                    shared.handled.get() + b.shared.handled.get() == before[2] + 1
            }

            fun has(cache: LocalFeedCache) = cache.get(region)?.any { it.id == target } == true
            val sharedLeft = listOf(has(shared.cache), has(b.shared.cache))
            val broadcastLeft = listOf(has(local), has(b.local))
            println("[실험⑥] 라 공용 큐 하나 · 블라인드 이벤트를 받은 pod ${sharedLeft.count { !it }}개, 가려진 글이 Caffeine 에 남은 pod ${sharedLeft.count { it }}개 (pod A ${mark(sharedLeft[0])}, pod B ${mark(sharedLeft[1])})")
            println("[실험⑥] 라 pod 전용 큐 · 블라인드 이벤트를 받은 pod ${broadcastLeft.count { !it }}개, 가려진 글이 Caffeine 에 남은 pod ${broadcastLeft.count { it }}개 (pod A ${mark(broadcastLeft[0])}, pod B ${mark(broadcastLeft[1])})")
            assertThat(sharedLeft.count { it }).isEqualTo(1)
            assertThat(broadcastLeft).containsOnly(false)
        } finally {
            podB.close()
        }
    }

    @Test
    fun `마 - RabbitMQ 연결이 끊겼다 다시 붙으면 Caffeine 을 통째로 비우고, 같은 이름으로 다시 선언한 임시 큐로 다시 받는다`() {
        resilient.valkey.reset()
        val region = seedRegion(posts = 3)
        resilient.latest(region)
        assertThat(local.get(region)).isNotNull()

        val clears = reconnect.clears.get()
        connectionFactory.resetConnection() // 네트워크가 잠깐 끊긴 것처럼 연결을 닫는다. 리스너가 다시 연결한다
        await atMost WAIT until { reconnect.clears.get() > clears }
        val emptied = local.get(region) == null

        // 다시 채우고, 다시 선언한 임시 큐로 블라인드 이벤트를 다시 받는지
        resilient.latest(region)
        val handled = invalidator.handled.get()
        val target = local.get(region)!!.first().id
        postService.blind(target)
        relayAll()
        await atMost WAIT until { invalidator.handled.get() == handled + 1 }
        println("[실험⑥] 마 재연결 · Caffeine 비움 ${if (emptied) "예" else "아니오"}, 다시 연결한 뒤 블라인드 이벤트 받음 → 목록 지움 ${if (local.get(region) == null) "예" else "아니오"}")
        assertThat(emptied).isTrue()
        assertThat(local.get(region)).isNull()
    }

    /** 3초 동안 피드 150명(요청 → 20ms 쉼 → 요청 …)과 글 쓰기 3명(요청 → 50ms 쉼 → …)을 함께 돌린다. */
    private fun load(feedCall: () -> FeedPage): Load {
        val end = System.nanoTime() + LOAD.toNanos()
        val bySource = ConcurrentHashMap<FeedSource, AtomicInteger>()
        val feedFail = AtomicInteger()
        val feedMaxMs = AtomicLong()
        val writeOk = AtomicInteger()
        val writeFail = AtomicInteger()
        val writeMaxMs = AtomicLong()
        val writeRegion = seedRegion(posts = 0)
        val pool = Executors.newFixedThreadPool(FEED_USERS + WRITERS)
        repeat(FEED_USERS) {
            pool.submit {
                while (System.nanoTime() < end) {
                    val t0 = System.nanoTime()
                    try {
                        bySource.computeIfAbsent(feedCall().source) { AtomicInteger() }.incrementAndGet()
                    } catch (_: Exception) {
                        feedFail.incrementAndGet()
                    }
                    feedMaxMs.accumulateAndGet((System.nanoTime() - t0) / 1_000_000, ::maxOf)
                    Thread.sleep(20)
                }
            }
        }
        repeat(WRITERS) {
            pool.submit {
                while (System.nanoTime() < end) {
                    val t0 = System.nanoTime()
                    try {
                        postService.create(1, writeRegion, "본문")
                        writeOk.incrementAndGet()
                    } catch (_: Exception) {
                        writeFail.incrementAndGet()
                    }
                    writeMaxMs.accumulateAndGet((System.nanoTime() - t0) / 1_000_000, ::maxOf)
                    Thread.sleep(50)
                }
            }
        }
        pool.shutdown()
        pool.awaitTermination(30, java.util.concurrent.TimeUnit.SECONDS)
        return Load(bySource.mapValues { it.value.get() }, feedFail.get(), feedMaxMs.get(), writeOk.get(), writeFail.get(), writeMaxMs.get())
    }

    data class Load(
        val bySource: Map<FeedSource, Int>,
        val feedFail: Int,
        val feedMaxMs: Long,
        val writeOk: Int,
        val writeFail: Int,
        val writeMaxMs: Long,
    ) {
        val feedOk get() = bySource.values.sum()
        override fun toString(): String {
            val sources = FeedSource.entries.joinToString(" ") { "${it.name.lowercase()} ${bySource[it] ?: 0}" }
            return "피드 성공 $feedOk ($sources) 실패 $feedFail, 가장 늦은 피드 ${feedMaxMs}ms · 글 쓰기 성공 $writeOk 실패 $writeFail, 가장 늦은 글 쓰기 ${writeMaxMs}ms"
        }
    }

    /**
     * 같은 Postgres·RabbitMQ·Valkey 컨테이너에 붙는 두 번째 api pod. HTTP 서버는 띄우지 않는다.
     * 접속 정보는 명령줄 인자로 준다. builder.properties() 는 우선순위가 가장 낮아 application.yaml 의 로컬 주소에 진다.
     */
    private fun startPodB(): ConfigurableApplicationContext =
        SpringApplicationBuilder(CommunityApplication::class.java)
            .web(WebApplicationType.NONE)
            .run(
                *mapOf(
                    "spring.datasource.url" to postgres.jdbcUrl,
                    "spring.datasource.username" to postgres.username,
                    "spring.datasource.password" to postgres.password,
                    "spring.rabbitmq.host" to rabbit.host,
                    "spring.rabbitmq.port" to rabbit.amqpPort,
                    "spring.rabbitmq.username" to rabbit.adminUsername,
                    "spring.rabbitmq.password" to rabbit.adminPassword,
                    "spring.data.redis.host" to valkey.host,
                    "spring.data.redis.port" to valkey.getMappedPort(6379),
                    "outbox.relay.enabled" to false,
                    "notification.sweeper.enabled" to false,
                    "spring.jmx.enabled" to false,
                ).map { (k, v) -> "--$k=$v" }.toTypedArray(),
            )

    private class Pod(context: ConfigurableApplicationContext) {
        val resilient: ResilientFeed = context.getBean(ResilientFeed::class.java)
        val local: LocalFeedCache = context.getBean(LocalFeedCache::class.java)
        val invalidator: LocalFeedInvalidator = context.getBean(LocalFeedInvalidator::class.java)
        val shared: SharedQueueLocalFeed = context.getBean(SharedQueueLocalFeed::class.java)
    }

    /** outbox 를 비울 때까지 보낸다. 가 나 다 의 글 쓰기가 남긴 PostCreated 가 앞에 쌓여 있을 수 있다. */
    private fun relayAll() {
        while (relay.relayOnce() > 0) Unit
    }

    private fun mark(left: Boolean) = if (left) "남음" else "지움"

    /** 컨테이너를 얼린다. 프로세스는 살아 있고 TCP 연결도 열려 있지만 응답이 오지 않는다(죽은 것보다 고약한 장애). */
    private fun pause(container: GenericContainer<*>) {
        DockerClientFactory.instance().client().pauseContainerCmd(container.containerId).exec()
    }

    private fun unpause(container: GenericContainer<*>) {
        DockerClientFactory.instance().client().unpauseContainerCmd(container.containerId).exec()
    }

    private val regions = AtomicLong(System.nanoTime() % 1_000_000 * 1_000)

    private fun seedRegion(posts: Int): Long {
        val region = regions.incrementAndGet()
        if (posts > 0) {
            jdbc.sql(
                """
                insert into post (author_id, region_id, content, created_at, title)
                select 1, :region, '본문 ' || g, now(), '글 ' || g from generate_series(1, :n) g
                """.trimIndent(),
            ).param("region", region).param("n", posts).update()
        }
        return region
    }

    private companion object {
        val WAIT: Duration = Duration.ofSeconds(10)
        val LOAD: Duration = Duration.ofSeconds(3)
        const val FEED_USERS = 150
        const val WRITERS = 3
    }
}
