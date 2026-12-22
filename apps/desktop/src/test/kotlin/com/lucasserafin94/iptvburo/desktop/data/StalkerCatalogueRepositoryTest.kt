package com.lucasserafin94.iptvburo.desktop.data

import com.lucasserafin94.iptvburo.desktop.security.XtreamLoginInput
import com.lucasserafin94.iptvburo.stalker.StalkerClient
import com.lucasserafin94.iptvburo.stalker.StalkerClientException
import com.lucasserafin94.iptvburo.stalker.StalkerFailureReason
import com.lucasserafin94.iptvburo.xtream.XtreamContentType
import java.nio.file.Path
import kotlin.io.path.readText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest

/**
 * A Stalker portal answering the questions the app asks of any subscription.
 *
 * The client for this has existed and passed its tests for a long time, and the television has
 * shipped Stalker for longer; the desktop had nowhere to plug it in. What these guard is the two
 * places where a portal differs from Xtream in a way that matters.
 *
 * The first is the playback command. A Stalker item carries no address — it carries an opaque
 * command the portal exchanges for a short-lived, single-use URL — so writing that command down
 * would leave a durable handle on somebody's subscription in a file.
 *
 * The second is what a portal simply does not have. Episodes and a programme guide are absent from
 * this API, and inventing either produces a screen of titles that refuse to play.
 */
class StalkerCatalogueRepositoryTest {
    private val source =
        Path
            .of("src/main/kotlin/com/lucasserafin94/iptvburo/desktop/data/StalkerCatalogueRepository.kt")
            .readText()

    @Test
    fun `it satisfies the same contract as the Xtream repository`() {
        assertTrue(
            source.contains(") : CatalogueRepository {"),
            "otherwise it cannot be put where the app expects a subscription",
        )
    }

    @Test
    fun `the portal command is never written to disk`() {
        // The whole reason this class holds a map rather than storing items whole: the command is
        // the portal's handle on a stream, and a copy in a cache file outlives the session.
        assertTrue(source.contains("private val commands = mutableMapOf<String, String>()"))
        assertFalse(
            source.contains("CatalogDiskCache") || source.contains("Files.write"),
            "nothing here may reach the disk cache",
        )
    }

    @Test
    fun `the playable address is resolved at the moment of playback`() {
        // Fetching it earlier yields a URL that is usually dead by the time somebody presses play,
        // and stores a live credential in the meantime.
        val body =
            source.substringAfter("override fun buildConfirmedPlaybackUri(").substringBefore("\n    }")
        assertTrue(body.contains("client.resolvePlaybackUrl("), "resolved here, not at load time")
    }

    @Test
    fun `neither the credentials nor a command reach the printed form`() {
        assertTrue(
            source.contains("""override fun toString(): String = "StalkerCatalogueRepository(open=${'$'}{credentials != null})""""),
            "a printed repository must not carry the portal address, the MAC or a token",
        )
    }

    @Test
    fun `the subscription id carries no MAC address`() {
        // It reaches preferences, and a MAC written there is a device identifier at rest.
        val body =
            source.substringAfter("sourceId = \"stalker:\"").substringBefore("\n")
        assertTrue(body.contains("hashCode()"), "the id is derived, never the raw MAC")
    }

    @Test
    fun `what the portal does not have is reported as absent, not invented`() {
        // A series with fabricated episodes is a screen full of titles that will not play, which
        // is worse than one that is visibly empty.
        assertTrue(source.contains("episodes = emptyList()"), "no invented episode tree")
        assertTrue(source.contains("programs = emptyList<XtreamEpgProgram>()"), "no invented guide")
    }

    @Test
    fun `a target the portal cannot address is refused rather than approximated`() {
        // A plausible-looking URL that cannot play is worse than a button that says it cannot.
        val body =
            source.substringAfter("override fun buildConfirmedPlaybackUri(").substringBefore("\n    }")
        assertTrue(body.contains("does not address episodes individually"))
        assertTrue(body.contains("does not offer catch-up"))
    }

    @Test
    fun `a portal that never stops paging cannot spin forever`() {
        // Portals have been seen repeating their last page indefinitely, which would leave the
        // splash counting up until the app was killed.
        assertTrue(source.contains("pageNumber <= MAX_PAGES"))
        assertTrue(source.contains("if (page.items.isEmpty()) break"), "an empty page ends the walk")
    }

    @Test
    fun `a Kids profile is not shown an item filed nowhere`() {
        // The one mode meant to stop adult categories has to fail closed: an item with no known
        // category is exactly what an unfiled adult title looks like.
        val body =
            source.substringAfter("override fun isAllowedForBrowsing(").substringBefore("\n    }")
        assertTrue(
            body.contains("allowed.isNotEmpty()"),
            "an unfiled item must not pass Kids mode",
        )
    }

    /** A portal answering by `type/action`; anything it was not told about is a 404. */
    private fun <T> withPortal(
        answers: Map<String, String>,
        block: (StalkerCatalogueRepository) -> T,
    ): T {
        val server = MockWebServer()
        server.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val url = requireNotNull(request.requestUrl)
                    val page = url.queryParameter("p")
                    val key = "${url.queryParameter("type")}/${url.queryParameter("action")}"
                    val body = if (page != null && page != "1") """{"js":{"data":[]}}""" else answers[key]
                    return if (body == null) MockResponse().setResponseCode(404) else MockResponse().setBody(body)
                }
            }
        return try {
            server.start()
            val repository = StalkerCatalogueRepository(StalkerClient(retryDelayMillis = 0))
            block(repository.also { portal = server.url("/").toString() })
        } finally {
            server.shutdown()
        }
    }

    private var portal = ""

    private fun StalkerCatalogueRepository.signIn() =
        authenticateAndLoadInitial(
            XtreamLoginInput(
                server = portal.toCharArray(),
                username = "00:1A:79:AB:CD:EF".toCharArray(),
                password = CharArray(0),
                stalkerPortal = true,
            ),
        ) { _, _ -> }

    private val liveOnly =
        mapOf(
            "stb/handshake" to """{"js":{"token":"t"}}""",
            "account_info/get_main_info" to """{"js":{"blocked":"0"}}""",
            "itv/get_genres" to """{"js":[{"id":"7","title":"Sports"},{"id":"9","title":"Adult"}]}""",
            "itv/get_ordered_list" to
                """
                {"js":{"data":[
                  {"id":"1","name":"One","cmd":"c","tv_genre_id":"7"},
                  {"id":"2","name":"Two","cmd":"c","tv_genre_id":"9"},
                  {"id":"3","name":"Three","cmd":"c"}
                ]}}
                """.trimIndent(),
            "vod/get_categories" to """{"js":false}""",
            "vod/get_ordered_list" to """{"js":false}""",
        )

    @Test
    fun `a portal without films or series still opens with its channels`() {
        // Films answer `false` and series is not there at all; both used to end the login.
        withPortal(liveOnly) { repository ->
            val summary = repository.signIn()

            assertEquals(3, summary.loadedItemCount)
            assertFalse(
                XtreamContentType.SERIES in summary.loadedContentTypes,
                "a section that failed is left out, so opening its tab asks again",
            )
        }
    }

    @Test
    fun `a portal that gives nothing fails the login`() {
        withPortal(mapOf("stb/handshake" to """{"js":{"token":"t"}}""")) { repository ->
            assertFailsWith<StalkerClientException> { repository.signIn() }
        }
    }

    @Test
    fun `a blocked subscription is reported as blocked`() {
        val blocked = liveOnly + ("account_info/get_main_info" to """{"js":{"blocked":"1"}}""")
        withPortal(blocked) { repository ->
            val failure = assertFailsWith<StalkerClientException> { repository.signIn() }
            assertEquals(StalkerFailureReason.BLOCKED, failure.reason)
        }
    }

    @Test
    fun `a locked live category hides its channels and the ones filed nowhere`() {
        withPortal(liveOnly) { repository ->
            repository.signIn()

            fun names(locked: Set<String>, category: String? = null) =
                repository
                    .page(XtreamContentType.LIVE, category, "", 0, lockedCategoryIds = locked)
                    .items
                    .map { it.name }

            assertEquals(listOf("One"), names(emptySet(), category = "7"))
            assertEquals(listOf("One", "Two", "Three"), names(emptySet()))
            assertEquals(listOf("One"), names(setOf("9")))
        }
    }
}
