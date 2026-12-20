package kr.aloui.adevents.outbox;

/** 외부 파트너로 이벤트 하나를 보낸다. 실패하면 예외를 던진다. */
public interface PartnerClient {

    void send(OutboxMessage message);
}
