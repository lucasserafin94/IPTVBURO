package com.lucasserafin94.iptvburo.desktop

import com.lucasserafin94.iptvburo.desktop.data.CatalogueRepository
import com.lucasserafin94.iptvburo.desktop.data.InMemoryCatalogRepository
import com.lucasserafin94.iptvburo.desktop.data.SessionXtreamRepository
import com.lucasserafin94.iptvburo.desktop.data.SwitchingCatalogueRepository
import com.lucasserafin94.iptvburo.desktop.data.contentIdentity
import com.lucasserafin94.iptvburo.desktop.download.DesktopDownloadManager
import com.lucasserafin94.iptvburo.desktop.model.XtreamCatalogPage
import com.lucasserafin94.iptvburo.desktop.model.XtreamSessionSummary
import com.lucasserafin94.iptvburo.desktop.playback.DesktopPlaybackProgressCoordinator
import com.lucasserafin94.iptvburo.desktop.playback.DesktopPlaybackProgressStore
import com.lucasserafin94.iptvburo.desktop.security.RememberedXtreamStore
import com.lucasserafin94.iptvburo.desktop.security.XtreamLoginInput
import com.lucasserafin94.iptvburo.desktop.security.XtreamSource
import com.lucasserafin94.iptvburo.desktop.security.XtreamSourceLibrary
import com.lucasserafin94.iptvburo.desktop.user.DesktopProfile
import com.lucasserafin94.iptvburo.desktop.user.DesktopUserStore
import com.lucasserafin94.iptvburo.domain.model.DiscoveryVerdict
import com.lucasserafin94.iptvburo.domain.model.TitleShareLink
import com.lucasserafin94.iptvburo.xtream.XtreamAccount
import com.lucasserafin94.iptvburo.xtream.XtreamAccountStanding
import com.lucasserafin94.iptvburo.xtream.XtreamClient
import com.lucasserafin94.iptvburo.xtream.XtreamContentType
import com.sun.jna.Platform
import java.lang.reflect.Proxy
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.prefs.Preferences
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.deleteRecursively
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest

/**
 * Profiles, the list each one opens, and what one profile or list leaves behind for the next.
 *
 * Two synthetic providers on localhost. Every store is in memory, in a folder of the test's own, or
 * under the test storage root.
 * The saved passwords need Windows' own protection, so these run there only.
 */
class ProfileListTest {
    @Test
    fun `switching profile opens that profile's own list, and back again`() =
        scenario { home ->
            val state = home.launch()
            state.selectProfileAndRefresh(home.second.id)
            assertEquals(listOf("B"), state.channelLists())

            state.selectProfileAndRefresh(home.first.id)
            assertEquals(listOf("A"), state.channelLists())
        }

    @Test
    fun `starting opens the active profile's list, not the last one connected`() =
        scenario { home ->
            home.launch().connectXtream(home.inputB())

            val state = home.launch()
            state.restoreRememberedXtream()

            assertEquals(listOf("A"), state.channelLists())
        }

    /** Somebody who changes provider must not be taken back to the old one at every start. */
    @Test
    fun `a list connected by hand becomes the active profile's own`() =
        scenario { home ->
            home.launch().connectListByHand(home.inputB())

            val state = home.launch()
            assertEquals(home.listB.id, state.profiles.first { it.id == home.first.id }.sourceId)
            state.restoreRememberedXtream()
            assertEquals(listOf("B"), state.channelLists())
        }

    @Test
    fun `a list that fails by hand does not replace the profile's own`() =
        scenario { home ->
            home.serverB.dispatcher = refusing()
            val state = home.launch()
            state.connectXtream(home.inputA())

            state.connectListByHand(home.inputB())

            assertEquals(home.listA.id, state.profiles.first { it.id == home.first.id }.sourceId)
        }

    @Test
    fun `starting falls back to the last list when the profile's own has expired`() =
        scenario { home ->
            home.launch().connectXtream(home.inputB())
            home.serverA.dispatcher = refusing()

            val state = home.launch()
            state.restoreRememberedXtream()

            assertEquals(listOf("B"), state.channelLists())
        }

    @Test
    fun `starting never hands a Kids profile somebody else's list`() =
        scenario { home ->
            home.launch().connectXtream(home.inputB())
            home.users.saveProfiles(listOf(home.kids.copy(sourceId = home.listA.id)))
            home.users.setActiveProfile(home.kids.id)
            home.serverA.dispatcher = refusing()

            val state = home.launch()
            state.restoreRememberedXtream()

            assertNull(state.xtreamSummary)
        }

    @Test
    fun `a profile with no list, or whose list is gone, keeps the open one`() =
        scenario { home ->
            val state = home.launch()
            state.connectXtream(home.inputA())

            state.selectProfileAndRefresh(home.kids.id)
            state.settle()
            assertEquals(listOf("A"), state.channelLists())

            home.library.remove(home.listB.id)
            state.selectProfileAndRefresh(home.second.id)
            state.settle()
            assertEquals(listOf("A"), state.channelLists())
        }

    @Test
    fun `a session ended on purpose stays ended at the next start`() =
        scenario { home ->
            val before = home.launch()
            before.connectXtream(home.inputA())
            before.disconnectXtream()

            val state = home.launch()
            state.restoreRememberedXtream()

            assertNull(state.xtreamSummary)
        }

    @Test
    fun `a Kids profile whose list fails is not left with the previous catalogue`() =
        scenario { home ->
            home.users.saveProfiles(listOf(home.first, home.kids.copy(sourceId = home.listB.id)))
            val state = home.launch()
            state.connectXtream(home.inputA())
            state.loadDailyHome()
            assertIs<DailyHomeStatus.Loaded>(state.dailyHomeStatus)
            home.serverB.dispatcher = refusing()

            state.selectProfileAndRefresh(home.kids.id)

            // Watched for a while: a rebuild started for the old list must not bring it back.
            repeat(40) {
                assertIs<XtreamStatus.Error>(state.xtreamStatus)
                assertNull(state.xtreamSummary)
                assertTrue(state.xtreamPage.items.isEmpty())
                assertTrue(state.xtreamCategories.isEmpty())
                assertTrue(state.dailyHomeStatus !is DailyHomeStatus.Loaded)
                delay(5)
            }
        }

    @Test
    fun `a list whose subscription ran out opens and says so`() =
        scenario { home ->
            home.serverA.dispatcher = provider("A", ADULT_A, status = "Expired")
            val state = home.launch()

            state.connectXtream(home.inputA())
            assertEquals(listOf("A"), state.channelLists())
            assertEquals(XtreamAccountStanding.EXPIRED, state.accountWarning)

            state.dismissStatus()
            assertNull(state.accountWarning)

            state.connectXtream(home.inputB())
            assertNull(state.accountWarning)
        }

    @Test
    fun `two profiles may share a name`() =
        scenario { home ->
            val state = home.launch()

            state.completeSetup(home.first.name, avatarIndex = 0, listLabel = "", input = home.inputB())

            assertEquals(OnboardingStep.Done, state.onboarding)
            assertEquals(2, state.profiles.count { it.name == home.first.name })
            assertTrue(state.profiles.any { it.id == home.first.id }, "the existing profile was deleted")
            assertEquals(state.profiles, home.users.load().profiles)
        }

    @Test
    fun `a removed list does not come back at the next start`() =
        scenario { home ->
            val before = home.launch()
            before.connectXtream(home.inputA())
            before.removeSavedSource(home.listA.id)
            assertNull(home.remembered.load(), "the password was kept")

            val state = home.launch()
            state.restoreRememberedXtream()

            assertEquals(listOf(home.listB), state.savedSources())
            assertNull(state.xtreamSummary)
        }

    @Test
    fun `removing another list leaves the open one remembered`() =
        scenario { home ->
            val state = home.launch()
            state.connectXtream(home.inputA())

            state.removeSavedSource(home.listB.id)

            assertNotNull(home.remembered.load()).clear()
        }

    @Test
    fun `resetting removes the saved lists and their passwords`() =
        scenario { home ->
            val state = home.launch()
            state.connectXtream(home.inputA())

            state.resetEverything()

            assertTrue(state.savedSources().isEmpty())
            assertNull(home.library.store(home.listA.id).load())
            assertNull(home.library.store(home.listB.id).load())
            assertNull(home.remembered.load())
        }

    /** The address and the MAC went to the Xtream client on every launch after the first. */
    @Test
    fun `a Stalker portal is still a portal after a restart`() =
        scenario { home ->
            val calls = mutableListOf<String>()
            home.users.saveProfiles(listOf(home.kids))
            home.users.setActiveProfile(home.kids.id)
            home.launch(recordingSwitch(calls)).connectXtream(
                XtreamLoginInput(
                    "http://portal.invalid/c/".toCharArray(),
                    "00:1A:79:00:00:01".toCharArray(),
                    "unused".toCharArray(),
                    stalkerPortal = true,
                ),
            )
            assertEquals(listOf("stalker"), calls)

            val restarted = home.launch(recordingSwitch(calls))
            restarted.restoreRememberedXtream()
            assertEquals(listOf("stalker", "stalker"), calls)

            // And an Xtream list added afterwards is not sent to the portal's client.
            restarted.connectXtream(home.inputB())
            assertEquals(listOf("stalker", "stalker", "xtream"), calls)
        }

    @Test
    fun `search shows a locked profile and a Kids one only what they may open`() =
        scenario { home ->
            val state = home.launch()
            state.connectXtream(home.inputA())
            state.loadDailyHome()

            // Adult categories start behind the shipped PIN.
            state.updateGlobalSearch("filme")
            assertEquals(listOf("Filme aberto A"), state.settledSearch())
            assertTrue(state.unlockCategory(ADULT_A, DEFAULT_PIN, XtreamContentType.MOVIE))
            state.clearGlobalSearch()
            state.updateGlobalSearch("filme")
            assertEquals(setOf("Filme aberto A", "Filme adulto A"), state.settledSearch().toSet())

            state.selectProfile(home.kids.id)
            assertTrue(state.globalSearchResults.isEmpty(), "the adult's results stayed on screen")
            assertEquals("", state.globalSearchQuery)
            state.updateGlobalSearch("filme")
            assertEquals(listOf("Filme aberto A"), state.settledSearch())
        }

    @Test
    fun `a shared link does not open what the profile may not see`() =
        scenario { home ->
            val state = home.launch()
            state.connectXtream(home.inputA())
            state.loadDailyHome()
            assertTrue(state.unlockCategory(ADULT_A, DEFAULT_PIN, XtreamContentType.MOVIE))
            state.updateGlobalSearch("filme adulto")
            state.settledSearch()
            val adult = state.globalSearchResults.single()
            val link = TitleShareLink(adult.contentIdentity(), adult.name, year = 2026, artworkUrl = null, description = null)
            state.submitShareLink(link)
            state.resolvePendingShareLink()
            assertIs<ShareLinkOutcome.Opened>(state.shareLinkOutcome)

            state.selectProfile(home.kids.id)
            state.submitShareLink(link)
            state.resolvePendingShareLink()

            assertIs<ShareLinkOutcome.NotInYourList>(state.shareLinkOutcome)
            assertTrue(state.selectedXtreamItem?.name != adult.name)
        }

    @Test
    fun `Discover deals each profile its own cards and keeps its swipes apart`() =
        scenario { home ->
            val state = home.launch()
            state.connectXtream(home.inputA())
            state.loadDailyHome()
            assertTrue(state.unlockCategory(ADULT_A, DEFAULT_PIN, XtreamContentType.MOVIE))
            home.users.setDiscoverySeen(home.first.id, listOf("movie:visto:2001"))
            state.openDiscovery()
            state.settleDiscovery()
            assertTrue(state.discoveryDeck.any { it.name == "Filme adulto A" }, "deck: ${state.discoveryDeck.map { it.name }}")

            state.selectProfile(home.kids.id)
            assertTrue(state.discoveryDeck.none { "adulto" in it.name }, "the adult's cards stayed")

            state.openDiscovery()
            state.settleDiscovery()
            assertTrue(state.discoveryDeck.none { "adulto" in it.name })
            val card = state.discoveryDeck.first()
            state.decideDiscovery(card, DiscoveryVerdict.entries.first { it != DiscoveryVerdict.KEPT })
            assertEquals(setOf(card.contentIdentity().key), home.users.discoverySeen(home.kids.id))
        }

    @Test
    fun `connecting another list works out its own locked categories`() =
        scenario { home ->
            val state = home.launch()
            state.connectXtream(home.inputA())
            assertEquals(setOf(ADULT_A), state.lockedCategoryIdsForBrowsing(XtreamContentType.LIVE))

            state.connectXtream(home.inputB())

            assertEquals(setOf(ADULT_B), state.lockedCategoryIdsForBrowsing(XtreamContentType.LIVE))
            assertEquals(listOf("Canal aberto B"), state.xtreamPage.items.map { it.name })
        }

    /** Which provider the channels on screen come from. */
    private fun DesktopAppState.channelLists(): List<String> {
        assertIs<XtreamStatus.Connected>(xtreamStatus)
        return xtreamPage.items.map { it.name.takeLast(1) }.distinct()
    }

    private suspend fun DesktopAppState.settle() =
        withTimeout(5_000L) { while (xtreamStatus !is XtreamStatus.Connected) delay(10) }

    private suspend fun DesktopAppState.settledSearch(): List<String> {
        withTimeout(5_000L) { while (globalSearchResults.isEmpty()) delay(10) }
        return globalSearchResults.map { it.name }
    }

    private suspend fun DesktopAppState.settleDiscovery() =
        withTimeout(5_000L) { while (discoveryLoading || discoveryDeck.isEmpty()) delay(10) }

    private class Household(
        val serverA: MockWebServer,
        val serverB: MockWebServer,
        val directory: Path,
    ) {
        // A real node, because resetting the app removes it and makes it again.
        private val userNodePath = DesktopStorage.preferences("profile-list-${UUID.randomUUID()}").absolutePath()
        val users = DesktopUserStore(Preferences.userRoot().node(userNodePath))
        val library = XtreamSourceLibrary(MemoryPreferences(), directory.resolve("sources"))
        val remembered = RememberedXtreamStore(directory.resolve("remembered.dpapi"))
        val listA = save("Lista A", inputA())
        val listB = save("Lista B", inputB())
        val first = DesktopProfile("first", "Ana", isKids = false, sourceId = listA.id)
        val second = DesktopProfile("second", "Bia", isKids = false, sourceId = listB.id)
        val kids = DesktopProfile("kids", "Kids", isKids = true)
        val launched = mutableListOf<DesktopAppState>()

        init {
            users.saveProfiles(listOf(first, second, kids))
            users.setActiveProfile(first.id)
        }

        fun removeUserNode() = Preferences.userRoot().node(userNodePath).removeNode()

        fun inputA() = input(serverA)

        fun inputB() = input(serverB)

        private fun input(server: MockWebServer) =
            XtreamLoginInput(
                server.url("/player_api.php").toString().toCharArray(),
                "synthetic-user".toCharArray(),
                "synthetic-password".toCharArray(),
            )

        private fun save(
            label: String,
            input: XtreamLoginInput,
        ): XtreamSource =
            library.create(label).also { source ->
                library.store(source.id).save(input.copyServer(), input.copyUsername(), input.copyPassword())
            }

        /** The app as it starts, on what earlier launches stored. */
        fun launch(
            repository: CatalogueRepository =
                SessionXtreamRepository(
                    XtreamClient(httpClient = OkHttpClient.Builder().readTimeout(5, TimeUnit.SECONDS).build()),
                ),
        ): DesktopAppState =
            DesktopAppState(
                localRepository = InMemoryCatalogRepository(),
                xtreamRepository = repository,
                rememberedXtreamStore = remembered,
                userStore = users,
                playbackProgressCoordinator =
                    DesktopPlaybackProgressCoordinator(DesktopPlaybackProgressStore(MemoryPreferences())),
                // Its default is the user's own Videos folder, which starting up tidies.
                downloadManager = DesktopDownloadManager(directory.resolve("downloads")),
                sourceLibrary = library,
            ).also(launched::add)
    }

    @OptIn(ExperimentalPathApi::class)
    private fun scenario(block: suspend (Household) -> Unit) {
        if (!Platform.isWindows()) return
        val serverA = MockWebServer().apply { dispatcher = provider("A", ADULT_A) }
        val serverB = MockWebServer().apply { dispatcher = provider("B", ADULT_B) }
        val directory = Files.createTempDirectory("iptvburo-profile-list")
        serverA.start()
        serverB.start()
        val home = Household(serverA, serverB, directory)
        try {
            runBlocking { block(home) }
        } finally {
            home.launched.forEach(DesktopAppState::dispose)
            home.removeUserNode()
            serverA.shutdown()
            serverB.shutdown()
            directory.deleteRecursively()
        }
    }

    /** One open and one adult title of each kind. The two lists number their categories differently. */
    private fun provider(
        name: String,
        adultCategory: String,
        status: String = "Active",
    ): Dispatcher =
        object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                json(
                    when (request.requestUrl?.queryParameter("action")) {
                        null -> """{"user_info":{"auth":"1","status":"$status","allowed_output_formats":["ts"]}}"""
                        "get_live_categories", "get_vod_categories", "get_series_categories" ->
                            """[{"category_id":"open","category_name":"Geral"},""" +
                                """{"category_id":"$adultCategory","category_name":"Adult 18+"}]"""
                        "get_live_streams" -> titles("stream_id", "Canal")
                        "get_vod_streams" -> titles("stream_id", "Filme")
                        "get_series" -> titles("series_id", "Novela")
                        else -> "[]"
                    },
                )

            private fun titles(
                idKey: String,
                kind: String,
            ) = """[{"$idKey":"1","name":"$kind aberto $name","category_id":"open","container_extension":"mp4","year":"2026"},""" +
                """{"$idKey":"2","name":"$kind adulto $name","category_id":"$adultCategory","container_extension":"mp4","year":"2026"}]"""
        }

    private fun refusing(): Dispatcher =
        object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = MockResponse().setResponseCode(403)
        }

    private fun json(body: String): MockResponse =
        MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun recordingSwitch(calls: MutableList<String>) =
        SwitchingCatalogueRepository(xtream = recording("xtream", calls), stalker = recording("stalker", calls))

    /** An empty list that only notes that it was the one asked to sign in. */
    private fun recording(
        name: String,
        calls: MutableList<String>,
    ): CatalogueRepository =
        Proxy.newProxyInstance(
            CatalogueRepository::class.java.classLoader,
            arrayOf(CatalogueRepository::class.java),
        ) { proxy, method, arguments ->
            when (method.name) {
                "authenticateAndLoadInitial", "loadCatalog", "summary" -> {
                    if (method.name == "authenticateAndLoadInitial") calls += name
                    XtreamSessionSummary(
                        sourceId = name,
                        account =
                            XtreamAccount(
                                authenticated = true,
                                status = null,
                                isTrial = null,
                                activeConnections = null,
                                maximumConnections = null,
                                allowedOutputFormats = emptySet(),
                            ),
                        loadedItemCount = 0,
                        loadedContentTypes = emptySet(),
                    )
                }
                "page" -> XtreamCatalogPage.empty()
                "categories", "search", "findByTitles", "releasesForYear", "libraryMatchCandidates" -> emptyList<Any>()
                "placeholderArtworkUrls" -> emptySet<String>()
                "isAllowedForBrowsing" -> true
                "equals" -> proxy === arguments?.firstOrNull()
                "hashCode" -> System.identityHashCode(proxy)
                "toString" -> name
                else -> null
            }
        } as CatalogueRepository

    private companion object {
        const val DEFAULT_PIN = "0000"
        const val ADULT_A = "adult-a"
        const val ADULT_B = "adult-b"
    }
}
