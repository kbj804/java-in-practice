package kr.aloui.adevents.event;

import jakarta.validation.constraints.Positive;
import java.util.Map;
import java.util.UUID;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
class EventController {

    private static final Map<String, String> SUCCESS = Map.of("result", "success");

    private final EventService service;

    EventController(EventService service) {
        this.service = service;
    }

    @GetMapping("/events/impression")
    Map<String, String> impression(
            @RequestParam("app_id") @Positive int appId,
            @RequestParam("campaign_id") @Positive int campaignId,
            @RequestParam("user_id") UUID userId,
            @RequestParam(name = "event_id", required = false) UUID eventId,
            @RequestParam(name = "tracker_name", required = false) String tracker) {
        return collect(new AdEvent(EventType.IMPRESSION, appId, campaignId, userId, eventId, tracker));
    }

    @GetMapping("/events/click")
    Map<String, String> click(
            @RequestParam("app_id") @Positive int appId,
            @RequestParam("campaign_id") @Positive int campaignId,
            @RequestParam("user_id") UUID userId,
            @RequestParam(name = "event_id", required = false) UUID eventId,
            @RequestParam(name = "tracker_name", required = false) String tracker) {
        return collect(new AdEvent(EventType.CLICK, appId, campaignId, userId, eventId, tracker));
    }

    /** 이미 집계한 이벤트에도 성공을 돌려준다. 실패로 답하면 클라이언트가 계속 재시도한다. */
    private Map<String, String> collect(AdEvent event) {
        service.collect(event);
        return SUCCESS;
    }
}
