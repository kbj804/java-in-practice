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
                INSERT INTO campaign_statistics_hourly (campaign_id, app_id, data_at, impression_count, click_count)
                VALUES (?, ?, ?, ?, ?) AS new
                ON DUPLICATE KEY UPDATE
                    impression_count = GREATEST(campaign_statistics_hourly.impression_count, new.impression_count),
                    click_count = GREATEST(campaign_statistics_hourly.click_count, new.click_count)
                """, rows, 500, (ps, row) -> {
            ps.setInt(1, row.campaignId());
            ps.setInt(2, row.appId());
            ps.setObject(3, row.count().dataAt());
            ps.setLong(4, row.count().impressions());
            ps.setLong(5, row.count().clicks());
        });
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
                SELECT data_at, SUM(impression_count) AS impressions, SUM(click_count) AS clicks
                FROM campaign_statistics_hourly
                WHERE %s = :id AND data_at < :before
                GROUP BY data_at
                ORDER BY data_at
                """.formatted(column))
                .param("id", id)
                .param("before", date.atStartOfDay())
                .query((rs, n) -> new HourlyCount(
                        rs.getObject("data_at", LocalDateTime.class), rs.getLong("impressions"), rs.getLong("clicks")))
                .list();
    }
}
