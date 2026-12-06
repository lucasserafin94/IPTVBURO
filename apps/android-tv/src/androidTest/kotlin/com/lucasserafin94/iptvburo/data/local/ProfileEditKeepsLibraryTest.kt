package com.lucasserafin94.iptvburo.data.local

import androidx.room.Room
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.lucasserafin94.iptvburo.data.local.entity.ChannelEntity
import com.lucasserafin94.iptvburo.data.local.entity.FavoriteEntity
import com.lucasserafin94.iptvburo.data.local.entity.ProfileEntity
import com.lucasserafin94.iptvburo.data.local.entity.SourceEntity
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Editing a profile must not empty it.
 *
 * Every table a profile owns cascades from its row, so writing the row with `INSERT OR REPLACE` —
 * which deletes it first — took the favourites with it.
 */
@RunWith(AndroidJUnit4::class)
class ProfileEditKeepsLibraryTest {
    @Test
    fun renamingAProfileKeepsItsFavourites() = runBlocking {
        val database =
            Room.inMemoryDatabaseBuilder(
                InstrumentationRegistry.getInstrumentation().targetContext,
                IptvBuroDatabase::class.java,
            ).build()
        try {
            val profile =
                ProfileEntity(
                    id = "profile",
                    name = "Before",
                    avatarKey = "aurora",
                    profileType = "ADULT",
                    languageTag = "pt-BR",
                    audioLanguageTag = "pt-BR",
                    subtitleLanguageTag = "pt-BR",
                    sortOrder = 0,
                    createdAtEpochMillis = 1L,
                )
            database.profileDao().upsert(profile)
            database.sourceDao().upsert(
                SourceEntity(
                    id = "source",
                    displayName = "Source",
                    type = "XTREAM",
                    createdAtEpochMillis = 1L,
                    updatedAtEpochMillis = 1L,
                    channelCount = 1,
                ),
            )
            database.channelDao().insertAll(
                listOf(
                    ChannelEntity(
                        id = "film",
                        sourceId = "source",
                        categoryId = null,
                        tvgId = null,
                        tvgName = null,
                        name = "Film",
                        logoUrl = null,
                        streamUrl = "",
                        userAgent = null,
                        referer = null,
                        origin = null,
                        sortOrder = 0,
                    ),
                ),
            )
            database.favoriteDao().add(FavoriteEntity("profile", "film", 1L))

            database.profileDao().upsert(profile.copy(name = "After"))

            assertEquals("After", database.profileDao().getById("profile")?.name)
            assertEquals(listOf("film"), database.favoriteDao().observeIds("profile").first())
        } finally {
            database.close()
        }
    }
}
