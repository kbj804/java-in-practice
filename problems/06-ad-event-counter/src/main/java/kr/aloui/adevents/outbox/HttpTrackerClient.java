package kr.aloui.adevents.outbox;

import java.net.http.HttpClient;
import java.time.Duration;
import kr.aloui.adevents.AdEventsProperties;
import org.springframework.http.MediaType;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;

@Component
class HttpTrackerClient implements TrackerClient {

    private final RestClient http;
    private final AdEventsProperties properties;

    HttpTrackerClient(AdEventsProperties properties) {
        var factory = new JdkClientHttpRequestFactory(
                HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(1)).build());
        factory.setReadTimeout(Duration.ofSeconds(2));
        this.http = RestClient.builder().requestFactory(factory).build();
        this.properties = properties;
    }

    @Override
    public void send(OutboxMessage message) {
        var tracker = properties.trackers().get(message.tracker());
        if (tracker == null) {
            throw new IllegalStateException("설정에 없는 tracker: " + message.tracker());
        }
        http.post()
                .uri(tracker.url())
                .contentType(MediaType.APPLICATION_JSON)
                .body(message)
                .retrieve() // 4xx, 5xx 면 예외
                .toBodilessEntity();
    }
}
