package kr.aloui.adevents.report;

import java.time.LocalDate;
import java.time.LocalDateTime;
import java.util.List;
import kr.aloui.adevents.event.HourlyCount;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

/** 지난 날짜의 시간별 합계를 MySQL 에 저장하고 읽는다. */
@Repository
class StatisticsRepository {

    record Row(int campaignId, int appId, HourlyCount count) {}

    private final JdbcClient jdbc;
    private final JdbcTemplate jdbcTemplate;

    StatisticsRepository(JdbcClient jdbc, JdbcTemplate jdbcTemplate) {
        this.jdbc = jdbc;
        this.jdbcTemplate = jdbcTemplate;
    }

    /**
     * 더하지 않고 값을 덮어쓰므로 배치를 여러 번 돌려도 결과가 같다.
     * 합계는 늘기만 하므로 GREATEST 를 써서, Redis 가 데이터를 잃은 뒤 다시 돌려도 저장한 값이 줄지 않게 한다.
     */
    void upsert(List<Row> rows) {
        jdbcTemplate.batchUpdate("""
                INSERT INTO hourly_ad_stats (campaign_id, app_id, hour_at, impressions, clicks)
                VALUES (?, ?, ?, ?, ?) AS new
                ON DUPLICATE KEY UPDATE
                    impressions = GREATEST(hourly_ad_stats.impressions, new.impressions),
                    clicks = GREATEST(hourly_ad_stats.clicks, new.clicks)
                """, rows.stream().map(row -> new Object[] {
            row.campaignId(), row.appId(), row.count().hourAt(), row.count().impressions(), row.count().clicks()
        }).toList());
    }

    List<HourlyCount> campaignCountsBefore(int campaignId, LocalDate date) {
        return countsBefore("campaign_id", campaignId, date);
    }

    List<HourlyCount> appCountsBefore(int appId, LocalDate date) {
        return countsBefore("app_id", appId, date);
    }

    /** column 에는 위 두 메서드의 상수만 들어온다. */
    private List<HourlyCount> countsBefore(String column, int id, LocalDate date) {
        return jdbc.sql("""
                SELECT hour_at, SUM(impressions) AS impressions, SUM(clicks) AS clicks
                FROM hourly_ad_stats
                WHERE %s = :id AND hour_at < :before
                GROUP BY hour_at
                ORDER BY hour_at
                """.formatted(column))
                .param("id", id)
                .param("before", date.atStartOfDay())
                .query((rs, n) -> new HourlyCount(
                        rs.getObject("hour_at", LocalDateTime.class), rs.getLong("impressions"), rs.getLong("clicks")))
                .list();
    }
}
