package kr.aloui.adevents;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.hasSize;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneId;
import java.util.Queue;
import java.util.UUID;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;
import kr.aloui.adevents.event.AdEvent;
import kr.aloui.adevents.event.EventService;
import kr.aloui.adevents.event.EventType;
import kr.aloui.adevents.outbox.Outbox;
import kr.aloui.adevents.outbox.OutboxMessage;
import kr.aloui.adevents.outbox.OutboxRelay;
import kr.aloui.adevents.outbox.TrackerClient;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.config.ScheduledTaskHolder;
import org.springframework.test.web.servlet.MockMvc;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.mysql.MySQLContainer;

@SpringBootTest(properties = {
    "ad-events.outbox.enabled=false", // 테스트가 직접 relay() 를 부른다
    "ad-events.outbox.max-length=5",
    "ad-events.outbox.retry-after=1ms",
    "ad-events.outbox.max-attempts=3"
})
@AutoConfigureMockMvc
class AdEventsTest {

    private static final ZoneId SEOUL = ZoneId.of("Asia/Seoul");

    @TestConfiguration
    static class Config {

        @Bean
        @ServiceConnection(name = "redis")
        GenericContainer<?> redisContainer() {
            return new GenericContainer<>("redis:8-alpine").withExposedPorts(6379);
        }

        @Bean
        @ServiceConnection
        MySQLContainer mysqlContainer() {
            return new MySQLContainer("mysql:8.4");
        }

        @Bean
        @Primary
        MovableClock movableClock() {
            return new MovableClock();
        }

        @Bean
        @Primary
        FakeTracker fakeTracker() {
            return new FakeTracker();
        }
    }

    static class MovableClock extends Clock {
        volatile Instant now;

        void set(String local) {
            now = java.time.LocalDateTime.parse(local).atZone(SEOUL).toInstant();
        }

        @Override
        public ZoneId getZone() {
            return SEOUL;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return Clock.fixed(now, zone);
        }

        @Override
        public Instant instant() {
            return now;
        }
    }

    static class FakeTracker implements TrackerClient {
        final Queue<OutboxMessage> received = new ConcurrentLinkedQueue<>();
        volatile boolean down;

        @Override
        public void send(OutboxMessage message) {
            if (down) {
                throw new IllegalStateException("down");
            }
            received.add(message);
        }
    }

    @Autowired EventService events;
    @Autowired OutboxRelay relay;
    @Autowired StringRedisTemplate redis;
    @Autowired JdbcTemplate jdbc;
    @Autowired MockMvc mvc;
    @Autowired MovableClock clock;
    @Autowired FakeTracker tracker;
    @Autowired ScheduledTaskHolder scheduledTasks;

    @BeforeEach
    void reset() {
        redis.getConnectionFactory().getConnection().serverCommands().flushAll();
        jdbc.update("DELETE FROM campaign_statistics_hourly");
        tracker.received.clear();
        tracker.down = false;
        clock.set("2026-03-10T14:30:00");
    }

    @Test
    void 같은_event_id_를_동시에_여러_번_보내도_한_번만_집계한다() throws Exception {
        var eventId = UUID.randomUUID();
        var counted = new AtomicInteger();

        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            IntStream.range(0, 200).forEach(i -> executor.execute(() -> {
                if (events.collect(event(EventType.CLICK, 1, 10, eventId, null))) {
                    counted.incrementAndGet();
                }
            }));
        }

        assertThat(counted).hasValue(1);
        mvc.perform(get("/reports/campaigns/10"))
                .andExpect(jsonPath("$", hasSize(1)))
                .andExpect(jsonPath("$[0].click_count").value(1));
    }

    @Test
    void 동시에_쌓아도_캠페인과_앱_합계가_보낸_수와_같다() throws Exception {
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            IntStream.range(0, 1000).forEach(i -> executor.execute(
                    () -> events.collect(event(EventType.IMPRESSION, 1 + i % 2, 10, UUID.randomUUID(), null))));
        }

        mvc.perform(get("/reports/campaigns/10"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].campaign_id").value(10))
                .andExpect(jsonPath("$[0].data_at").value("2026-03-10T14:00:00+09:00"))
                .andExpect(jsonPath("$[0].impression_count").value(1000))
                .andExpect(jsonPath("$[0].click_count").value(0));
        mvc.perform(get("/reports/apps/1"))
                .andExpect(jsonPath("$[0].app_id").value(1))
                .andExpect(jsonPath("$[0].impression_count").value(500));
    }

    @Test
    void 집계_키는_8일_뒤_00시에_만료한다() {
        events.collect(event(EventType.CLICK, 1, 10, UUID.randomUUID(), null));

        long expected = 7 * 24 * 3600 + 9 * 3600 + 1800; // 3월 10일 14:30 → 3월 18일 00:00
        for (var key : new String[] {
            "stats:campaign:10:date:2026-03-10", "stats:app:1:date:2026-03-10", "stats:campaigns:date:2026-03-10"
        }) {
            assertThat(redis.getExpire(key)).as(key).isBetween(expected - 10, expected);
        }
    }

    @Test
    void outbox_가_상한에_닿으면_전송만_포기하고_집계는_계속한다() throws Exception {
        IntStream.range(0, 8).forEach(i -> events.collect(event(EventType.CLICK, 1, 10, UUID.randomUUID(), "alpha")));

        assertThat(redis.opsForStream().size(Outbox.STREAM)).isEqualTo(5);
        assertThat(redis.opsForValue().get(Outbox.DROPPED)).isEqualTo("3");
        mvc.perform(get("/reports/campaigns/10")).andExpect(jsonPath("$[0].click_count").value(8));
    }

    @Test
    void 측정_서비스가_받지_않는_이벤트는_outbox_에_넣지_않는다() {
        events.collect(event(EventType.IMPRESSION, 1, 10, UUID.randomUUID(), "beta"));

        assertThat(redis.hasKey(Outbox.STREAM)).isFalse();
    }

    @Test
    void 전송에_실패한_이벤트는_남아_있다가_복구_뒤_전송된다() throws Exception {
        var eventId = UUID.randomUUID();
        events.collect(event(EventType.CLICK, 1, 10, eventId, "alpha"));

        tracker.down = true;
        relay.relay();
        assertThat(redis.opsForStream().size(Outbox.STREAM)).isEqualTo(1);

        tracker.down = false;
        Thread.sleep(20); // retry-after(1ms) 보다 길게
        relay.relay();

        assertThat(tracker.received).extracting(OutboxMessage::eventId).containsExactly(eventId);
        assertThat(redis.opsForStream().size(Outbox.STREAM)).isZero();
    }

    @Test
    void 계속_실패하는_이벤트는_따로_옮겨_재시도를_멈춘다() throws Exception {
        events.collect(event(EventType.CLICK, 1, 10, UUID.randomUUID(), "alpha"));

        tracker.down = true;
        for (int i = 0; i < 4; i++) {
            relay.relay();
            Thread.sleep(20);
        }

        assertThat(redis.opsForStream().size(Outbox.STREAM)).isZero();
        assertThat(redis.opsForStream().size(Outbox.DEAD)).isEqualTo(1);
    }

    @Test
    void 일_배치를_두_번_돌려도_같고_리포트에서_겹치거나_빠지는_시간이_없다() throws Exception {
        clock.set("2026-03-09T23:59:59");
        events.collect(event(EventType.CLICK, 1, 10, UUID.randomUUID(), null));
        clock.set("2026-03-10T00:00:00");
        events.collect(event(EventType.CLICK, 1, 10, UUID.randomUUID(), null));
        events.collect(event(EventType.IMPRESSION, 2, 10, UUID.randomUUID(), null));
        clock.set("2026-03-11T00:10:00");
        events.collect(event(EventType.CLICK, 1, 10, UUID.randomUUID(), null));

        runDailyJob();
        runDailyJob();

        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM campaign_statistics_hourly", Integer.class)).isEqualTo(3);
        mvc.perform(get("/reports/campaigns/10"))
                .andExpect(jsonPath("$", hasSize(3)))
                .andExpect(jsonPath("$[0].data_at").value("2026-03-09T23:00:00+09:00")) // MySQL
                .andExpect(jsonPath("$[0].click_count").value(1))
                .andExpect(jsonPath("$[1].data_at").value("2026-03-10T00:00:00+09:00")) // Redis
                .andExpect(jsonPath("$[1].click_count").value(1))
                .andExpect(jsonPath("$[1].impression_count").value(1))
                .andExpect(jsonPath("$[2].data_at").value("2026-03-11T00:00:00+09:00"))
                .andExpect(jsonPath("$[2].click_count").value(1));
        mvc.perform(get("/reports/apps/1")).andExpect(jsonPath("$", hasSize(3)));
    }

    @Test
    void 수집_API_는_잘못된_요청을_400_으로_거절한다() throws Exception {
        var ok = "/events/click?app_id=1&campaign_id=10&user_id=" + UUID.randomUUID();
        mvc.perform(get(ok)).andExpect(status().isOk()).andExpect(jsonPath("$.result").value("success"));

        mvc.perform(get("/events/click?app_id=1&campaign_id=10")).andExpect(status().isBadRequest());
        mvc.perform(get("/events/click?app_id=a&campaign_id=10&user_id=" + UUID.randomUUID()))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/events/click?app_id=0&campaign_id=10&user_id=" + UUID.randomUUID()))
                .andExpect(status().isBadRequest());
        mvc.perform(get(ok + "&tracker_name=unknown")).andExpect(status().isBadRequest());

        mvc.perform(get("/reports/campaigns/10")).andExpect(jsonPath("$[0].click_count").value(1));
    }

    private void runDailyJob() {
        scheduledTasks.getScheduledTasks().stream()
                .filter(t -> t.toString().contains("DailyStatisticsJob"))
                .findFirst().orElseThrow()
                .getTask().getRunnable().run();
    }

    private static AdEvent event(EventType type, int appId, int campaignId, UUID eventId, String tracker) {
        return new AdEvent(type, appId, campaignId, UUID.randomUUID(), eventId, tracker);
    }
}
