package kr.aloui.adevents.event;

import java.time.LocalDateTime;

/** 한 시간 동안의 합계. dataAt 은 한국 시간 기준 정시다. */
public record HourlyCount(LocalDateTime dataAt, long impressions, long clicks) {

    public HourlyCount plus(HourlyCount other) {
        return new HourlyCount(dataAt, impressions + other.impressions, clicks + other.clicks);
    }

    static HourlyCount of(LocalDateTime dataAt, String eventType, long count) {
        return EventType.IMPRESSION.code().equals(eventType)
                ? new HourlyCount(dataAt, count, 0)
                : new HourlyCount(dataAt, 0, count);
    }
}
