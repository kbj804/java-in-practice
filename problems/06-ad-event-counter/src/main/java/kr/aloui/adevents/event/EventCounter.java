package kr.aloui.adevents.event;

import java.time.Clock;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZonedDateTime;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.stream.Collectors;
import kr.aloui.adevents.AdEventsProperties;
import kr.aloui.adevents.outbox.Outbox;
import kr.aloui.adevents.outbox.OutboxMessage;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import org.springframework.stereotype.Repository;
import tools.jackson.databind.json.JsonMapper;

/** 최근 며칠의 시간별 합계를 Redis 에 쌓고 읽는다. */
@Repository
public class EventCounter {

    /** 집계한 날의 8일 뒤 00시에 만료한다. 일 배치가 며칠 밀려도 다시 읽을 수 있다. */
    private static final int RETENTION_DAYS = 8;

    private static final RedisScript<Long> RECORD_EVENT =
            RedisScript.of(new ClassPathResource("lua/record_event.lua"), Long.class);

    private final StringRedisTemplate redis;
    private final AdEventsProperties properties;
    private final JsonMapper json;
    private final Clock clock;

    EventCounter(StringRedisTemplate redis, AdEventsProperties properties, JsonMapper json, Clock clock) {
        this.redis = redis;
        this.properties = properties;
        this.json = json;
        this.clock = clock;
    }

    boolean record(AdEvent event, OutboxMessage message) {
        var now = ZonedDateTime.now(clock);
        var date = now.toLocalDate();
        var type = event.type().code();
        var expiresAt = date.plusDays(RETENTION_DAYS).atStartOfDay(now.getZone());

        var keys = List.of(
                "dedup:" + type + ":" + event.eventId(),
                campaignKey(event.campaignId(), date),
                appKey(event.appId(), date),
                campaignsKey(date),
                Outbox.STREAM,
                Outbox.DROPPED);
        var counted = redis.execute(
                RECORD_EVENT,
                keys,
                event.appId() + ":" + type + ":" + now.getHour(),
                type + ":" + now.getHour(),
                String.valueOf(event.campaignId()),
                String.valueOf(properties.dedupTtl().toSeconds()),
                String.valueOf(Duration.between(now, expiresAt).toSeconds()),
                event.eventId() != null ? "1" : "0",
                message != null ? json.writeValueAsString(message) : "",
                String.valueOf(properties.outbox().maxLength()));
        return counted == 1;
    }

    public Collection<HourlyCount> campaignCounts(int campaignId, LocalDate date) {
        var byHour = new TreeMap<Integer, HourlyCount>();
        countsByApp(campaignId, date).values().forEach(
                counts -> counts.forEach(c -> byHour.merge(c.dataAt().getHour(), c, HourlyCount::plus)));
        return byHour.values();
    }

    /** 일 배치가 (캠페인, 앱, 시간) 단위로 저장할 때 쓴다. */
    public Map<Integer, Collection<HourlyCount>> countsByApp(int campaignId, LocalDate date) {
        var byApp = new HashMap<Integer, Map<Integer, HourlyCount>>();
        entries(campaignKey(campaignId, date)).forEach((field, count) -> {
            var parts = field.split(":"); // app_id, event_type, hour
            add(byApp.computeIfAbsent(Integer.valueOf(parts[0]), k -> new TreeMap<>()), date, parts[1], parts[2], count);
        });
        return byApp.entrySet().stream().collect(Collectors.toMap(Map.Entry::getKey, e -> e.getValue().values()));
    }

    public Collection<HourlyCount> appCounts(int appId, LocalDate date) {
        var byHour = new TreeMap<Integer, HourlyCount>();
        entries(appKey(appId, date)).forEach((field, count) -> {
            var parts = field.split(":"); // event_type, hour
            add(byHour, date, parts[0], parts[1], count);
        });
        return byHour.values();
    }

    public Set<Integer> campaignIds(LocalDate date) {
        return redis.opsForSet().members(campaignsKey(date)).stream().map(Integer::valueOf).collect(Collectors.toSet());
    }

    private static void add(Map<Integer, HourlyCount> byHour, LocalDate date, String type, String hour, String count) {
        var h = Integer.parseInt(hour);
        byHour.merge(h, HourlyCount.of(date.atTime(h, 0), type, Long.parseLong(count)), HourlyCount::plus);
    }

    private Map<String, String> entries(String key) {
        return redis.<String, String>opsForHash().entries(key);
    }

    private static String campaignKey(int campaignId, LocalDate date) {
        return "stats:campaign:" + campaignId + ":date:" + date;
    }

    private static String appKey(int appId, LocalDate date) {
        return "stats:app:" + appId + ":date:" + date;
    }

    private static String campaignsKey(LocalDate date) {
        return "stats:campaigns:date:" + date;
    }
}
