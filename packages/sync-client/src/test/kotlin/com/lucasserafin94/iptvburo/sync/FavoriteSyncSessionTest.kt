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

    private fun session(server: MockWebServer) =
        FavoriteSyncSession(SyncClient(OkHttpClient(), server.url("/").toString(), FakeProver), MemoryStore()) { 1_000L }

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
}
