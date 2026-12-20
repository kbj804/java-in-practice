package kr.aloui.adevents.report;

import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.validation.constraints.Positive;
import java.time.Clock;
import java.time.OffsetDateTime;
import java.util.List;
import kr.aloui.adevents.event.HourlyCount;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
class ReportController {

    record CampaignReport(
            @JsonProperty("campaign_id") int campaignId,
            @JsonProperty("data_at") OffsetDateTime dataAt,
            @JsonProperty("impression_count") long impressionCount,
            @JsonProperty("click_count") long clickCount) {}

    record AppReport(
            @JsonProperty("app_id") int appId,
            @JsonProperty("data_at") OffsetDateTime dataAt,
            @JsonProperty("impression_count") long impressionCount,
            @JsonProperty("click_count") long clickCount) {}

    private final ReportService service;
    private final Clock clock;

    ReportController(ReportService service, Clock clock) {
        this.service = service;
        this.clock = clock;
    }

    @GetMapping("/reports/campaigns/{campaignId}")
    List<CampaignReport> campaign(@PathVariable @Positive int campaignId) {
        return service.campaign(campaignId).stream()
                .map(c -> new CampaignReport(campaignId, dataAt(c), c.impressions(), c.clicks()))
                .toList();
    }

    @GetMapping("/reports/apps/{appId}")
    List<AppReport> app(@PathVariable @Positive int appId) {
        return service.app(appId).stream()
                .map(c -> new AppReport(appId, dataAt(c), c.impressions(), c.clicks()))
                .toList();
    }

    private OffsetDateTime dataAt(HourlyCount count) {
        return count.dataAt().atZone(clock.getZone()).toOffsetDateTime();
    }
}
