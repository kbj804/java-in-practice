package kr.aloui.adevents.event;

import java.util.UUID;

/**
 * @param eventId 클라이언트가 이벤트마다 만드는 값. 재시도해도 같아야 한다. 없으면 중복을 거를 수 없다
 * @param partner 외부 파트너 이름. 쓰지 않으면 null
 */
public record AdEvent(EventType type, int placementId, int adId, UUID deviceId, UUID eventId, String partner) {}
