package com.lucasserafin94.iptvburo.desktop.model

import com.lucasserafin94.iptvburo.domain.model.Category
import com.lucasserafin94.iptvburo.domain.model.Channel
import com.lucasserafin94.iptvburo.domain.model.Source
import com.lucasserafin94.iptvburo.playlist.M3uWarningCode
import com.lucasserafin94.iptvburo.xtream.XtreamAccount
import com.lucasserafin94.iptvburo.xtream.XtreamCatalogItem
import com.lucasserafin94.iptvburo.xtream.XtreamContentType
import com.lucasserafin94.iptvburo.xtream.XtreamEpisode
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class ImportedCatalog(
    val source: Source,
    val categories: List<Category>,
    val channels: List<Channel>,
    val warnings: List<SafeImportWarning>,
    /**
     * Where this playlist says its programme guide lives, from `url-tvg`.
     *
     * A list carries its own guide or none at all, so this travels with the catalogue rather than
     * being configured separately — the viewer should not have to find and paste an address their
     * playlist already contains.
     */
    val epgUrls: List<String> = emptyList(),
)

data class SafeImportWarning(
    val code: M3uWarningCode,
    val lineNumber: Long?,
)

enum class PlaybackReadiness {
    EXTERNAL_READY,
    EXTERNAL_MAY_MISS_HEADERS,
}

fun Channel.playbackReadiness(): PlaybackReadiness =
    if (requestHeaders.isEmpty()) {
        PlaybackReadiness.EXTERNAL_READY
    } else {
        PlaybackReadiness.EXTERNAL_MAY_MISS_HEADERS
    }

enum class DesktopSourceKind {
    LOCAL_PLAYLIST,
    XTREAM_SESSION,
}

data class DesktopSourceSummary(
    val id: String,
    val name: String,
    val itemCount: Int,
    val kind: DesktopSourceKind,
    /**
     * Whether the subscription answered.
     *
     * Only a merge can show a list that is down — browsing one at a time, a list that fails never
     * opens at all. Shown rather than hidden: the viewer asked for these lists together, and a row
     * that quietly disappeared would look like the app lost their subscription.
     *
     * True for everything else, which is the state every source was in before merging existed.
     */
    val isWorking: Boolean = true,
)

data class XtreamSessionSummary(
    val sourceId: String,
    val account: XtreamAccount,
    val loadedItemCount: Int,
    val loadedContentTypes: Set<XtreamContentType>,
)

data class XtreamCatalogPage(
    val items: List<XtreamCatalogItem>,
    val pageIndex: Int,
    val pageSize: Int,
    val totalMatches: Int,
) {
    val pageCount: Int
        get() =
            if (totalMatches == 0) {
                1
            } else {
                ((totalMatches - 1) / pageSize) + 1
            }

    val hasPrevious: Boolean
        get() = pageIndex > 0

    val hasNext: Boolean
        get() = pageIndex + 1 < pageCount

    companion object {
        fun empty(pageSize: Int = 80): XtreamCatalogPage =
            XtreamCatalogPage(
                items = emptyList(),
                pageIndex = 0,
                pageSize = pageSize,
                totalMatches = 0,
            )
    }
}

/**
 * Playback target without a URL or credentials.
 *
 * The repository turns this opaque provider identifier into a URL only after the user confirms
 * the external handoff.
 */
sealed interface XtreamPlaybackTarget {
    /**
     * Provider-independent key for the content behind this target.
     *
     * Watch progress is stored against this rather than the provider id, so replacing the playlist
     * keeps "continue watching" pointing at the same title instead of orphaning every entry.
     */
    val contentKey: String

    class CatalogItem(
        val providerId: String,
        val contentType: XtreamContentType,
        val containerExtension: String?,
        override val contentKey: String,
    ) : XtreamPlaybackTarget {
        override fun toString(): String =
            "XtreamPlaybackTarget.CatalogItem(providerId=<redacted>, contentType=$contentType)"
    }

    class Episode(
        val seriesId: String,
        val episode: XtreamEpisode,
        override val contentKey: String,
    ) : XtreamPlaybackTarget {
        override fun toString(): String = "XtreamPlaybackTarget.Episode(<redacted>)"
    }

    /**
     * A programme replayed from a channel's catch-up recorder.
     *
     * Its own target rather than a CatalogItem with extra fields, because it is a different URL
     * shape entirely — `/timeshift/…` rather than `/live/…` — and because the watch progress has to
     * be filed separately: last night's film on a channel is not the channel.
     *
     * The start stays an instant until the URL is built: the recorder is asked in the provider's
     * own local time, and only the session knows what clock the provider runs on.
     */
    class CatchUp(
        val providerId: String,
        val startEpochSeconds: Long,
        val durationMinutes: Int,
        override val contentKey: String,
    ) : XtreamPlaybackTarget {
        override fun toString(): String =
            "XtreamPlaybackTarget.CatchUp(providerId=<redacted>, minutes=$durationMinutes)"
    }
}

/** Xtream's timeshift path takes `YYYY-MM-DD:HH-MM`, and accepts nothing else. */
internal fun catchUpStart(startEpochSeconds: Long, zone: ZoneId): String =
    DateTimeFormatter.ofPattern("yyyy-MM-dd:HH-mm").format(Instant.ofEpochSecond(startEpochSeconds).atZone(zone))
