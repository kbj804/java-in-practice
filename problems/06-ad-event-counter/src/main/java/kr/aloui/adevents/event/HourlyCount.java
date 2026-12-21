package kr.aloui.adevents.event;

import java.time.LocalDateTime;

/** 한 시간 동안의 합계. hourAt 은 한국 시간 기준 정시다. */
public record HourlyCount(LocalDateTime hourAt, long impressions, long clicks) {

    public HourlyCount plus(HourlyCount other) {
        return new HourlyCount(hourAt, impressions + other.impressions, clicks + other.clicks);
    }

    static HourlyCount of(LocalDateTime hourAt, String eventType, long count) {
        return EventType.IMPRESSION.code().equals(eventType)
                ? new HourlyCount(hourAt, count, 0)
                : new HourlyCount(hourAt, 0, count);
    }
}
