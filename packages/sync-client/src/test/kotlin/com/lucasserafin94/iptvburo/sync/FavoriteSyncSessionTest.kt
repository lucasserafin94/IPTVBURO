package com.lucasserafin94.iptvburo.sync

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FavoriteSyncSessionTest {
    private object FakeProver : SyncProver {
        override val deviceId: String = "ABCD-EFGH-JKLM"

        override fun proof(nonce: String): String = "signed-$nonce"
    }

    private class MemoryStore : SyncStateStore {
        override var isMember: Boolean = true
        private var ledger: String? = null

        override fun readLedger(): String? = ledger

        override fun writeLedger(encoded: String) {
            ledger = encoded
        }
    }

    private fun page(
        revision: Long,
        hasMore: Boolean = false,
        records: List<SyncRecord> = emptyList(),
    ) = MockResponse()
        .setHeader("Content-Type", "application/json")
        .setBody(
            JsonObject().apply {
                addProperty("ok", true)
                addProperty("revision", revision)
                addProperty("hasMore", hasMore)
                add(
                    "records",
                    JsonArray().apply {
                        records.forEach { record ->
                            add(
                                JsonObject().apply {
                                    addProperty("key", record.key)
                                    addProperty("updatedAt", record.updatedAtMillis)
                                    addProperty("deleted", record.deleted)
                                    addProperty("data", record.data)
                                },
                            )
                        }
                    },
                )
            }.toString(),
        )

    private fun session(
        server: MockWebServer,
        store: SyncStateStore = MemoryStore(),
    ) = FavoriteSyncSession(SyncClient(OkHttpClient(), server.url("/").toString(), FakeProver), store) { 1_000L }

    private fun exchangeBody(server: MockWebServer): JsonObject =
        JsonParser.parseString(request(server).body.readUtf8()).asJsonObject

    private fun added(vararg favourites: FavoriteSync.Local) =
        FavoriteSync.localChanges(favourites.toList(), FavoriteSync.Ledger(), nowMillis = 500).records

    private fun favourites(count: Int) =
        (1..count).map { n -> FavoriteSync.Local("Ana", "movie:title-$n:2020", "Title $n", 2020, "movie") }

    /** Bounded, so a request that never came is a failure rather than a hang. */
    private fun request(server: MockWebServer) =
        requireNotNull(server.takeRequest(5, TimeUnit.SECONDS)) { "no such request was made" }

    private fun pushedCount(server: MockWebServer): Int =
        JsonParser.parseString(request(server).body.readUtf8()).asJsonObject.getAsJsonArray("records").size()

    @Test
    fun `changes past a page that failed are pushed on the next exchange`() {
        val server = MockWebServer().apply { start() }
        try {
            val session = session(server)
            val favourites = favourites(150)

            // The first page goes through; the one with the rest fails.
            server.enqueue(page(1))
            server.enqueue(MockResponse().setResponseCode(500))
            assertTrue(session.exchange(favourites, listOf("Ana")) is SyncResult.Success)
            val accepted = pushedCount(server)
            val refused = pushedCount(server)
            assertEquals(150, accepted + refused)

            // Next time, what the server never accepted is offered again — and only that.
            server.enqueue(page(2))
            assertTrue(session.exchange(favourites, listOf("Ana")) is SyncResult.Success)
            assertEquals("changes past the failed page were lost", refused, pushedCount(server))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a first page that fails is a failure and nothing counts as pushed`() {
        val server = MockWebServer().apply { start() }
        try {
            val session = session(server)
            server.enqueue(MockResponse().setResponseCode(500))
            assertEquals(SyncResult.Failure(SyncFailure.NETWORK), session.exchange(favourites(3), listOf("Ana")))
            assertEquals(3, pushedCount(server))
            assertEquals(FavoriteSync.Ledger(), session.loadLedger())

            server.enqueue(page(1))
            session.exchange(favourites(3), listOf("Ana"))
            assertEquals(3, pushedCount(server))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `every body of a large first push stays under the server's 32 KB`() {
        val server = MockWebServer().apply { start() }
        try {
            // Accented titles: the limit is in bytes, not characters.
            val favourites =
                (1..500).map { n ->
                    FavoriteSync.Local("Ana", "movie:coracao-$n:2020", "Coração é ação, não ilusão \"$n\"", 2020, "movie")
                }
            repeat(50) { server.enqueue(page(it + 1L)) }
            assertTrue(session(server).exchange(favourites, listOf("Ana")) is SyncResult.Success)

            val keys = HashSet<String>()
            repeat(server.requestCount) {
                val request = request(server)
                assertTrue("a body of ${request.bodySize} bytes is refused", request.bodySize <= 32 * 1024)
                val records = JsonParser.parseString(request.body.readUtf8()).asJsonObject.getAsJsonArray("records")
                assertTrue(records.size() in 1..200)
                records.forEach { assertTrue("a favourite was pushed twice", keys.add(it.asJsonObject.get("key").asString)) }
            }
            assertEquals(500, keys.size)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `what the accepted pages brought is applied when a later page fails`() {
        val server = MockWebServer().apply { start() }
        try {
            val session = session(server)
            val kept = favourites(1).single()
            val arriving = FavoriteSync.Local("Ana", "series:dark", "Dark", null, "series")
            server.enqueue(page(1))
            session.exchange(listOf(kept), listOf("Ana"))

            // Another device added one title and removed the one held here; the second page fails.
            val remote =
                FavoriteSync.localChanges(listOf(arriving), FavoriteSync.Ledger(), nowMillis = 5_000).records +
                    FavoriteSync.localChanges(
                        emptyList(),
                        FavoriteSync.localChanges(listOf(kept), FavoriteSync.Ledger(), nowMillis = 1_000).ledger,
                        nowMillis = 5_000,
                    ).records
            server.enqueue(page(2, hasMore = true, records = remote))
            server.enqueue(MockResponse().setResponseCode(503))
            val outcome = (session.exchange(listOf(kept), listOf("Ana")) as SyncResult.Success).value
            assertEquals(listOf(arriving), outcome.add)
            assertEquals(listOf(kept), outcome.remove)

            // With both applied, the next exchange has nothing to say and asks from where it stopped.
            server.enqueue(page(3))
            session.exchange(listOf(arriving), listOf("Ana"))
            repeat(3) { request(server) }
            val next = JsonParser.parseString(request(server).body.readUtf8()).asJsonObject
            assertEquals(2, next.get("since").asInt)
            assertEquals("a removal came back as an addition", 0, next.getAsJsonArray("records").size())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a title that changes again on a later page ends as the later page says`() {
        val server = MockWebServer().apply { start() }
        try {
            val film = favourites(1).single()
            val added = FavoriteSync.localChanges(listOf(film), FavoriteSync.Ledger(), nowMillis = 5_000)
            val removed = FavoriteSync.localChanges(emptyList(), added.ledger, nowMillis = 6_000)
            server.enqueue(page(1, hasMore = true, records = added.records))
            server.enqueue(page(2, records = removed.records))
            val outcome = (session(server).exchange(emptyList(), listOf("Ana")) as SyncResult.Success).value
            assertTrue("a favourite already removed would be added", outcome.add.isEmpty())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a profile created after pairing receives what the household already had`() {
        val server = MockWebServer().apply { start() }
        try {
            val session = session(server)
            val ana = favourites(1).single()
            val leo = FavoriteSync.Local("Leo", "series:dark", "Dark", null, "series")
            server.enqueue(page(7, records = added(ana, leo)))
            val first = (session.exchange(emptyList(), listOf("Ana")) as SyncResult.Success).value
            assertEquals(listOf(ana), first.add)

            server.enqueue(page(7, records = added(ana, leo)))
            val second = (session.exchange(listOf(ana), listOf("Ana", "leo")) as SyncResult.Success).value
            assertEquals(listOf(leo.copy(profile = "leo")), second.add)
            assertTrue(second.remove.isEmpty())

            // Once: the third exchange goes on from where the household is.
            server.enqueue(page(7))
            session.exchange(listOf(ana, leo.copy(profile = "leo")), listOf("Ana", "leo"))
            assertEquals(listOf(0, 0, 7), List(3) { exchangeBody(server).get("since").asInt })
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a profile deleted and created again gets its favourites back`() {
        val server = MockWebServer().apply { start() }
        try {
            val session = session(server)
            val leo = FavoriteSync.Local("Leo", "series:dark", "Dark", null, "series")
            server.enqueue(page(1))
            session.exchange(listOf(leo), listOf("Ana", "Leo"))
            request(server)

            // Deleted and created again before anything was exchanged in between.
            session.forgetProfile("Leo")
            server.enqueue(page(1, records = added(leo).map { it.copy(updatedAtMillis = 1_000L) }))
            val outcome = (session.exchange(emptyList(), listOf("Ana", "Leo")) as SyncResult.Success).value

            assertEquals(listOf(leo), outcome.add)
            assertEquals("the household lost them", 0, exchangeBody(server).getAsJsonArray("records").size())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `a ledger saved before profiles were recorded asks for everything once`() {
        val server = MockWebServer().apply { start() }
        try {
            val store = MemoryStore()
            val ana = favourites(1).single()
            val held = FavoriteSync.localChanges(listOf(ana), FavoriteSync.Ledger(revision = 9), nowMillis = 500).ledger
            val legacy = LedgerCodec.encode(held)
            assertTrue("the ledger is not in the old shape", !legacy.contains("profiles"))
            store.writeLedger(legacy)
            val session = session(server, store)
            val lost = FavoriteSync.Local("Ana", "series:dark", "Dark", null, "series")

            server.enqueue(page(9, records = added(ana, lost)))
            server.enqueue(page(9))
            val outcome = (session.exchange(listOf(ana), listOf("Ana")) as SyncResult.Success).value
            session.exchange(listOf(ana, lost), listOf("Ana"))

            assertEquals(listOf(lost), outcome.add)
            val (first, second) = List(2) { exchangeBody(server) }
            assertEquals(listOf(0, 9), listOf(first, second).map { it.get("since").asInt })
            assertEquals("what was already agreed was pushed again", 0, first.getAsJsonArray("records").size())
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `profiles not read yet leave the ledger as it is`() {
        val ledger = FavoriteSync.Ledger(revision = 4, profiles = setOf("ana"))

        assertEquals(ledger, FavoriteSync.meetProfiles(ledger, emptyList()))
    }

    @Test
    fun `resetting forgets the household`() {
        val server = MockWebServer().apply { start() }
        try {
            val session = session(server)
            server.enqueue(page(3))
            session.exchange(favourites(2), listOf("Ana"))

            session.reset()

            assertEquals(false, session.isMember)
            assertEquals(FavoriteSync.Ledger(), session.loadLedger())
        } finally {
            server.shutdown()
        }
    }
}
