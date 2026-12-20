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
            @JsonProperty("hour_at") OffsetDateTime hourAt,
            @JsonProperty("impressions") long impressions,
            @JsonProperty("clicks") long clicks) {}

    record AppReport(
            @JsonProperty("app_id") int appId,
            @JsonProperty("hour_at") OffsetDateTime hourAt,
            @JsonProperty("impressions") long impressions,
            @JsonProperty("clicks") long clicks) {}

    private final ReportService service;
    private final Clock clock;

    ReportController(ReportService service, Clock clock) {
        this.service = service;
        this.clock = clock;
    }

    @GetMapping("/reports/campaigns/{campaignId}")
    List<CampaignReport> campaign(@PathVariable @Positive int campaignId) {
        return service.campaign(campaignId).stream()
                .map(c -> new CampaignReport(campaignId, hourAt(c), c.impressions(), c.clicks()))
                .toList();
    }

    @GetMapping("/reports/apps/{appId}")
    List<AppReport> app(@PathVariable @Positive int appId) {
        return service.app(appId).stream()
                .map(c -> new AppReport(appId, hourAt(c), c.impressions(), c.clicks()))
                .toList();
    }

    private OffsetDateTime hourAt(HourlyCount count) {
        return count.hourAt().atZone(clock.getZone()).toOffsetDateTime();
    }
}
