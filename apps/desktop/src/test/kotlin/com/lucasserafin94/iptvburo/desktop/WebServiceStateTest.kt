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
 * Web services (GoDorama and No Privado) through [DesktopAppState]: who sees them, which service's
 * tab stays selected, and the "use only one" setup.
 *
 * No network and no browser engine: what is asserted is who the state lets near the services, which
 * is decided before either is touched.
 */
class WebServiceStateTest {
    @Test
    fun `the adult profile has GoDorama with nothing to turn on, and Kids never sees it`() =
        withState { state, store ->
            assertEquals(
                listOf(WebServices.GODORAMA, WebServices.NO_PRIVADO),
                state.visibleWebServices,
            )
            assertTrue(state.canUseWebServices)

            // Stored for the Kids profile by any route at all, it is still not drawn.
            store.setWebServiceEnabled(KIDS.id, WebServices.GODORAMA.id, true)
            state.selectProfile(KIDS.id)

            assertTrue(state.visibleWebServices.isEmpty(), "a Kids profile was offered GoDorama")
            assertFalse(state.canUseWebServices)
            assertEquals(null, state.openedWebService)
        }

    @Test
    fun `a Kids profile cannot turn a service on`() =
        withState { state, store ->
            state.selectProfile(KIDS.id)

            state.setWebServiceEnabled(WebServices.GODORAMA.id, true)

            assertTrue(store.webServiceIds(KIDS.id).isEmpty())
        }

    @Test
    fun `an unknown service id is refused`() =
        withState { state, store ->
            state.setWebServiceEnabled("privatissimo", true)

            assertTrue(store.webServiceIds(ADULT.id).isEmpty())
        }

    @Test
    fun `setup can finish with only GoDorama and no list`() =
        withState { state, store ->
            state.completeSetupWithWebServiceOnly("Ana", avatarIndex = 2, serviceId = WebServices.GODORAMA.id)

            val created = state.profiles.single { it.name == "Ana" }
            assertFalse(created.isKids)
            assertEquals(null, created.sourceId)
            assertEquals(created.id, state.activeProfileId)
            assertEquals(setOf(WebServices.GODORAMA.id), store.webServiceIds(created.id))
            // Both services are visible to an adult profile; only GoDorama was enabled.
            assertEquals(
                listOf(WebServices.GODORAMA, WebServices.NO_PRIVADO),
                state.visibleWebServices,
            )
        }

    /**
     * Once GoDorama was open, every other tab showed it too — Início, Filmes, Séries, Pesquisa —
     * until its own Fechar button was found. Leaving the tab must leave the page.
     */
    @Test
    fun `other tabs stay reachable after GoDorama is opened`() =
        withState { state, _ ->
            state.openWebService(WebServices.GODORAMA.id, engineAvailable = true)
            assertEquals(DesktopDestination.WEB_SERVICES, state.destination)
            assertTrue(state.showsWebServicePage)

            state.openHome()
            assertEquals(DesktopDestination.HOME, state.destination)
            assertFalse(state.showsWebServicePage, "Início still showed GoDorama")
            // Kept open behind the other tab, so its browser — and the sign-in — survive. Closing
            // it on every tab change is what made the viewer sign in again on each return.
            assertEquals(WebServices.GODORAMA, state.openedWebService)

            state.openSubscriptions()
            assertEquals(WebServices.GODORAMA, state.openedWebService, "Assinaturas closed the GoDorama page")

            state.openSearch()
            assertFalse(state.showsWebServicePage, "Pesquisa still showed GoDorama")

            // And the tab takes the viewer straight back to the page.
            state.openWebService(WebServices.GODORAMA.id, engineAvailable = true)
            assertTrue(state.showsWebServicePage)
        }

    @Test
    fun `No Privado asks the 18+ question before its page opens, once per profile`() =
        withState { state, store ->
            state.openWebService(WebServices.NO_PRIVADO.id, engineAvailable = true)
            assertEquals(WebServices.NO_PRIVADO, state.webServiceAgeQuestion)
            assertEquals(null, state.openedWebService, "the page opened before the question was answered")

            state.dismissWebServiceAgeQuestion()
            state.openWebServicesPage(WebServices.NO_PRIVADO.id)
            assertEquals(null, state.openedWebService, "a no was not a no")
            assertTrue(state.destination != DesktopDestination.WEB_SERVICES, "a no still moved to the tab")

            state.dismissWebServiceAgeQuestion()
            store.confirmWebServiceAge(ADULT.id, WebServices.NO_PRIVADO.id)
            state.openWebService(WebServices.NO_PRIVADO.id, engineAvailable = true)
            assertEquals(null, state.webServiceAgeQuestion, "asked again after it was answered")
            assertEquals(WebServices.NO_PRIVADO, state.openedWebService)

            // The answer is this profile's; the other adult is asked for themselves.
            state.selectProfile(SECOND_ADULT.id)
            state.openWebService(WebServices.NO_PRIVADO.id, engineAvailable = true)
            assertEquals(WebServices.NO_PRIVADO, state.webServiceAgeQuestion)
        }

    @Test
    fun `GoDorama opens without the 18+ question`() =
        withState { state, _ ->
            state.openWebService(WebServices.GODORAMA.id, engineAvailable = true)

            assertEquals(null, state.webServiceAgeQuestion)
            assertEquals(WebServices.GODORAMA, state.openedWebService)
        }

    @Test
    fun `switching profile closes the previous profile's GoDorama page`() =
        withState { state, _ ->
            state.openWebService(WebServices.GODORAMA.id, engineAvailable = true)

            state.selectProfile(SECOND_ADULT.id)

            assertEquals(null, state.openedWebService, "one adult's GoDorama stayed open for another")
        }

    /**
     * The two service tabs share one destination; the name of what was last opened is what tells
     * them apart in the sidebar.
     */
    @Test
    fun `the last opened service keeps its tab selected and clears on profile switch`() =
        withState { state, store ->
            assertEquals(null, state.lastOpenedWebServiceId)

            store.confirmWebServiceAge(ADULT.id, WebServices.NO_PRIVADO.id)
            state.openWebService(WebServices.NO_PRIVADO.id, engineAvailable = true)
            assertEquals(DesktopDestination.WEB_SERVICES, state.destination)
            assertEquals(WebServices.NO_PRIVADO.id, state.lastOpenedWebServiceId)

            // GoDorama's tab still opens its own page and takes the highlight back.
            state.openWebService(WebServices.GODORAMA.id, engineAvailable = true)
            assertEquals(WebServices.GODORAMA.id, state.lastOpenedWebServiceId)

            state.selectProfile(SECOND_ADULT.id)
            assertEquals(
                null,
                state.lastOpenedWebServiceId,
                "the previous profile's service kept showing as selected",
            )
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
