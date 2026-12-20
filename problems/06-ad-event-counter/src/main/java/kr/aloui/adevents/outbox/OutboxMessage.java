package kr.aloui.adevents.outbox;

import java.util.UUID;

/** outbox 에 JSON 으로 저장하고, 외부 측정 서비스에도 같은 모양으로 보낸다. */
public record OutboxMessage(String tracker, String type, UUID eventId, int appId, int campaignId, UUID userId) {}
