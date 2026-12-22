package com.lucasserafin94.iptvburo.desktop.data

import com.lucasserafin94.iptvburo.desktop.model.XtreamCatalogPage
import com.lucasserafin94.iptvburo.desktop.model.XtreamPlaybackTarget
import com.lucasserafin94.iptvburo.desktop.model.XtreamSessionSummary
import com.lucasserafin94.iptvburo.desktop.security.XtreamLoginInput
import com.lucasserafin94.iptvburo.domain.model.ContentIdentity
import com.lucasserafin94.iptvburo.domain.model.LibraryCandidate
import com.lucasserafin94.iptvburo.domain.model.MergedSources
import com.lucasserafin94.iptvburo.domain.model.shelfDeduplicationKey
import com.lucasserafin94.iptvburo.domain.model.shelfYear
import com.lucasserafin94.iptvburo.xtream.XtreamAccount
import com.lucasserafin94.iptvburo.xtream.XtreamCatalogItem
import com.lucasserafin94.iptvburo.xtream.XtreamCategory
import com.lucasserafin94.iptvburo.xtream.XtreamContentType
import com.lucasserafin94.iptvburo.xtream.XtreamMovieDetails
import com.lucasserafin94.iptvburo.xtream.XtreamSeriesDetails
import com.lucasserafin94.iptvburo.xtream.XtreamShortEpg
import java.net.URI

/**
 * Several subscriptions browsed as one catalogue.
 *
 * Somebody who buys a second list to fill the gaps in the first ends up switching between them to
 * find which has the film they want. With this on, both arrive as one library: everything from
 * both, each title once, the biggest list leading.
 *
 * ## Why a separate repository rather than a flag on the existing one
 *
 * [SessionXtreamRepository] is built around exactly one credential vault and one set of catalogues,
 * and it is right that it is: that single-session shape is what keeps a password from outliving the
 * subscription it belongs to. Teaching it to hold ten would mean threading a source id through
 * every one of its methods and every one of its locks.
 *
 * So this holds several of them instead, and merges what they return. Each delegate stays exactly
 * as careful with its own credentials as it was alone.
 *
 * ## What a dead subscription does
 *
 * Nothing, to the others. A list whose server is unreachable is recorded in [failedSources] and the
 * rest still load — one dead list blanking a working library would be far worse than the problem
 * this solves.
 */
class MergedCatalogueRepository(
    /**
     * Builds a repository for one subscription.
     *
     * Injected so a test can supply fakes: what is worth exercising here is the merging and the
     * paging over it, not a second copy of what the session repository already proves.
     */
    private val newDelegate: () -> CatalogueRepository = { SessionXtreamRepository() },
) : CatalogueRepository {
    /** One subscription, its delegate, and whether it is currently usable. */
    private class Member(
        val sourceId: String,
        /**
         * Mutable because a subscription connected through the login form joins before the library
         * entry that names it exists, and is renamed once that name is known.
         */
        var label: String,
        val repository: CatalogueRepository,
        var failure: String? = null,
    )

    private val lock = Any()
    private val members = mutableListOf<Member>()

    /**
     * Everything a merged view depends on.
     *
     * The merged result is only reusable for the exact filter that produced it, and the set of
     * working subscriptions belongs in here too: a list that drops out mid-session changes what the
     * merge should contain, and serving the old answer would show titles that can no longer play.
     */
    private data class MergeSignature(
        val contentType: XtreamContentType,
        val categoryId: String?,
        val query: String,
        val releaseYear: Int?,
        val minimumRating: Double?,
        val allowedIdentities: Set<ContentIdentity>?,
        val kidsMode: Boolean,
        val lockedCategoryIds: Set<String>,
        val collapseDuplicates: Boolean,
        val allowedLocalIds: Set<String>?,
        val sourceIds: List<String>,
    )

    /** The merged view for the filter currently being browsed. Guarded by [lock]. */
    private val mergeCache = LinkedHashMap<MergeSignature, MergedSources.Merged<XtreamCatalogItem>>()

    /**
     * Every matching row from one subscription, however many there are.
     *
     * Read in blocks because the session repository refuses a page above two hundred rows — asking
     * for more threw, and the failure was swallowed, so every source contributed nothing and the
     * home came up empty. There is no cap on the total: a cap here is what made two lists show
     * fewer films than one.
     */
    private fun readEverything(
        member: Member,
        contentType: XtreamContentType,
        categoryId: String?,
        query: String,
        releaseYear: Int?,
        minimumRating: Double?,
        allowedIdentities: Set<ContentIdentity>?,
        kidsMode: Boolean,
        lockedCategoryIds: Set<String>,
        collapseDuplicates: Boolean,
        allowedLocalIds: Set<String>?,
        /** What is left of the shared budget, so several lists cannot each fill the heap. */
        limit: Int = MERGE_ITEMS_PER_SOURCE,
    ): List<XtreamCatalogItem> {
        val ceiling = minOf(limit, MERGE_ITEMS_PER_SOURCE)
        val all = mutableListOf<XtreamCatalogItem>()
        var block = 0
        while (true) {
            val page =
                runCatching {
                    member.repository.page(
                        contentType, categoryId, query, requestedPage = block,
                        pageSize = MERGE_BLOCK_SIZE, releaseYear = releaseYear,
                        minimumRating = minimumRating, allowedIdentities = allowedIdentities,
                        kidsMode = kidsMode, lockedCategoryIds = lockedCategoryIds,
                        collapseDuplicates = collapseDuplicates,
                        allowedLocalIds = allowedLocalIds,
                    ).items
                }.getOrDefault(emptyList())
            if (page.isEmpty()) break
            all += page
            block += 1
            // A delegate that answered the same rows forever would spin here. Nothing does, but a
            // loop with no exit at all is a hang rather than a bug, and this catalogue is large
            // enough that a hang would look like the app dying rather than misbehaving.
            // Bounded so the merged view fits the heap. A delegate that answered the same rows
            // forever would also spin here without it.
            if (all.size >= ceiling) break
        }
        return all
    }

    /**
     * The subscription every non-catalogue call goes to.
     *
     * Playback, details and the EPG are about one title, which came from one list. The catalogue is
     * the only thing that is genuinely several lists at once.
     */
    private val primary: CatalogueRepository?
        get() = synchronized(lock) { members.firstOrNull { it.failure == null }?.repository }

    /** Which lists are down, by label, for the screen to name. */
    val failedSources: List<String>
        get() = synchronized(lock) { members.filter { it.failure != null }.map { it.label } }

    /** Whether more than one subscription is actually contributing. */
    val isMerging: Boolean
        get() = synchronized(lock) { members.count { it.failure == null } > 1 }

    /**
     * Every subscription held, working or not, for the sidebar to list.
     *
     * The sidebar used to show one row for the most recent Xtream session, which with a merge open
     * meant two lists appeared as one — and the switch that turns merging on hides itself below two
     * sources, so it became unreachable exactly when it mattered. Reported as a second list that
     * vanished and no switch anywhere.
     *
     * A list of what is held, not a judgement about it: a failed list still belongs on screen, or
     * the viewer cannot tell a subscription that is down from one that was never added.
     */
    val heldSources: List<HeldSource>
        get() =
            synchronized(lock) {
                members.map { member ->
                    HeldSource(
                        sourceId = member.sourceId,
                        label = member.label,
                        isWorking = member.failure == null,
                    )
                }
            }

    /** One subscription in the merge, as the sidebar needs to show it. */
    data class HeldSource(
        val sourceId: String,
        val label: String,
        val isWorking: Boolean,
    )

    /**
     * Gives a held subscription the name the viewer knows it by.
     *
     * A subscription connected through the login form joins the merge before the library entry
     * that names it exists, so it is held under its own generated id — and the sidebar showed that
     * raw `xtream-05acb0cb…` where a name belongs.
     *
     * @return whether a subscription was actually held under [sourceId].
     */
    fun relabelSource(
        sourceId: String,
        label: String,
    ): Boolean {
        if (label.isBlank()) return false
        return synchronized(lock) {
            val member = members.firstOrNull { it.sourceId == sourceId } ?: return@synchronized false
            member.label = label
            true
        }
    }

    /**
     * Drops a subscription from the merge and closes its session.
     *
     * Forgetting a list clears its stored password, but without this the loaded catalogue stayed in
     * the merge and its row stayed in the sidebar until the app was restarted — which is the same
     * "it cannot be deleted" the viewer reported in the first place.
     *
     * @return whether a subscription was actually held under [sourceId].
     */
    fun removeSource(sourceId: String): Boolean {
        val dropped =
            synchronized(lock) {
                val member = members.firstOrNull { it.sourceId == sourceId } ?: return@synchronized null
                members.remove(member)
                member
            } ?: return false
        // Outside the lock: clearing a delegate takes its own lock and closes its client, and
        // holding both is how two threads end up waiting on each other.
        runCatching { dropped.repository.clear() }
        return true
    }

    /**
     * Adds a subscription to the merge and loads it.
     *
     * Failures are recorded rather than thrown: the viewer needs to know which of their lists is
     * down, and an exception would replace that with a failure of the whole load.
     *
     * @return the label of the source, or null when the cap is already reached.
     */
    fun addSource(
        sourceId: String,
        label: String,
        input: XtreamLoginInput,
    ): String? {
        val alreadyFull =
            synchronized(lock) { members.size >= MergedSources.MAXIMUM_SOURCES }
        if (alreadyFull) {
            input.clear()
            return null
        }

        val repository = newDelegate()
        val member = Member(sourceId = sourceId, label = label, repository = repository)
        val failure =
            runCatching { repository.authenticateAndLoadInitial(input) }
                .exceptionOrNull()
                ?.let { error -> error::class.simpleName ?: "failed" }
        member.failure = failure
        synchronized(lock) { members += member }
        return label
    }

    /**
     * Loads one content type from every subscription.
     *
     * Sequential rather than parallel: each delegate holds its own lock and its own HTTP client,
     * and ten catalogues fetched at once against a modest connection is how a load turns into a
     * timeout. The screen shows progress meanwhile.
     */
    override fun loadCatalog(
        contentType: XtreamContentType,
        forceRefresh: Boolean,
        onProgress: CatalogLoadListener?,
    ): XtreamSessionSummary {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        working.forEach { member ->
            runCatching { member.repository.loadCatalog(contentType, forceRefresh, onProgress) }
                .onFailure { error ->
                    // Recorded and skipped. The catalogue this list would have contributed is
                    // simply missing; everything else still loads.
                    synchronized(lock) {
                        member.failure = error::class.simpleName ?: "failed"
                    }
                }
        }
        // A reload replaces what the merge was built from, and the signature cannot see that: the
        // filter and the subscriptions are unchanged, only their contents. Dropped here so a
        // refresh actually shows the new catalogue.
        synchronized(lock) { mergeCache.clear() }
        // Every list failing is a state to report, not to throw on.
        //
        // Thrown, it broke the whole home — the screen that has nothing to do with any one
        // subscription — and the viewer got an error card instead of the connect screen. Seen on a
        // real install whose stored credentials had gone: eight lists registered, none openable,
        // and "BURO home FAILED: IllegalStateException" in the log.
        //
        // An empty summary is what the screens above already know how to read: it is the same
        // shape they see before anything has been connected at all.
        return summary()
            ?: XtreamSessionSummary(
                sourceId = "",
                account =
                    XtreamAccount(
                        authenticated = false,
                        status = null,
                        isTrial = null,
                        activeConnections = null,
                        maximumConnections = null,
                        allowedOutputFormats = emptySet(),
                    ),
                loadedItemCount = 0,
                loadedContentTypes = emptySet(),
            )
    }

    /**
     * A page of the merged catalogue.
     *
     * Merging happens before paging, which is the whole difficulty: page three of a merged
     * catalogue is not page three of any one subscription. So each source is asked for everything
     * matching, the results are merged, and the page is cut from that.
     *
     * That is affordable because each delegate already filters in its own compact arena and only
     * builds objects for rows that match — the expensive part was never the paging.
     */
    override fun page(
        contentType: XtreamContentType,
        categoryId: String?,
        query: String,
        requestedPage: Int,
        pageSize: Int,
        releaseYear: Int?,
        minimumRating: Double?,
        allowedIdentities: Set<ContentIdentity>?,
        kidsMode: Boolean,
        lockedCategoryIds: Set<String>,
        collapseDuplicates: Boolean,
        allowedLocalIds: Set<String>?,
    ): XtreamCatalogPage {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        if (working.size <= 1) {
            // One subscription merges to itself, so the whole pass is skipped: walking a catalogue
            // to merge it with nothing is a visible pause for no result.
            val single = working.firstOrNull()?.repository
                ?: return XtreamCatalogPage(emptyList(), requestedPage, pageSize, 0)
            return single.page(
                contentType, categoryId, query, requestedPage, pageSize, releaseYear,
                minimumRating, allowedIdentities, kidsMode, lockedCategoryIds,
                collapseDuplicates, allowedLocalIds,
            )
        }

        // Built once per filter and kept, rather than rebuilt on every page turn.
        //
        // Merging has to see each list whole before it can say what page three contains, and that
        // read is the expensive part. Doing it per page meant turning a page re-read every
        // subscription end to end; bounding it instead — the old five-thousand-row cap — meant two
        // lists together showed fewer films than either alone, which is what was reported.
        //
        // So: read everything once, remember it against the filter that produced it, and serve
        // every page of that filter from the result.
        val signature =
            MergeSignature(
                contentType, categoryId, query.trim(), releaseYear, minimumRating,
                allowedIdentities, kidsMode, lockedCategoryIds, collapseDuplicates,
                allowedLocalIds, working.map { it.sourceId },
            )
        val cached = synchronized(lock) { mergeCache[signature] }
        val merged =
            cached ?: run {
                // Released before the replacement is built, not after.
                //
                // Both would otherwise be alive at once, which doubles the heaviest thing this
                // repository holds at the exact moment it is building another one.
                synchronized(lock) { mergeCache.clear() }
                // A running budget across the subscriptions, not just within each.
                //
                // What occupies the heap is every built item from every list at once, and the app
                // runs in 768 MB: nine lists and an unfiltered Films tab killed the process with
                // nothing written to the log.
                var budget = MERGE_ITEMS_TOTAL
                // Largest first, so the budget goes to the list that leads the merge.
                //
                // Spent in membership order, a small subscription read first could take the budget
                // and leave the biggest list truncated — the opposite of the rule this feature is
                // built on. The delegate's own count is used, which costs nothing to ask.
                val contributions =
                    working
                        .sortedByDescending { member ->
                            runCatching { member.repository.summary()?.loadedItemCount }.getOrNull() ?: 0
                        }
                        .map { member ->
                            val items =
                                if (budget <= 0) {
                                    emptyList()
                                } else {
                                    readEverything(
                                        member, contentType, categoryId, query, releaseYear,
                                        minimumRating, allowedIdentities, kidsMode,
                                        lockedCategoryIds, collapseDuplicates, allowedLocalIds,
                                        limit = budget,
                                    )
                                }
                            budget -= items.size
                            MergedSources.Contribution(
                                sourceId = member.sourceId,
                                label = member.label,
                                items = items,
                            )
                        }
                val result =
                    mergeByTitle(contributions)
                synchronized(lock) {
                    // One filter at a time. Somebody browsing moves between a handful of views and
                    // comes back to them, but every remembered merge is a list of every matching
                    // title across every subscription — keeping several is how a catalogue ends up
                    // held in memory more than once.
                    if (mergeCache.size >= MERGE_CACHE_ENTRIES) mergeCache.clear()
                    mergeCache[signature] = result
                }
                result
            }
        val start = (requestedPage * pageSize).coerceAtLeast(0)
        val slice = merged.items.drop(start).take(pageSize)
        return XtreamCatalogPage(
            items = slice,
            pageIndex = requestedPage,
            pageSize = pageSize,
            // What was actually merged, which is bounded by the scan above.
            //
            // This is the honest number and it has to be: callers turn it into a page count and
            // then ask for one of those pages. Reporting the catalogue's true size while only the
            // first few thousand rows can be served hands back a page index with nothing behind it
            // — which is exactly how the home came up empty with two lists loaded.
            totalMatches = merged.items.size,
        )
    }

    /**
     * Searched across every subscription, merged the same way.
     *
     * A search that only reached one list would be the sharpest form of the original problem: the
     * viewer typing a name and being told it is not there when they own it.
     */
    override fun search(
        query: String,
        limit: Int,
        kidsMode: Boolean,
        lockedCategoryIdsByContentType: Map<XtreamContentType, Set<String>>,
    ): List<XtreamCatalogItem> {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        if (working.size <= 1) {
            return working
                .firstOrNull()
                ?.repository
                ?.search(query, limit, kidsMode, lockedCategoryIdsByContentType)
                .orEmpty()
        }

        val contributions =
            working.map { member ->
                MergedSources.Contribution(
                    sourceId = member.sourceId,
                    label = member.label,
                    items =
                        runCatching {
                            member.repository.search(query, limit, kidsMode, lockedCategoryIdsByContentType)
                        }.getOrDefault(emptyList()),
                )
            }
        return mergeByTitle(contributions)
            .items
            .take(limit)
    }

    /** One card per title. A film and a series of the same name are two titles. */
    private fun mergeByTitle(
        contributions: List<MergedSources.Contribution<XtreamCatalogItem>>,
    ): MergedSources.Merged<XtreamCatalogItem> =
        MergedSources.merge(contributions, year = { item -> item.name.shelfYear(item.year) }) { item ->
            val key = item.name.shelfDeduplicationKey(item.year)
            if (key.isEmpty()) key else "${item.contentType}:$key"
        }

    /** Categories from every subscription, one entry per name. */
    override fun categories(contentType: XtreamContentType): List<XtreamCategory> {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        if (working.size <= 1) return working.firstOrNull()?.repository?.categories(contentType).orEmpty()

        // By name, not by provider id: two subscriptions both carrying "Filmes | Ação" number that
        // category differently, and showing it twice would be the duplication this exists to stop.
        val seen = mutableSetOf<String>()
        return working.flatMap { member ->
            runCatching { member.repository.categories(contentType) }.getOrDefault(emptyList())
        }.filter { category -> seen.add(category.name.trim().lowercase()) }
    }

    /**
     * The first subscription that holds this title.
     *
     * Asked of each in turn rather than of the primary alone: a title contributed by the second
     * list is not in the first, and looking only there would fail to open something the grid had
     * just shown.
     */
    override fun itemByProviderId(
        contentType: XtreamContentType,
        providerId: String,
    ): XtreamCatalogItem? =
        eachWorking { it.itemByProviderId(contentType, providerId) }

    override fun itemByContentKey(
        contentType: XtreamContentType,
        contentKey: String,
    ): XtreamCatalogItem? = eachWorking { it.itemByContentKey(contentType, contentKey) }

    override fun findByTitles(
        normalisedTitles: Set<String>,
        limit: Int,
        kidsMode: Boolean,
        lockedCategoryIdsByContentType: Map<XtreamContentType, Set<String>>,
    ): List<XtreamCatalogItem> {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        val contributions =
            working.map { member ->
                MergedSources.Contribution(
                    sourceId = member.sourceId,
                    label = member.label,
                    items =
                        runCatching {
                            member.repository.findByTitles(
                                normalisedTitles,
                                limit,
                                kidsMode,
                                lockedCategoryIdsByContentType,
                            )
                        }.getOrDefault(emptyList()),
                )
            }
        return mergeByTitle(contributions)
            .items
            .take(limit)
    }

    override fun releasesForYear(
        type: XtreamContentType,
        year: Int,
        limit: Int,
        kidsMode: Boolean,
        lockedCategoryIds: Set<String>,
        rotation: Int,
    ): List<XtreamCatalogItem> {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        val contributions =
            working.map { member ->
                MergedSources.Contribution(
                    sourceId = member.sourceId,
                    label = member.label,
                    items =
                        runCatching {
                            member.repository.releasesForYear(
                                type, year, limit, kidsMode, lockedCategoryIds, rotation,
                            )
                        }.getOrDefault(emptyList()),
                )
            }
        return mergeByTitle(contributions)
            .items
            .take(limit)
    }

    override fun libraryMatchCandidates(
        kidsMode: Boolean,
        lockedCategoryIds: Set<String>,
        lockedCategoryIdsByContentType: Map<XtreamContentType, Set<String>>,
    ): List<LibraryCandidate> {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        return working.flatMap { member ->
            runCatching {
                member.repository.libraryMatchCandidates(
                    kidsMode, lockedCategoryIds, lockedCategoryIdsByContentType,
                )
            }.getOrDefault(emptyList())
        }
    }

    /**
     * The total across every working subscription.
     *
     * The count the header shows, so it has to be the merged one — reporting the primary's alone
     * would tell somebody with two lists that they have half of what they can see.
     */
    override fun summary(): XtreamSessionSummary? {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        val summaries = working.mapNotNull { it.repository.summary() }
        val first = summaries.firstOrNull() ?: return null
        if (summaries.size == 1) return first
        return first.copy(
            loadedItemCount = summaries.sumOf { it.loadedItemCount },
            // Loaded by every subscription, not by any of them.
            //
            // The union said a type was ready as soon as one list had it, so the caller skipped the
            // fetch and the other lists never loaded it at all — and with none of them holding
            // films, the Films tab paged over whatever they did hold and filled with live channels.
            // Reported as "clikei em filmes e abriu aovico".
            loadedContentTypes =
                summaries
                    .map { it.loadedContentTypes }
                    .reduce { shared, next -> shared intersect next },
        )
    }

    override fun placeholderArtworkUrls(): Set<String> {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        return working.flatMap { it.repository.placeholderArtworkUrls() }.toSet()
    }

    // Everything below is about one title, which came from one list, so it asks each in turn and
    // takes the first real answer. The catalogue is the only thing that is several lists at once.

    override fun authenticateAndLoadInitial(
        input: XtreamLoginInput,
        onProgress: (fraction: Float, detail: SessionXtreamRepository.XtreamLoadStage) -> Unit,
    ): XtreamSessionSummary {
        val repository = newDelegate()
        val summary = repository.authenticateAndLoadInitial(input, onProgress)
        synchronized(lock) {
            // Added, never replacing what is already loaded.
            //
            // This cleared the list first, so connecting a second subscription closed the first —
            // the viewer watched one library vanish as another arrived, which is the opposite of
            // merging and exactly what was reported. The whole point of this repository is that
            // subscriptions accumulate.
            //
            // Above the cap it is refused rather than swapped: silently dropping one of ten lists
            // to make room would be the same disappearance in a quieter form.
            if (members.size < MergedSources.MAXIMUM_SOURCES) {
                members +=
                    Member(
                        sourceId = summary.sourceId,
                        label = summary.sourceId,
                        repository = repository,
                    )
            }
        }
        return summary
    }

    override fun seriesDetails(seriesId: String): XtreamSeriesDetails =
        requireNotNull(eachWorking { runCatching { it.seriesDetails(seriesId) }.getOrNull() }) {
            "No subscription could load these series details."
        }

    override fun movieDetails(movieId: String): XtreamMovieDetails =
        requireNotNull(eachWorking { runCatching { it.movieDetails(movieId) }.getOrNull() }) {
            "No subscription could load these movie details."
        }

    override fun shortEpg(streamId: String): XtreamShortEpg =
        eachWorking { runCatching { it.shortEpg(streamId) }.getOrNull() } ?: XtreamShortEpg(programs = emptyList(), skippedProgramCount = 0)

    override fun isAllowedForBrowsing(
        item: XtreamCatalogItem,
        kidsMode: Boolean,
        lockedCategoryIds: Set<String>,
    ): Boolean = primary?.isAllowedForBrowsing(item, kidsMode, lockedCategoryIds) ?: true

    /**
     * Playback, from whichever subscription actually has the title.
     *
     * Each in turn rather than the primary alone: a title the second list contributed is not in the
     * first, and building an address there would produce a stream the account cannot play.
     */
    override fun buildConfirmedPlaybackUri(target: XtreamPlaybackTarget): URI =
        requireNotNull(
            eachWorking { runCatching { it.buildConfirmedPlaybackUri(target) }.getOrNull() },
        ) { "No subscription could resolve this stream." }

    /**
     * The same title from the next subscription that has it.
     *
     * Skips [exclude] of them, so a second failure moves on again rather than offering the same
     * dead stream for ever. Null once every list has been tried, which is the point at which the
     * viewer genuinely has to be told.
     */
    override fun buildAlternativePlaybackUri(
        target: XtreamPlaybackTarget,
        exclude: Int,
    ): URI? {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        return working
            .drop(exclude.coerceAtLeast(0))
            .firstNotNullOfOrNull { member ->
                runCatching { member.repository.buildConfirmedPlaybackUri(target) }.getOrNull()
            }
    }

    override fun measureProviderTransfer(budgetMillis: Long) =
        primary?.measureProviderTransfer(budgetMillis)

    override fun measureProviderLatency(attempts: Int) = primary?.measureProviderLatency(attempts)

    override fun clearCatalogCache() {
        eachMember { it.clearCatalogCache() }
        // Refreshing the lists is exactly the moment the remembered merge stops being true.
        synchronized(lock) { mergeCache.clear() }
    }

    override fun clearIncludingDiskCache() = eachMember { it.clearIncludingDiskCache() }

    override fun clear() {
        eachMember { it.clear() }
        synchronized(lock) {
            members.clear()
            // The remembered merge is a list of titles from subscriptions that no longer exist.
            mergeCache.clear()
        }
    }

    /** The first non-null answer from a working subscription. */
    private fun <T> eachWorking(block: (CatalogueRepository) -> T?): T? {
        val working = synchronized(lock) { members.filter { it.failure == null }.toList() }
        working.forEach { member ->
            block(member.repository)?.let { return it }
        }
        return null
    }

    private fun eachMember(block: (CatalogueRepository) -> Unit) {
        val all = synchronized(lock) { members.toList() }
        all.forEach { member -> runCatching { block(member.repository) } }
    }

    internal companion object {
        /**
         * How many merged views are remembered at once.
         *
         * One. Somebody browsing moves between a handful of views and comes back to them, but each
         * remembered merge holds every matching title across every subscription — keeping several
         * is how a catalogue ends up in memory more than once.
         */
        const val MERGE_CACHE_ENTRIES = 1

        /**
         * How many titles one subscription may contribute to a merged view.
         *
         * The app runs in a 768 MB heap, and a merged view holds a built item per title across
         * every list at once. Reading without a ceiling exhausted that: nine subscriptions and an
         * unfiltered Films tab killed the process with nothing in the log.
         *
         * Sixty thousand is well past any one real subscription — the owner's largest holds about
         * forty-two thousand — so this bounds the memory without being the old five-thousand-row
         * cap that made two lists show fewer films than either alone.
         */
        const val MERGE_ITEMS_PER_SOURCE = 45_000

        /**
         * And across all of them together, which is what actually occupies the heap.
         *
         * Sized against the 768 MB the app runs in. A built XtreamCatalogItem carries several
         * strings and a composed artwork URL — a few hundred bytes each — so eighty thousand is
         * tens of megabytes, in the same order as the columnar catalogue itself.
         *
         * The columnar store exists precisely so a whole list is not held as objects; merging is
         * the one path that has to build them to order titles across lists, and this is what keeps
         * that from becoming the process's whole heap. Reaching it costs the tail of the merged
         * order rather than a whole subscription.
         */
        const val MERGE_ITEMS_TOTAL = 80_000

        /**
         * How much of that scan is read at a time.
         *
         * The session repository refuses a page above two hundred rows, and asking for the whole
         * scan at once threw — silently, since the failure was caught — leaving every source
         * contributing nothing. This is that ceiling.
         */
        const val MERGE_BLOCK_SIZE = 200
    }
}
