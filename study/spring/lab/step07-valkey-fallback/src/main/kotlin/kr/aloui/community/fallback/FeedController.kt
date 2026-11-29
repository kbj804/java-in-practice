package kr.aloui.community.fallback

import kr.aloui.community.cache.PostSummary
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController

@RestController
class FeedController(private val feed: ResilientFeed) {
    // step06 에서 추가한 경로. step07 에서 본문(글 요약 목록)은 그대로 두고 헤더만 더했다(앞 단계 클라이언트도 그대로 읽는다).
    //  X-Feed-Source:   valkey | db | local | empty
    //  X-Feed-Degraded: true 면 지금은 덜 정확한 목록(오래된 목록이나 빈 목록). 앱은 "잠시 후 다시 불러와요"를 보여 줄 수 있다.
    @GetMapping("/regions/{regionId}/feed")
    fun feed(@PathVariable regionId: Long, @RequestParam(defaultValue = "20") limit: Int): ResponseEntity<List<PostSummary>> {
        val page = feed.latest(regionId, limit.coerceIn(1, 50))
        return ResponseEntity.ok()
            .header("X-Feed-Source", page.source.name.lowercase())
            .header("X-Feed-Degraded", page.degraded.toString())
            .body(page.items)
    }
}
