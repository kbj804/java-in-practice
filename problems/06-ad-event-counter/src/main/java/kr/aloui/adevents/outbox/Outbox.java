package kr.aloui.adevents.outbox;

import java.util.List;
import java.util.UUID;
import kr.aloui.adevents.AdEventsProperties;
import org.springframework.data.domain.Range;
import org.springframework.data.redis.RedisSystemException;
import org.springframework.data.redis.connection.RedisStreamCommands.TrimOptions;
import org.springframework.data.redis.connection.RedisStreamCommands.XAddOptions;
import org.springframework.data.redis.connection.stream.Consumer;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.data.redis.connection.stream.PendingMessage;
import org.springframework.data.redis.connection.stream.ReadOffset;
import org.springframework.data.redis.connection.stream.RecordId;
import org.springframework.data.redis.connection.stream.StreamOffset;
import org.springframework.data.redis.connection.stream.StreamReadOptions;
import org.springframework.data.redis.core.StreamOperations;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Repository;

/** Redis Stream 으로 만든 outbox. 넣는 일은 record_event.lua 가 하고, 여기서는 꺼내고 지운다. */
@Repository
public class Outbox {

    public static final String STREAM = "outbox:events";
    public static final String DROPPED = "outbox:dropped";
    public static final String DEAD = "outbox:dead";

    private static final String GROUP = "relay";
    private static final long DEAD_MAX_LENGTH = 100_000;

    private final StringRedisTemplate redis;
    private final StreamOperations<String, String, String> stream;
    private final AdEventsProperties.Outbox properties;
    private final String consumer = UUID.randomUUID().toString();

    Outbox(StringRedisTemplate redis, AdEventsProperties properties) {
        this.redis = redis;
        this.stream = redis.opsForStream();
        this.properties = properties.outbox();
    }

    void createGroupIfMissing() {
        try {
            stream.createGroup(STREAM, ReadOffset.from("0"), GROUP);
        } catch (RedisSystemException e) {
            if (e.getCause() == null || !String.valueOf(e.getCause().getMessage()).contains("BUSYGROUP")) {
                throw e;
            }
        }
    }

    /** 아직 아무도 읽지 않은 메시지. 여러 서버가 읽어도 겹치지 않는다. */
    @SuppressWarnings("unchecked") // StreamOffset 을 가변 인자로 넘길 때 나는 경고
    List<MapRecord<String, String, String>> readNew() {
        return stream.read(
                Consumer.from(GROUP, consumer),
                StreamReadOptions.empty().count(properties.batchSize()),
                StreamOffset.create(STREAM, ReadOffset.lastConsumed()));
    }

    /** 읽어 간 서버가 죽었거나 전송에 실패해 retryAfter 넘게 남아 있는 메시지를 넘겨받는다. */
    List<MapRecord<String, String, String>> claimStale() {
        var stale = stream.pending(STREAM, GROUP, Range.unbounded(), properties.batchSize(), properties.retryAfter())
                .stream().toList();
        var exhausted = stale.stream().filter(this::exhausted).map(PendingMessage::getId).toList();
        claim(exhausted).forEach(this::bury);
        return claim(stale.stream().filter(m -> !exhausted(m)).map(PendingMessage::getId).toList());
    }

    /** 보낸 메시지는 지워야 XLEN 으로 재는 상한이 "아직 못 보낸 건수"를 뜻한다. */
    void complete(RecordId id) {
        stream.acknowledge(STREAM, GROUP, id);
        stream.delete(STREAM, id);
    }

    private boolean exhausted(PendingMessage message) {
        return message.getTotalDeliveryCount() >= properties.maxAttempts();
    }

    private List<MapRecord<String, String, String>> claim(List<RecordId> ids) {
        if (ids.isEmpty()) {
            return List.of();
        }
        // 그 사이 다른 서버가 먼저 가져갔으면 유휴 시간이 짧아져 여기서는 빠진다
        return stream.claim(STREAM, GROUP, consumer, properties.retryAfter(), ids.toArray(RecordId[]::new));
    }

    private void bury(MapRecord<String, String, String> message) {
        stream.add(DEAD, message.getValue(), XAddOptions.trim(TrimOptions.maxLen(DEAD_MAX_LENGTH).approximate()));
        complete(message.getId());
    }
}
