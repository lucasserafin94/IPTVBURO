package com.lucasserafin94.iptvburo.desktop

import com.lucasserafin94.iptvburo.desktop.user.DesktopUserStore
import com.lucasserafin94.iptvburo.desktop.user.ListeningHistoryStore
import com.lucasserafin94.iptvburo.desktop.user.MusicPlayCountStore
import com.lucasserafin94.iptvburo.desktop.user.MusicPlaylistStore
import com.lucasserafin94.iptvburo.desktop.user.StoredReminder
import com.lucasserafin94.iptvburo.domain.model.ListeningKind
import java.util.prefs.AbstractPreferences
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * Lists that outgrow the 8,192 characters one preference value may hold.
 *
 * In memory throughout: nothing here reaches the preferences of the machine running it.
 */
class LongPreferencesTest {
    @Test
    fun `a value an earlier version wrote reads back unchanged and stays in the old format`() {
        val node = MemoryPreferences()
        node.put("favorites.ana", "movie:a:2020,movie:b:2021")
        assertEquals("movie:a:2020,movie:b:2021", node.getLongText("favorites.ana", ""))

        node.putLongText("favorites.ana", "movie:a:2020")

        assertEquals("movie:a:2020", node.get("favorites.ana", ""))
        assertEquals(setOf("favorites.ana"), node.values.keys.toSet())
    }

    @Test
    fun `a long value survives growing, shrinking and being removed, leaving nothing behind`() {
        val node = MemoryPreferences()
        listOf(8_192, 8_193, 50_000, 16_384, 20_000, 100).forEach { length ->
            val value = textOf(length, seed = length)
            node.putLongText("key", value)
            assertEquals(value, node.getLongText("key", null), "length $length")
        }
        assertEquals(setOf("key"), node.values.keys.toSet(), "pieces of an old value were left behind")

        node.putLongText("key", textOf(50_000, seed = 1))
        node.removeLongText("key")
        assertTrue(node.values.isEmpty(), "left: ${node.values.keys}")
    }

    @Test
    fun `a value that looks like a pointer is still only a value`() {
        val node = MemoryPreferences()
        node.putLongText("key", "~pieces:0:3")
        assertEquals("~pieces:0:3", node.getLongText("key", null))
    }

    /** Stopped after every possible step, the stored value is the old one or the new one, whole. */
    @Test
    fun `an interrupted write never loses the previous value`() {
        val sizes = listOf(100, 9_000, 30_000)
        for (before in sizes) {
            for (after in sizes) {
                val old = textOf(before, seed = 1)
                val new = textOf(after, seed = 2)
                var step = 0
                while (true) {
                    val node = MemoryPreferences()
                    node.putLongText("key", old)
                    node.writesUntilFailure = step
                    val finished = runCatching { node.putLongText("key", new) }.isSuccess
                    node.writesUntilFailure = null
                    val stored = node.getLongText("key", null)
                    assertTrue(stored == old || stored == new, "$before -> $after stopped at step $step")
                    // And whatever was left half done does not disturb the next write.
                    node.putLongText("key", new)
                    assertEquals(new, node.getLongText("key", null))
                    if (finished) break
                    step += 1
                }
            }
        }
    }

    @Test
    fun `the platform limit being worked around is real`() {
        assertFailsWith<IllegalArgumentException> { MemoryPreferences().put("key", textOf(8_193, seed = 1)) }
    }

    @Test
    fun `a profile keeps all of its favourites, reminders and swipes`() {
        val node = MemoryPreferences()
        val store = DesktopUserStore(node)
        val favourites = (1..1_000).map { "movie:um-filme-com-nome-comprido-$it:2024" }.toSet()
        val reminders =
            (1..200).map { StoredReminder("movie:estreia-$it:2026", "Estreia $it", 2026, "https://image.invalid/p/$it.jpg") }
        val swipes = (1..400).map { "series:uma-serie-com-nome-comprido-$it:2023" }

        store.setFavorites("ana", favourites)
        store.setReminders("ana", reminders)
        store.setDiscoverySeen("ana", swipes)

        val reopened = DesktopUserStore(node)
        assertEquals(favourites, reopened.favoritesForProfile("ana"))
        assertEquals(reminders.toSet(), reopened.remindersForProfile("ana").toSet())
        assertEquals(swipes.toSet(), reopened.discoverySeen("ana"))
    }

    @Test
    fun `the music stores keep everything up to their own limits`() {
        val counts = MusicPlayCountStore(MemoryPreferences())
        val tracks = (1..300).map { "uma-faixa-com-identificador-comprido-$it" }
        tracks.forEach { counts.recordPlay("ana", it) }
        assertEquals(300, counts.countsFor("ana").size)

        val history = ListeningHistoryStore(MemoryPreferences(), legacyCounts = counts)
        assertEquals(300, history.historyFor("ana").size, "the counts did not all migrate")
        tracks.forEach { history.record("ana", it, ListeningKind.MUSIC, atEpochMillis = 1_800_000_000_000L) }
        assertEquals(300, history.historyFor("ana").size)

        val playlists = MusicPlaylistStore(MemoryPreferences())
        playlists.create("ana", "Tudo", trackIds = tracks)
        assertEquals(tracks, playlists.playlistsFor("ana").single().trackIds)
        playlists.clear("ana")
        assertTrue(playlists.playlistsFor("ana").isEmpty())
    }

    private fun textOf(
        length: Int,
        seed: Int,
    ): String = buildString { while (this.length < length) append(this.length * 31 + seed).append(',') }.take(length)
}

/** Preferences held in memory, with the platform's own length checks, that can stop mid-write. */
internal class MemoryPreferences : AbstractPreferences(null, "") {
    val values = sortedMapOf<String, String>()

    /** How many more changes succeed before every later one throws, or null for no limit. */
    var writesUntilFailure: Int? = null

    private fun spendWrite() {
        val left = writesUntilFailure ?: return
        check(left > 0) { "stopped here" }
        writesUntilFailure = left - 1
    }

    // The platform calls every one of these with the node's own lock held.
    override fun putSpi(key: String, value: String) {
        spendWrite()
        values[key] = value
    }

    // AbstractPreferences.get swallows what getSpi throws, so reads never fail here.
    override fun getSpi(key: String): String? = values[key]

    override fun removeSpi(key: String) {
        // Removing what is not there changes nothing, so it is not a step that can be interrupted.
        if (key !in values) return
        spendWrite()
        values.remove(key)
    }

    override fun removeNodeSpi() = values.clear()

    override fun keysSpi(): Array<String> = values.keys.toTypedArray()

    override fun childrenNamesSpi(): Array<String> = emptyArray()

    override fun childSpi(name: String): AbstractPreferences = error("no children: $name")

    override fun syncSpi() = Unit

    override fun flushSpi() = Unit
}
