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

    record AdReport(
            @JsonProperty("ad_id") int adId,
            @JsonProperty("hour_at") OffsetDateTime hourAt,
            @JsonProperty("impressions") long impressions,
            @JsonProperty("clicks") long clicks) {}

    record PlacementReport(
            @JsonProperty("placement_id") int placementId,
            @JsonProperty("hour_at") OffsetDateTime hourAt,
            @JsonProperty("impressions") long impressions,
            @JsonProperty("clicks") long clicks) {}

    private final ReportService service;
    private final Clock clock;

    ReportController(ReportService service, Clock clock) {
        this.service = service;
        this.clock = clock;
    }

    @GetMapping("/reports/ads/{adId}")
    List<AdReport> ad(@PathVariable @Positive int adId) {
        return service.ad(adId).stream()
                .map(c -> new AdReport(adId, hourAt(c), c.impressions(), c.clicks()))
                .toList();
    }

    @GetMapping("/reports/placements/{placementId}")
    List<PlacementReport> placement(@PathVariable @Positive int placementId) {
        return service.placement(placementId).stream()
                .map(c -> new PlacementReport(placementId, hourAt(c), c.impressions(), c.clicks()))
                .toList();
    }

    private OffsetDateTime hourAt(HourlyCount count) {
        return count.hourAt().atZone(clock.getZone()).toOffsetDateTime();
    }
}
