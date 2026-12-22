package com.lucasserafin94.iptvburo.desktop

import com.lucasserafin94.iptvburo.desktop.data.InMemoryCatalogRepository
import com.lucasserafin94.iptvburo.desktop.data.SessionXtreamRepository
import com.lucasserafin94.iptvburo.desktop.playback.DesktopPlaybackProgressCoordinator
import com.lucasserafin94.iptvburo.desktop.playback.DesktopPlaybackProgressStore
import com.lucasserafin94.iptvburo.desktop.security.RememberedXtreamStore
import com.lucasserafin94.iptvburo.desktop.user.DesktopProfile
import com.lucasserafin94.iptvburo.desktop.user.DesktopUserStore
import com.lucasserafin94.iptvburo.domain.model.WebServices
import com.lucasserafin94.iptvburo.xtream.XtreamClient
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID
import java.util.prefs.Preferences
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.deleteRecursively
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import okhttp3.OkHttpClient

/**
 * The app offers no content service (ADR-015), and still erases the sign-ins an earlier version saved.
 */
class WebServiceStateTest {
    @Test
    fun `no profile is offered a content service, by any route`() =
        withState { state, store ->
            val profilesBefore = state.profiles
            WebServices.all.forEach { brand ->
                state.setWebServiceEnabled(brand.id, true)
                state.openWebService(brand.id)
                state.completeSetupWithWebServiceOnly("Ana", avatarIndex = 0, serviceId = brand.id)
            }

            assertTrue(state.visibleWebServices.isEmpty())
            assertFalse(state.canUseWebServices)
            assertEquals(null, state.openedWebService)
            assertTrue(store.webServiceIds(ADULT.id).isEmpty())
            assertEquals(profilesBefore, state.profiles)
        }

    @Test
    fun `an unknown service id is refused`() =
        withState { state, store ->
            state.setWebServiceEnabled("privatissimo", true)

            assertTrue(store.webServiceIds(ADULT.id).isEmpty())
        }

    @Test
    fun `deleting a profile forgets its sign-ins and nobody else's`() =
        withState { state, store ->
            store.setWebServiceEnabled(SECOND_ADULT.id, WebServices.GODORAMA.id, true)
            val deleted = signIn(SECOND_ADULT)
            val kept = signIn(ADULT)

            state.deleteProfile(SECOND_ADULT.id)

            deleted.forEach(::assertForgotten)
            assertTrue(store.webServiceIds(SECOND_ADULT.id).isEmpty())
            kept.forEach { folder -> assertTrue(Files.exists(folder.resolve("Cookies")), "another profile was signed out") }
        }

    @Test
    fun `resetting the app forgets every sign-in`() =
        withState { state, _ ->
            val folders = signIn(ADULT) + signIn(SECOND_ADULT)

            state.resetEverything()

            folders.forEach(::assertForgotten)
        }

    @Test
    fun `sign-ins saved by an older version are erased once, and nothing else`() {
        val session = DesktopStorage.localData().resolve("web-sessions").resolve("${SECOND_ADULT.id}-${WebServices.GODORAMA.id}.session")
        lateinit var folders: List<Path>
        withState(
            before = { store ->
                folders = signIn(ADULT) + signIn(SECOND_ADULT)
                Files.createDirectories(session.parent)
                Files.writeString(session, "simulated session")
                store.setWebServiceEnabled(ADULT.id, WebServices.GODORAMA.id, true)
                store.setFavorites(ADULT.id, setOf("movie:simulated:2020"))
            },
        ) { state, store ->
            folders.forEach(::assertForgotten)
            assertFalse(Files.exists(session))
            assertTrue(state.webServiceIds.isEmpty())
            assertTrue(store.webServiceIds(ADULT.id).isEmpty())
            assertTrue(store.webSessionsCleared())
            assertEquals(listOf(ADULT, SECOND_ADULT, KIDS).map { it.id }, state.profiles.map { it.id })
            assertEquals(setOf("movie:simulated:2020"), store.favoritesForProfile(ADULT.id))
        }
    }

    @Test
    fun `the clean-up does not run again once it is done`() {
        lateinit var folders: List<Path>
        withState(
            before = { store ->
                store.markWebSessionsCleared()
                folders = signIn(ADULT)
            },
        ) { _, _ ->
            folders.forEach { folder -> assertTrue(Files.exists(folder.resolve("Cookies"))) }
        }
    }

    @Test
    fun `a sign-in that could not be erased is tried again at the next start`() {
        // A folder where the file should be cannot be deleted while it has something inside.
        val stuck = DesktopStorage.localData().resolve("web-sessions").resolve("${ADULT.id}-${WebServices.GODORAMA.id}.session")
        try {
            withState(
                before = {
                    Files.createDirectories(stuck)
                    Files.writeString(stuck.resolve("held"), "simulated")
                },
            ) { _, store ->
                assertFalse(store.webSessionsCleared())
            }
        } finally {
            @OptIn(ExperimentalPathApi::class)
            stuck.deleteRecursively()
        }
    }

    /** The folders a signed-in profile has, under the test storage root. */
    private fun signIn(profile: DesktopProfile): List<Path> {
        val local = DesktopStorage.localData()
        check(local.startsWith(Path.of(System.getProperty("java.io.tmpdir")))) { "not the test storage" }
        return WebServices.all.flatMap { brand ->
            listOf("webview2-profiles", "web-profiles").map { root -> local.resolve(root).resolve("${profile.id}-${brand.id}") }
        }.onEach { folder ->
            Files.createDirectories(folder)
            Files.writeString(folder.resolve("Cookies"), "session")
        }
    }

    /** The deletion runs in the background; what matters is that it finishes. */
    private fun assertForgotten(folder: Path) {
        val deadline = System.currentTimeMillis() + 5_000L
        while (Files.exists(folder) && System.currentTimeMillis() < deadline) Thread.sleep(20)
        assertFalse(Files.exists(folder), "still signed in: ${folder.fileName}")
    }

    private fun withState(
        before: (DesktopUserStore) -> Unit = {},
        block: (DesktopAppState, DesktopUserStore) -> Unit,
    ) {
        // Left by an earlier test or run, they would be erased in the background during this one.
        listOf("webview2-profiles", "web-profiles", "web-sessions").forEach { root ->
            @OptIn(ExperimentalPathApi::class)
            DesktopStorage.localData().resolve(root).deleteRecursively()
        }
        val node = Preferences.userRoot().node("com/lucasserafin94/iptvburo/test-${UUID.randomUUID()}")
        val temporary = Files.createTempDirectory("iptvburo-web-services")
        val store = DesktopUserStore(node)
        store.saveProfiles(listOf(ADULT, SECOND_ADULT, KIDS))
        store.setActiveProfile(ADULT.id)
        before(store)
        val repository = SessionXtreamRepository(XtreamClient(httpClient = OkHttpClient()))
        val state =
            DesktopAppState(
                localRepository = InMemoryCatalogRepository(),
                xtreamRepository = repository,
                rememberedXtreamStore = RememberedXtreamStore(temporary.resolve("remembered.dpapi")),
                userStore = store,
                playbackProgressCoordinator =
                    DesktopPlaybackProgressCoordinator(DesktopPlaybackProgressStore(node.node("progress"))),
            )
        try {
            block(state, store)
        } finally {
            state.dispose()
            repository.clear()
            // By path: resetting the app removes the node and makes a new one there.
            Preferences.userRoot().node(node.absolutePath()).removeNode()
            @OptIn(ExperimentalPathApi::class)
            temporary.deleteRecursively()
        }
    }

    private companion object {
        val ADULT = DesktopProfile("adult-profile", "Lucas", isKids = false)
        val SECOND_ADULT = DesktopProfile("second-adult", "Outro", isKids = false)
        val KIDS = DesktopProfile("kids-profile", "Kids", isKids = true)
    }
}
