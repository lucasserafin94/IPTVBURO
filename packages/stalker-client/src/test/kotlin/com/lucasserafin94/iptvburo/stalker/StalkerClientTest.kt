package com.lucasserafin94.iptvburo.stalker

import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy

class StalkerClientTest {
    private val server = MockWebServer()
    private val client = StalkerClient()

    private fun credentials() =
        StalkerCredentials(
            portalUrl = server.url("/").toString(),
            macAddress = "00:1A:79:AB:CD:EF",
        )

    /** A token, and the answer to the `get_profile` that follows every accepted handshake. */
    private fun enqueueHandshake(token: String) {
        server.enqueue(MockResponse().setBody("""{"js":{"token":"$token"}}"""))
        server.enqueue(MockResponse().setBody("""{"js":{}}"""))
    }

    @AfterTest
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun `handshake returns the token and sends set-top-box identity`() {
        enqueueHandshake("abc123")

        val session = client.handshake(credentials())

        assertEquals("abc123", session.token)
        val recorded = server.takeRequest()
        // Portals fingerprint the client; a generic user agent is refused outright.
        assertContains(recorded.getHeader("User-Agent").orEmpty(), "MAG200")
        assertContains(recorded.getHeader("Cookie").orEmpty(), "mac=00%3A1A%3A79%3AAB%3ACD%3AEF")
        assertContains(recorded.path.orEmpty(), "action=handshake")
    }

    @Test
    fun `authenticated calls carry the bearer token and the mac`() {
        enqueueHandshake("tok")
        server.enqueue(MockResponse().setBody("""{"js":{"tariff_plan":"basic","blocked":"0"}}"""))

        val creds = credentials()
        val session = client.handshake(creds)
        val account = client.account(creds, session)

        assertTrue(account.authenticated)
        assertFalse(account.blocked)
        server.takeRequest()
        assertContains(server.takeRequest().path.orEmpty(), "action=get_profile")
        val second = server.takeRequest()
        assertEquals("Bearer tok", second.getHeader("Authorization"))
        assertContains(second.getHeader("Cookie").orEmpty(), "token=tok")
    }

    @Test
    fun `a rejected mac surfaces as unauthorised, not as a generic failure`() {
        // Every candidate endpoint is tried, so all of them must answer 403.
        repeat(4) { server.enqueue(MockResponse().setResponseCode(403)) }

        val failure = assertFailsWith<StalkerClientException> { client.handshake(credentials()) }

        assertEquals(StalkerFailureReason.UNAUTHORISED, failure.reason)
    }

    @Test
    fun `an invalid mac fails before any network call`() {
        val failure =
            assertFailsWith<StalkerClientException> {
                client.handshake(credentials().copy(macAddress = "not-a-mac"))
            }

        assertEquals(StalkerFailureReason.UNAUTHORISED, failure.reason)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `live categories drop the all pseudo entry`() {
        enqueueHandshake("very-secret-token-123")
        server.enqueue(
            MockResponse().setBody(
                """{"js":[{"id":"*","title":"All"},{"id":"7","title":"Sports"}]}""",
            ),
        )

        val creds = credentials()
        val session = client.handshake(creds)
        val categories = client.categories(creds, session, StalkerContentType.LIVE)

        assertEquals(1, categories.size)
        assertEquals("Sports", categories.single().name)
    }

    @Test
    fun `page parses items and total`() {
        enqueueHandshake("t")
        server.enqueue(
            MockResponse().setBody(
                """
                {"js":{"total_items":"120","data":[
                  {"id":"31915","name":"Movie One","year":"1999","rating_imdb":"7.4",
                   "cmd":"ffmpeg http://localhost/ch/31915_","screenshot_uri":"http://img/a.jpg"}
                ]}}
                """.trimIndent(),
            ),
        )

        val creds = credentials()
        val session = client.handshake(creds)
        val page = client.page(creds, session, StalkerContentType.MOVIE, categoryId = "3", page = 1)

        assertEquals(120, page.totalItems)
        val item = page.items.single()
        assertEquals("Movie One", item.name)
        assertEquals(1999, item.year)
        assertEquals(3.7, item.rating, "the catalogue keeps five points and IMDb scores out of ten")
    }

    @Test
    fun `create_link unwraps the ffmpeg prefix into a playable url`() {
        enqueueHandshake("t")
        server.enqueue(
            MockResponse().setBody(
                """{"js":{"cmd":"ffmpeg http://cdn.example/live/1.m3u8?play_token=xyz"}}""",
            ),
        )

        val creds = credentials()
        val session = client.handshake(creds)
        val item =
            StalkerCatalogItem(
                providerId = "1",
                name = "Ch",
                contentType = StalkerContentType.LIVE,
                categoryId = null,
                artworkUrl = null,
                year = null,
                rating = null,
                command = "ffmpeg http://localhost/ch/1_",
            )

        val url = client.resolvePlaybackUrl(creds, session, item)

        // Handing the raw "ffmpeg ..." string to a player would fail.
        assertEquals("http://cdn.example/live/1.m3u8?play_token=xyz", url)
    }

    @Test
    fun `command without a url is reported as malformed`() {
        assertNotNull(StalkerClient.extractUrl("ffmpeg http://a/b"))
        assertEquals(null, StalkerClient.extractUrl("ffmpeg -i localfile"))
    }

    @Test
    fun `errors never leak the portal address or the mac`() {
        // Every candidate endpoint is tried, and each transient 500 is retried once: three
        // candidates times two attempts.
        repeat(6) { server.enqueue(MockResponse().setResponseCode(500)) }

        val failure = assertFailsWith<StalkerClientException> { client.handshake(credentials()) }

        val rendered = failure.toString() + " " + failure.message.orEmpty()
        assertFalse(rendered.contains("00:1A:79"), "leaked the MAC: $rendered")
        assertFalse(rendered.contains(server.hostName), "leaked the host: $rendered")
    }

    @Test
    fun `redirects never forward the mac cookie or bearer token to another host`() {
        val redirectTarget = MockWebServer()
        try {
            val crossHostLocation =
                redirectTarget.url("/capture").newBuilder()
                    .host("127.0.0.1")
                    .build()
            val permissiveTransport =
                OkHttpClient.Builder()
                    .followRedirects(true)
                    .followSslRedirects(true)
                    .readTimeout(2, TimeUnit.SECONDS)
                    .build()
            val hardenedClient = StalkerClient(httpClient = permissiveTransport)
            enqueueHandshake("secret-token")
            repeat(4) {
                server.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .setHeader("Location", crossHostLocation),
                )
            }
            redirectTarget.enqueue(
                MockResponse().setBody("""{"js":{"tariff_plan":"must-not-be-used"}}"""),
            )

            val creds = credentials()
            val session = hardenedClient.handshake(creds)
            val failure =
                assertFailsWith<StalkerClientException> {
                    hardenedClient.categories(creds, session, StalkerContentType.LIVE)
                }

            assertEquals(StalkerFailureReason.NETWORK, failure.reason)
            assertEquals(0, redirectTarget.requestCount)
        } finally {
            redirectTarget.shutdown()
        }
    }

    @Test
    fun `a transient 429 is retried within the budget`() {
        val retrying = StalkerClient(retryDelayMillis = 0)
        server.enqueue(MockResponse().setResponseCode(429))
        enqueueHandshake("abc123")

        val session = retrying.handshake(credentials())

        assertEquals("abc123", session.token)
        // The refused attempt, the retry, and the profile announced with the new token.
        assertEquals(3, server.requestCount)
    }

    @Test
    fun `a persistent 500 fails after the retry budget, not before it`() {
        val retrying = StalkerClient(retryDelayMillis = 0)
        // Three candidate endpoints, two attempts each: the budget is per request, and a portal
        // that only ever answers 500 must exhaust all of them before giving up.
        repeat(6) { server.enqueue(MockResponse().setResponseCode(500)) }

        val failure =
            assertFailsWith<StalkerClientException> { retrying.handshake(credentials()) }

        assertEquals(StalkerFailureReason.NETWORK, failure.reason)
        assertEquals(6, server.requestCount)
    }

    @Test
    fun `a 403 is never retried`() {
        val retrying = StalkerClient(retryDelayMillis = 0)
        // A wrong MAC is wrong on every attempt; retrying it would only triple the traffic.
        repeat(3) { server.enqueue(MockResponse().setResponseCode(403)) }

        assertFailsWith<StalkerClientException> { retrying.handshake(credentials()) }

        assertEquals(3, server.requestCount)
    }

    @Test
    fun `artwork urls carrying credentials or queries are dropped`() {
        enqueueHandshake("t")
        server.enqueue(
            MockResponse().setBody(
                """
                {"js":{"total_items":"3","data":[
                  {"id":"1","name":"Com userinfo","cmd":"ffmpeg http://localhost/ch/1_",
                   "screenshot_uri":"http://user:pass@img.example/a.jpg"},
                  {"id":"2","name":"Com query","cmd":"ffmpeg http://localhost/ch/2_",
                   "screenshot_uri":"http://img.example/b.jpg?token=secret"},
                  {"id":"3","name":"Valida","cmd":"ffmpeg http://localhost/ch/3_",
                   "screenshot_uri":"http://img.example/c.jpg"}
                ]}}
                """.trimIndent(),
            ),
        )

        val creds = credentials()
        val session = client.handshake(creds)
        val page = client.page(creds, session, StalkerContentType.MOVIE, categoryId = "3", page = 1)

        assertEquals(3, page.items.size)
        assertNull(page.items[0].artworkUrl, "userinfo is a credential in a URL")
        assertNull(page.items[1].artworkUrl, "a query rides a tracking token too easily")
        assertEquals("http://img.example/c.jpg", page.items[2].artworkUrl)
    }

    @Test
    fun `a bad screenshot falls back to a valid cover`() {
        enqueueHandshake("t")
        server.enqueue(
            MockResponse().setBody(
                """
                {"js":{"total_items":"1","data":[
                  {"id":"1","name":"Filme","cmd":"ffmpeg http://localhost/ch/1_",
                   "screenshot_uri":"ftp://img.example/a.jpg",
                   "cover":"http://img.example/cover.jpg"}
                ]}}
                """.trimIndent(),
            ),
        )

        val creds = credentials()
        val session = client.handshake(creds)
        val page = client.page(creds, session, StalkerContentType.MOVIE, categoryId = "3", page = 1)

        assertEquals("http://img.example/cover.jpg", page.items.single().artworkUrl)
    }

    @Test
    fun `a portal without a scheme is warned about once, without naming it`() {
        val warnings = mutableListOf<String>()
        val warningClient = StalkerClient(onInsecurePortal = { warnings += it })
        enqueueHandshake("t")
        server.enqueue(MockResponse().setBody("""{"js":{"tariff_plan":"basic"}}"""))
        val creds =
            StalkerCredentials(
                portalUrl = "${server.hostName}:${server.port}",
                macAddress = "00:1A:79:AB:CD:EF",
            )

        val session = warningClient.handshake(creds)
        warningClient.account(creds, session)

        assertEquals(1, warnings.size, "the warning is once per client, not once per call")
        val message = warnings.single()
        assertFalse(message.contains(server.hostName), "leaked the host: $message")
        assertFalse(message.contains("00:1A:79"), "leaked the MAC: $message")
    }

    @Test
    fun `a portal with an explicit scheme is not warned about`() {
        val warnings = mutableListOf<String>()
        val warningClient = StalkerClient(onInsecurePortal = { warnings += it })
        enqueueHandshake("t")

        warningClient.handshake(credentials())

        assertTrue(warnings.isEmpty())
    }

    @Test
    fun `chunked response is stopped at the byte limit before creating a string`() {
        val hardenedClient = StalkerClient(maximumResponseBytes = 64)
        // A distinctive token, not "t". A single common letter appears inside ordinary English
        // words — "portal response exceeded safety limit" contains four of them — so a one-character
        // token makes the leak assertions below fail on the error message's own prose rather than on
        // anything having leaked.
        enqueueHandshake("zqx9token")
        val oversizedBody = """{"js":{"padding":"${"x".repeat(128)}"}}"""
        repeat(4) {
            server.enqueue(MockResponse().setChunkedBody(oversizedBody, 7))
        }

        val creds = credentials()
        val session = hardenedClient.handshake(creds)
        val failure =
            assertFailsWith<StalkerClientException> {
                hardenedClient.categories(creds, session, StalkerContentType.LIVE)
            }

        assertEquals(StalkerFailureReason.MALFORMED, failure.reason)
        assertEquals("portal response exceeded safety limit", failure.message)
        val rendered = failure.toString() + " " + failure.message.orEmpty()
        assertFalse(rendered.contains(creds.macAddress))
        assertFalse(rendered.contains(session.token))
    }

    @Test
    fun `a section the portal does not have is empty, not a crash`() {
        // Gson's getAsJsonObject is a cast, so both of these used to end the whole sign-in.
        for (answer in listOf("""{"js":false}""", """{"js":[]}""")) {
            enqueueHandshake("t")
            server.enqueue(MockResponse().setBody(answer))

            val creds = credentials()
            val session = client.handshake(creds)
            val page = client.page(creds, session, StalkerContentType.SERIES, categoryId = null, page = 1)

            assertTrue(page.items.isEmpty())
        }
    }

    @Test
    fun `a handshake answered with false is an unknown MAC`() {
        // Only the first layout exists; the 404s of the others must not hide what it said.
        server.enqueue(MockResponse().setBody("""{"js":false}"""))
        repeat(2) { server.enqueue(MockResponse().setResponseCode(404)) }

        val failure = assertFailsWith<StalkerClientException> { client.handshake(credentials()) }

        assertEquals(StalkerFailureReason.UNAUTHORISED, failure.reason)
    }

    @Test
    fun `a refused profile does not undo an accepted handshake`() {
        server.enqueue(MockResponse().setBody("""{"js":{"token":"abc"}}"""))
        server.enqueue(MockResponse().setResponseCode(404))

        assertEquals("abc", client.handshake(credentials()).token)
    }

    /** Every play on Android starts with a handshake, so this wait was paid on each channel change. */
    @Test
    fun `a portal that never answers the profile is asked once and not waited for`() {
        server.enqueue(MockResponse().setBody("""{"js":{"token":"abc"}}"""))
        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))

        val startedAt = System.nanoTime()
        val session = client.handshake(credentials())
        val elapsedSeconds = TimeUnit.NANOSECONDS.toSeconds(System.nanoTime() - startedAt)

        assertEquals("abc", session.token)
        assertTrue(elapsedSeconds < 8, "the handshake took $elapsedSeconds s")
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `a busy answer to the profile is not retried`() {
        server.enqueue(MockResponse().setBody("""{"js":{"token":"abc"}}"""))
        server.enqueue(MockResponse().setResponseCode(503))

        assertEquals("abc", client.handshake(credentials()).token)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `the account is asked for where the protocol serves it, then where it used to be`() {
        enqueueHandshake("t")
        server.enqueue(MockResponse().setBody("""{"js":false}"""))
        server.enqueue(MockResponse().setBody("""{"js":{"tariff_plan":"basic","blocked":"1"}}"""))

        val creds = credentials()
        val account = client.account(creds, client.handshake(creds))

        assertTrue(account.blocked, "an explicit block still has to be reported")
        assertEquals("basic", account.tariffPlan)
        repeat(2) { server.takeRequest() }
        assertContains(server.takeRequest().path.orEmpty(), "type=account_info")
        assertContains(server.takeRequest().path.orEmpty(), "type=stb")
    }

    @Test
    fun `an account the portal will not describe does not end the sign-in`() {
        enqueueHandshake("t")
        repeat(6) { server.enqueue(MockResponse().setBody("Authorization failed.")) }

        val creds = credentials()
        val account = client.account(creds, client.handshake(creds))

        assertTrue(account.authenticated)
        assertFalse(account.blocked)
        assertNull(account.expiryDate)
    }

    @Test
    fun `a live channel keeps its genre and its logo`() {
        enqueueHandshake("t")
        server.enqueue(
            MockResponse().setBody(
                """
                {"js":{"total_items":"4","data":[
                  {"id":"1","name":"A","cmd":"c","tv_genre_id":"7","logo":"http://img.example/a.png"},
                  {"id":"2","name":"B","cmd":"c","tv_genre_id":7,"logo":"/stalker_portal/misc/logos/320/b.png"},
                  {"id":"3","name":"C","cmd":"c","genre_id":"8","logo":"c.png"},
                  {"id":"4","name":"D","cmd":"c","category_id":"9","logo":"file:c.png"}
                ]}}
                """.trimIndent(),
            ),
        )

        val creds = credentials()
        val items = client.page(creds, client.handshake(creds), StalkerContentType.LIVE, null, 1).items

        assertEquals(listOf("7", "7", "8", "9"), items.map { it.categoryId })
        val origin = server.url("/").toString()
        assertEquals(
            listOf(
                "http://img.example/a.png",
                "${origin}stalker_portal/misc/logos/320/b.png",
                "${origin}stalker_portal/misc/logos/320/c.png",
                null,
            ),
            items.map { it.artworkUrl },
        )
    }

    @Test
    fun `a film's category is not taken from a channel field`() {
        enqueueHandshake("t")
        server.enqueue(
            MockResponse().setBody(
                """{"js":{"data":[{"id":"1","name":"A","tv_genre_id":"7","category_id":"3"}]}}""",
            ),
        )

        val creds = credentials()
        val item =
            client.page(creds, client.handshake(creds), StalkerContentType.MOVIE, null, 1).items.single()

        assertEquals("3", item.categoryId)
    }
}
