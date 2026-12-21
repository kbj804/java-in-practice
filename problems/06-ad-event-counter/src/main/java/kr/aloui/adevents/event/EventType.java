package kr.aloui.adevents.event;

public enum EventType {
    IMPRESSION("impression"),
    CLICK("click");

    private final String code;

    EventType(String code) {
        this.code = code;
    }

    /** Redis 키와 외부 전송에 쓰는 이름 */
    public String code() {
        return code;
    }
}
