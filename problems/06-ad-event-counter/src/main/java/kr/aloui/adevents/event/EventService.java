package kr.aloui.adevents.event;

import java.util.UUID;
import kr.aloui.adevents.AdEventsProperties;
import kr.aloui.adevents.outbox.OutboxMessage;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

@Service
public class EventService {

    private final EventCounter counter;
    private final AdEventsProperties properties;

    EventService(EventCounter counter, AdEventsProperties properties) {
        this.counter = counter;
        this.properties = properties;
    }

    /** @return 새로 집계했으면 true, 이미 집계한 이벤트면 false */
    public boolean collect(AdEvent event) {
        return counter.record(event, toOutboxMessage(event));
    }

    private OutboxMessage toOutboxMessage(AdEvent event) {
        if (event.tracker() == null || event.tracker().isEmpty()) {
            return null;
        }
        var tracker = properties.trackers().get(event.tracker());
        if (tracker == null) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "unknown tracker_name");
        }
        if (!tracker.events().contains(event.type())) {
            return null;
        }
        // 같은 메시지가 두 번 나갈 수 있으므로, 받는 쪽이 중복을 거를 ID 는 항상 넣는다
        var eventId = event.eventId() != null ? event.eventId() : UUID.randomUUID();
        return new OutboxMessage(
                event.tracker(), event.type().code(), eventId, event.appId(), event.campaignId(), event.userId());
    }
}
