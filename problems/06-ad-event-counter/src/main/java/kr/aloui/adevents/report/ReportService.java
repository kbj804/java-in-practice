package kr.aloui.adevents.report;

import java.time.Clock;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.List;
import kr.aloui.adevents.event.EventCounter;
import kr.aloui.adevents.event.HourlyCount;
import org.springframework.stereotype.Service;

/** 그제까지는 MySQL, 어제와 오늘은 Redis 에서 읽는다. 어제 00시를 경계로 나눠 겹치는 시간이 없다. */
@Service
class ReportService {

    private final EventCounter counter;
    private final StatisticsRepository statistics;
    private final Clock clock;

    ReportService(EventCounter counter, StatisticsRepository statistics, Clock clock) {
        this.counter = counter;
        this.statistics = statistics;
        this.clock = clock;
    }

    List<HourlyCount> ad(int adId) {
        var today = LocalDate.now(clock);
        var yesterday = today.minusDays(1);
        var result = new ArrayList<>(statistics.adCountsBefore(adId, yesterday));
        result.addAll(counter.adCounts(adId, yesterday));
        result.addAll(counter.adCounts(adId, today));
        return result;
    }

    List<HourlyCount> placement(int placementId) {
        var today = LocalDate.now(clock);
        var yesterday = today.minusDays(1);
        var result = new ArrayList<>(statistics.placementCountsBefore(placementId, yesterday));
        result.addAll(counter.placementCounts(placementId, yesterday));
        result.addAll(counter.placementCounts(placementId, today));
        return result;
    }
}
