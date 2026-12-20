package kr.aloui.adevents.outbox;

import java.util.List;
import java.util.concurrent.Executors;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.connection.stream.MapRecord;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

/** outbox 의 메시지를 외부로 보낸다. 최소 한 번 전송이라 같은 메시지가 두 번 나갈 수 있다. */
@Component
public class OutboxRelay {

    private static final Logger log = LoggerFactory.getLogger(OutboxRelay.class);

    private final Outbox outbox;
    private final TrackerClient client;
    private final JsonMapper json;

    OutboxRelay(Outbox outbox, TrackerClient client, JsonMapper json) {
        this.outbox = outbox;
        this.client = client;
        this.json = json;
    }

    /** 새 메시지가 없을 때까지 보낸다. */
    public void relay() {
        outbox.createGroupIfMissing();
        sendAll(outbox.claimStale());
        for (var batch = outbox.readNew(); !batch.isEmpty(); batch = outbox.readNew()) {
            sendAll(batch);
        }
    }

    private void sendAll(List<MapRecord<String, String, String>> batch) {
        // close() 가 모든 전송이 끝날 때까지 기다린다
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            batch.forEach(message -> executor.execute(() -> send(message)));
        }
    }

    private void send(MapRecord<String, String, String> message) {
        try {
            client.send(json.readValue(message.getValue().get("e"), OutboxMessage.class));
            outbox.complete(message.getId());
        } catch (RuntimeException e) {
            // 지우지 않고 남겨 두면 retryAfter 뒤에 다시 보낸다
            log.warn("전송 실패, 나중에 다시 시도: id={} cause={}", message.getId(), e.toString());
        }
    }
}
