package com.lucasserafin94.iptvburo.playback

import com.lucasserafin94.iptvburo.data.local.dao.PlaybackProgressDao
import com.lucasserafin94.iptvburo.data.local.entity.PlaybackProgressEntity
import com.lucasserafin94.iptvburo.domain.model.PlaybackContentType
import com.lucasserafin94.iptvburo.domain.model.PlaybackProgress
import com.lucasserafin94.iptvburo.domain.model.PlaybackProgressIdentity
import java.lang.reflect.Proxy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class RoomPlaybackProgressRepositoryTest {
    private var row: PlaybackProgressEntity? = null
    private val dao =
        Proxy.newProxyInstance(
            PlaybackProgressDao::class.java.classLoader,
            arrayOf(PlaybackProgressDao::class.java),
        ) { _, method, arguments ->
            when (method.name) {
                "find" -> row
                "upsert" -> {
                    row = arguments[0] as PlaybackProgressEntity
                    null
                }
                else -> error("Not used")
            }
        } as PlaybackProgressDao
    private val repository = RoomPlaybackProgressRepository(dao)

    @Test
    fun `a checkpoint that raced the end is dropped, a rewatch is kept`() {
        repository.save(progress(revision = 3, completedAt = 500))

        repository.save(progress(revision = 2))
        repository.save(progress(revision = 3))
        assertNotNull(row?.completedAtEpochMillis)

        repository.save(progress(revision = 4))
        assertNull(row?.completedAtEpochMillis)
        assertEquals(4L, row?.revision)
    }

    private fun progress(revision: Long, completedAt: Long? = null) =
        PlaybackProgress(
            identity = PlaybackProgressIdentity("profile", "source", "film", PlaybackContentType.MOVIE),
            positionMs = 120_000,
            durationMs = 1_000_000,
            progressPercent = 0.12,
            lastWatchedAtEpochMillis = 100,
            completedAtEpochMillis = completedAt,
            updatedAtEpochMillis = 100,
            revision = revision,
        )
}
