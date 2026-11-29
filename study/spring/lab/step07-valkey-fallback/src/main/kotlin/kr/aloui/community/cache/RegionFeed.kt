package kr.aloui.community.cache

import org.springframework.stereotype.Service

/**
 * 동네 최신 글 목록: ID 목록(region:{id}:latest) + 글마다 요약(post:{id}).
 * step07: API 는 이걸 바로 부르지 않고 fallback.ResilientFeed 가 써킷브레이커로 감싸 부른다(FeedController 도 그쪽으로 옮김).
 */
@Service
class RegionFeed(private val feed: RegionFeedCache, private val posts: PostCache) {

    fun latest(regionId: Long, limit: Int = 20): List<PostSummary> =
        posts.getAll(feed.ids(regionId, limit + SPARE)).take(limit)

    /** 실험 가: 락 없이 각자 다시 만드는 목록. */
    fun latestWithoutLock(regionId: Long, limit: Int = 20): List<PostSummary> =
        posts.getAll(feed.idsWithoutLock(regionId, limit + SPARE)).take(limit)

    private companion object {
        // 목록과 요약 사이에 블라인드된 글이 걸러질 수 있어 몇 개 더 읽어 둔다
        const val SPARE = 10
    }
}
