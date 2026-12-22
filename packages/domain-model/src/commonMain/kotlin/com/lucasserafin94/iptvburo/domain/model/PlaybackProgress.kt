package com.lucasserafin94.iptvburo.domain.model

import kotlin.concurrent.Volatile
import kotlin.time.Clock

enum class PlaybackContentType {
    MOVIE,
    EPISODE,
}

data class PlaybackProgressIdentity(
    val profileId: String,
    val sourceId: String,
    val contentId: String,
    val contentType: PlaybackContentType,
    val seriesId: String? = null,
    val seasonNumber: Int? = null,
    val episodeNumber: Int? = null,
) {
    init {
        require(profileId.isNotBlank())
        require(sourceId.isNotBlank())
        require(contentId.isNotBlank())
    }
}

data class PlaybackProgress(
    val identity: PlaybackProgressIdentity,
    val positionMs: Long,
    val durationMs: Long,
    /**
     * How much has been watched, as a **fraction from 0.0 to 1.0** — not a percentage, despite the
     * name. A finished title stores exactly 1.0.
     *
     * Said explicitly because the name invites the opposite reading, and two screens divided it by
     * a hundred: the details page then reported "0% watched" on a half-watched film, and the
     * episode list showed every episode as barely started. Neither failed loudly; both simply drew
     * the wrong number.
     */
    val progressPercent: Double,
    val lastWatchedAtEpochMillis: Long,
    val completedAtEpochMillis: Long? = null,
    val updatedAtEpochMillis: Long,
    val revision: Long,
)

sealed interface ResumeDecision {
    data object StartFromBeginning : ResumeDecision

    data class ResumeFrom(val positionMs: Long, val progressPercent: Double) : ResumeDecision

    data object WatchAgain : ResumeDecision
}

object PlaybackProgressPolicy {
    const val MINIMUM_POSITION_MS = 30_000L
    const val MINIMUM_PERCENT = 0.02
    const val COMPLETED_PERCENT = 0.90
    const val COMPLETED_REMAINING_MS = 5 * 60_000L
    const val REMAINING_RULE_MINIMUM_DURATION_MS = 10 * 60_000L
    const val REMAINING_RULE_MINIMUM_PERCENT = 0.50

    /**
     * How long a finished title has to actually play before it counts as being watched again.
     *
     * Long enough that reopening one to see an ending, or scrubbing through it, leaves it finished.
     */
    const val REWATCH_PLAYED_MS = 120_000L

    fun sanitizePosition(positionMs: Long, durationMs: Long): Long =
        if (durationMs <= 0L) 0L else positionMs.coerceIn(0L, durationMs)

    fun percent(positionMs: Long, durationMs: Long): Double =
        if (durationMs <= 0L) 0.0 else sanitizePosition(positionMs, durationMs).toDouble() / durationMs

    fun isCompleted(positionMs: Long, durationMs: Long): Boolean {
        if (durationMs <= 0L) return false
        val safePosition = sanitizePosition(positionMs, durationMs)
        val remaining = durationMs - safePosition
        val watchedPercent = percent(safePosition, durationMs)
        return watchedPercent >= COMPLETED_PERCENT ||
            (durationMs >= REMAINING_RULE_MINIMUM_DURATION_MS &&
                watchedPercent >= REMAINING_RULE_MINIMUM_PERCENT &&
                remaining <= COMPLETED_REMAINING_MS)
    }

    fun isEligible(positionMs: Long, durationMs: Long, seekable: Boolean): Boolean =
        seekable && durationMs > 0L && positionMs >= MINIMUM_POSITION_MS &&
            percent(positionMs, durationMs) >= MINIMUM_PERCENT && !isCompleted(positionMs, durationMs)

    fun resumeDecision(progress: PlaybackProgress?): ResumeDecision =
        when {
            progress == null -> ResumeDecision.StartFromBeginning
            progress.completedAtEpochMillis != null -> ResumeDecision.WatchAgain
            isEligible(progress.positionMs, progress.durationMs, seekable = true) ->
                ResumeDecision.ResumeFrom(progress.positionMs, progress.progressPercent)
            else -> ResumeDecision.StartFromBeginning
        }
}

interface PlaybackProgressRepository {
    fun find(identity: PlaybackProgressIdentity): PlaybackProgress?

    fun save(progress: PlaybackProgress)

    fun remove(identity: PlaybackProgressIdentity)

    fun continueWatching(profileId: String, limit: Int = 30): List<PlaybackProgress>

    /** Most recently watched VOD, including completed titles. */
    fun history(profileId: String, limit: Int = 60): List<PlaybackProgress> =
        continueWatching(profileId, limit)
}

class GetResumeDecisionUseCase(private val repository: PlaybackProgressRepository) {
    operator fun invoke(identity: PlaybackProgressIdentity): ResumeDecision =
        PlaybackProgressPolicy.resumeDecision(repository.find(identity))
}

class SavePlaybackCheckpointUseCase(
    private val repository: PlaybackProgressRepository,
    private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
    /** The last checkpoint of a finished title, and how long it had played without a break by then. */
    private data class Rewatch(
        val identity: PlaybackProgressIdentity,
        val positionMs: Long,
        val atEpochMillis: Long,
        val playedMs: Long,
    )

    @Volatile
    private var rewatch: Rewatch? = null

    /**
     * A finished title stays finished until it has really been played again for a while.
     *
     * Without that way back, a film seen once — or skipped past its end by accident — could never
     * be resumed again.
     */
    operator fun invoke(
        identity: PlaybackProgressIdentity,
        positionMs: Long,
        durationMs: Long,
        seekable: Boolean,
    ): PlaybackProgress? {
        if (!seekable || durationMs <= 0L) return null
        val now = clock()
        val safePosition = PlaybackProgressPolicy.sanitizePosition(positionMs, durationMs)
        val existing = repository.find(identity)
        val completed = PlaybackProgressPolicy.isCompleted(safePosition, durationMs)
        if (existing?.completedAtEpochMillis != null) {
            if (completed && safePosition < existing.positionMs) return existing
            if (!completed && !hasPlayedAgain(identity, safePosition, now)) return existing
        }
        if (!completed && safePosition < PlaybackProgressPolicy.MINIMUM_POSITION_MS) return existing
        val saved = PlaybackProgress(
            identity = identity,
            positionMs = safePosition,
            durationMs = durationMs,
            progressPercent = PlaybackProgressPolicy.percent(safePosition, durationMs),
            lastWatchedAtEpochMillis = now,
            completedAtEpochMillis = if (completed) existing?.completedAtEpochMillis ?: now else null,
            updatedAtEpochMillis = now,
            revision = (existing?.revision ?: 0L) + 1L,
        )
        repository.save(saved)
        return saved
    }

    /**
     * Adds up the time between checkpoints that follow one another as playback would.
     *
     * A seek starts the count again, because the position moves by more than playing could have
     * moved it. So does a long gap: paused or closed, the clock runs on and would make room for any
     * seek that comes after.
     */
    private fun hasPlayedAgain(identity: PlaybackProgressIdentity, positionMs: Long, now: Long): Boolean {
        val last = rewatch?.takeIf { it.identity == identity }
        val elapsed = if (last == null) -1L else now - last.atEpochMillis
        val moved = if (last == null) -1L else positionMs - last.positionMs
        val played =
            if (
                last != null &&
                elapsed in 0L..LONGEST_CHECKPOINT_GAP_MS &&
                moved in 0L..elapsed * FASTEST_PLAYBACK + SEEK_TOLERANCE_MS
            ) {
                // The clock's share, not the position's, so a short skip adds no more than it took.
                last.playedMs + minOf(moved, elapsed)
            } else {
                0L
            }
        rewatch = Rewatch(identity, positionMs, now, played)
        return played >= PlaybackProgressPolicy.REWATCH_PLAYED_MS
    }

    private companion object {
        const val FASTEST_PLAYBACK = 4L
        const val SEEK_TOLERANCE_MS = 5_000L

        /** The players save every twelve seconds, so a gap well past that was not all playback. */
        const val LONGEST_CHECKPOINT_GAP_MS = 30_000L
    }
}

class MarkPlaybackCompletedUseCase(
    private val repository: PlaybackProgressRepository,
    private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) {
    operator fun invoke(identity: PlaybackProgressIdentity, durationMs: Long): PlaybackProgress? {
        if (durationMs <= 0L) return null
        val now = clock()
        val existing = repository.find(identity)
        val completed = PlaybackProgress(
            identity = identity,
            positionMs = durationMs,
            durationMs = durationMs,
            progressPercent = 1.0,
            lastWatchedAtEpochMillis = now,
            completedAtEpochMillis = existing?.completedAtEpochMillis ?: now,
            updatedAtEpochMillis = now,
            revision = (existing?.revision ?: 0L) + 1L,
        )
        repository.save(completed)
        return completed
    }
}

class ClearPlaybackProgressUseCase(private val repository: PlaybackProgressRepository) {
    operator fun invoke(identity: PlaybackProgressIdentity) = repository.remove(identity)
}

class ObserveContinueWatchingUseCase(private val repository: PlaybackProgressRepository) {
    operator fun invoke(profileId: String, limit: Int = 30): List<PlaybackProgress> =
        repository.continueWatching(profileId, limit)
            .filter { PlaybackProgressPolicy.isEligible(it.positionMs, it.durationMs, seekable = true) }
            .sortedByDescending(PlaybackProgress::lastWatchedAtEpochMillis)
            .take(limit.coerceAtLeast(0))
}
