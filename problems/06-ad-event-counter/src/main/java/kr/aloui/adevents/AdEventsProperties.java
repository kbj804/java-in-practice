package kr.aloui.adevents;

import java.net.URI;
import java.time.Duration;
import java.util.Map;
import java.util.Set;
import kr.aloui.adevents.event.EventType;
import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("ad-events")
public record AdEventsProperties(Duration dedupTtl, Outbox outbox, Map<String, Partner> partners) {

    public record Outbox(boolean enabled, long maxLength, int batchSize, Duration retryAfter, int maxAttempts) {}

    public record Partner(URI url, Set<EventType> events) {}
}
