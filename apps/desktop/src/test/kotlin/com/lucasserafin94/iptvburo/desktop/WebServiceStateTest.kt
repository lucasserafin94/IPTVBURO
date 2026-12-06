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

    private fun withState(block: (DesktopAppState, DesktopUserStore) -> Unit) {
        val node = Preferences.userRoot().node("com/lucasserafin94/iptvburo/test-${UUID.randomUUID()}")
        val temporary = Files.createTempDirectory("iptvburo-web-services")
        val store = DesktopUserStore(node)
        store.saveProfiles(listOf(ADULT, SECOND_ADULT, KIDS))
        store.setActiveProfile(ADULT.id)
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
