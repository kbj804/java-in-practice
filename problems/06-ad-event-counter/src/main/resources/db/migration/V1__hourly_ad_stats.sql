-- hour_at 은 한국 시간 기준 정시
CREATE TABLE hourly_ad_stats (
    ad_id      INT         NOT NULL,
    placement_id           INT         NOT NULL,
    hour_at          DATETIME    NOT NULL,
    impressions BIGINT      NOT NULL,
    clicks      BIGINT      NOT NULL,
    updated_at       DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (ad_id, hour_at, placement_id),
    KEY idx_app_hour_at (placement_id, hour_at)
);
