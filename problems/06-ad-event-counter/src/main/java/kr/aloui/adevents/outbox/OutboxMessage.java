package kr.aloui.adevents.outbox;

import java.util.UUID;

/** outbox 에 JSON 으로 저장하고, 외부 파트너에도 같은 모양으로 보낸다. */
public record OutboxMessage(String partner, String type, UUID eventId, int placementId, int adId, UUID deviceId) {}
