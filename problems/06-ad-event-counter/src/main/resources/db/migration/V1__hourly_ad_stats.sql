-- hour_at 은 한국 시간 기준 정시
CREATE TABLE hourly_ad_stats (
    campaign_id      INT         NOT NULL,
    app_id           INT         NOT NULL,
    hour_at          DATETIME    NOT NULL,
    impressions BIGINT      NOT NULL,
    clicks      BIGINT      NOT NULL,
    updated_at       DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (campaign_id, hour_at, app_id),
    KEY idx_app_hour_at (app_id, hour_at)
);
