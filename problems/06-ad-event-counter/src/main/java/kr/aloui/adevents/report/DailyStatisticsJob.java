package kr.aloui.adevents.report;

import java.time.Clock;
import java.time.LocalDate;
import java.util.ArrayList;
import kr.aloui.adevents.event.EventCounter;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/** Redis 의 지난 날짜 합계를 MySQL 로 옮긴다. 여러 서버가 같이 돌거나 다시 돌려도 결과가 같다. */
@Component
class DailyStatisticsJob {

    /** 하루 이틀 실패해도 다음 실행이 채우도록 최근 며칠을 함께 옮긴다. */
    private static final int DAYS = 3;

    private final EventCounter counter;
    private final StatisticsRepository statistics;
    private final Clock clock;

    DailyStatisticsJob(EventCounter counter, StatisticsRepository statistics, Clock clock) {
        this.counter = counter;
        this.statistics = statistics;
        this.clock = clock;
    }

    @Scheduled(cron = "0 10 0 * * *", zone = "Asia/Seoul")
    void run() {
        var today = LocalDate.now(clock);
        for (int i = DAYS; i >= 1; i--) {
            store(today.minusDays(i));
        }
    }

    private void store(LocalDate date) {
        for (int campaignId : counter.campaignIds(date)) {
            var rows = new ArrayList<StatisticsRepository.Row>();
            counter.countsByApp(campaignId, date).forEach((appId, counts) ->
                    counts.forEach(count -> rows.add(new StatisticsRepository.Row(campaignId, appId, count))));
            statistics.upsert(rows);
        }
    }
}
