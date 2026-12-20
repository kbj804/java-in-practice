package kr.aloui.adevents.outbox;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URI;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import kr.aloui.adevents.AdEventsProperties;
import kr.aloui.adevents.event.EventType;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.web.client.RestClientException;

class HttpTrackerClientTest {

    private HttpServer server;
    private HttpTrackerClient client;
    private volatile int status = 200;
    private volatile String body;
    private volatile String contentLength;

    @BeforeEach
    void start() throws Exception {
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/", exchange -> {
            contentLength = exchange.getRequestHeaders().getFirst("Content-Length");
            body = new String(exchange.getRequestBody().readAllBytes());
            exchange.sendResponseHeaders(status, -1);
            exchange.close();
        });
        server.start();
        var url = URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/alpha");
        client = new HttpTrackerClient(new AdEventsProperties(
                null, null, Map.of("alpha", new AdEventsProperties.Tracker(url, Set.of(EventType.CLICK)))));
    }

    @AfterEach
    void stop() {
        server.stop(0);
    }

    @Test
    void 이벤트를_길이가_정해진_JSON_으로_보낸다() {
        var message = new OutboxMessage("alpha", "click", UUID.randomUUID(), 1, 10, UUID.randomUUID());

        client.send(message);

        assertThat(body).contains("\"eventId\":\"" + message.eventId() + "\"", "\"campaignId\":10");
        // chunked 로 보내면 본문을 읽지 못하는 서버가 있다
        assertThat(contentLength).isEqualTo(String.valueOf(body.length()));
    }

    @Test
    void 오류_응답은_예외로_알린다() {
        status = 500;

        assertThatThrownBy(() -> client.send(
                        new OutboxMessage("alpha", "click", UUID.randomUUID(), 1, 10, UUID.randomUUID())))
                .isInstanceOf(RestClientException.class);
    }
}
