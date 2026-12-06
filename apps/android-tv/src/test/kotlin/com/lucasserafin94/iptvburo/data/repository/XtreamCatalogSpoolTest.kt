package com.lucasserafin94.iptvburo.data.repository

import com.lucasserafin94.iptvburo.xtream.XtreamCatalogItem
import com.lucasserafin94.iptvburo.xtream.XtreamContentType
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class XtreamCatalogSpoolTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val full =
        XtreamCatalogItem(
            providerId = "7",
            name = "Coração \uD83C\uDFAC " + "x".repeat(70_000),
            contentType = XtreamContentType.MOVIE,
            categoryIds = listOf("1", "ação"),
            containerExtension = "mkv",
            artworkUrl = "https://example.test/a.jpg",
            year = 1999,
            rating = 7.5,
            addedAtEpochSeconds = 1_700_000_000L,
            catchUpDays = 3,
        )
    private val bare = XtreamCatalogItem("8", "", XtreamContentType.LIVE, emptyList(), null, null, null, null, null)

    @Test
    fun `items come back whole, in order and in batches`() {
        val items = listOf(full, bare, full.copy(providerId = "9"), bare.copy(providerId = "10"), bare)
        val batches = mutableListOf<List<XtreamCatalogItem>>()

        XtreamCatalogSpool(folder.root).use { spool ->
            items.forEach(spool::add)
            assertEquals(5, spool.size)
            spool.forEachBatch(2, batches::add)
        }

        assertEquals(listOf(2, 2, 1), batches.map { it.size })
        assertEquals(items, batches.flatten())
    }

    @Test
    fun `the file goes with the import, and so does an abandoned one`() {
        val abandoned = File(folder.root, "buro-catalogue-old.tmp").apply { writeText("x"); setLastModified(1_000L) }
        val running = File(folder.root, "buro-catalogue-now.tmp").apply { writeText("x") }

        runCatching {
            XtreamCatalogSpool(folder.root).use { spool ->
                spool.add(full)
                error("the provider went away")
            }
        }

        assertFalse(abandoned.exists())
        assertTrue(running.exists())
        assertEquals(listOf(running), folder.root.listFiles()?.toList())
    }
}
