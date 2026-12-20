-- data_at 은 한국 시간 기준 정시
CREATE TABLE campaign_statistics_hourly (
    campaign_id      INT         NOT NULL,
    app_id           INT         NOT NULL,
    data_at          DATETIME    NOT NULL,
    impression_count BIGINT      NOT NULL,
    click_count      BIGINT      NOT NULL,
    updated_at       DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    PRIMARY KEY (campaign_id, data_at, app_id),
    KEY idx_app_data_at (app_id, data_at)
);
