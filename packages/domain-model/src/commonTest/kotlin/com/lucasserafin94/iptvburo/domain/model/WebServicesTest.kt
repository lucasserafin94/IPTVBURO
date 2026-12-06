package com.lucasserafin94.iptvburo.domain.model

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class WebServicesTest {
    private val godorama = WebServices.GODORAMA
    private val noprivado = WebServices.NO_PRIVADO

    @Test
    fun `the app offers no content service to anyone, even one turned on before`() {
        val stored = WebServices.all.map { it.id }.toSet()
        ViewerKind.entries.forEach { viewer ->
            assertEquals(emptyList(), WebServicePolicy.availableServices(viewer))
            assertEquals(emptyList(), WebServicePolicy.visibleServices(stored, viewer))
            WebServices.all.forEach { brand -> assertFalse(WebServicePolicy.isOfferedTo(brand, viewer)) }
        }
    }

    @Test
    fun `an age-restricted service is allowed for the adult profile only`() {
        assertTrue(WebServicePolicy.allowsAge(godorama, ViewerKind.ADULT))
        assertFalse(WebServicePolicy.allowsAge(godorama, ViewerKind.KIDS))
        assertFalse(WebServicePolicy.allowsAge(godorama, ViewerKind.GUEST))
    }

    @Test
    fun `a service with no age requirement is allowed for everyone`() {
        val open = godorama.copy(id = "open", minimumAge = 0)

        ViewerKind.entries.forEach { viewer -> assertTrue(WebServicePolicy.allowsAge(open, viewer)) }
    }

    @Test
    fun `an unknown stored id is ignored`() {
        assertEquals(emptyList(), WebServicePolicy.visibleServices(setOf("privatissimo"), ViewerKind.ADULT))
        assertEquals(null, WebServices.byId("privatissimo"))
        assertEquals(godorama, WebServices.byId("godorama"))
        assertEquals(noprivado, WebServices.byId("noprivado"))
    }

    @Test
    fun `No Privado is adult-only and asks the 18+ question`() {
        assertTrue(WebServicePolicy.allowsAge(noprivado, ViewerKind.ADULT))
        assertFalse(WebServicePolicy.allowsAge(noprivado, ViewerKind.KIDS))
        assertFalse(WebServicePolicy.allowsAge(noprivado, ViewerKind.GUEST))
        assertTrue(noprivado.asksAgeConfirmation)
    }

    @Test
    fun `No Privado claims only what its terms allow`() {
        assertTrue(noprivado.supports(WebServiceCapability.EMBEDDED_PAGE))
        assertTrue(noprivado.supports(WebServiceCapability.ACCOUNT_HISTORY))
        assertFalse(noprivado.supports(WebServiceCapability.NATIVE_RAILS))
        assertFalse(noprivado.supports(WebServiceCapability.NATIVE_PLAYBACK))
        assertFalse(noprivado.supports(WebServiceCapability.OFFLINE_DOWNLOAD))
    }

    @Test
    fun `No Privado's own pages stay inside the view`() {
        assertEquals(WebNavigation.StayInside, WebServicePolicy.navigation(noprivado, "https://noprivado.com/"))
        assertEquals(WebNavigation.StayInside, WebServicePolicy.navigation(noprivado, "https://www.noprivado.com/permission?age=18"))
        assertEquals(
            WebNavigation.OpenOutside("https://notnoprivado.com/"),
            WebServicePolicy.navigation(noprivado, "https://notnoprivado.com/"),
        )
    }

    @Test
    fun `GoDorama claims only what its terms allow`() {
        assertTrue(godorama.supports(WebServiceCapability.EMBEDDED_PAGE))
        assertTrue(godorama.supports(WebServiceCapability.ACCOUNT_HISTORY))
        assertFalse(godorama.supports(WebServiceCapability.NATIVE_RAILS))
        assertFalse(godorama.supports(WebServiceCapability.NATIVE_PLAYBACK))
        assertFalse(godorama.supports(WebServiceCapability.OFFLINE_DOWNLOAD))
    }

    @Test
    fun `the service's own pages stay inside the view`() {
        assertEquals(WebNavigation.StayInside, WebServicePolicy.navigation(godorama, "https://godorama.com/serie/x"))
        assertEquals(WebNavigation.StayInside, WebServicePolicy.navigation(godorama, "https://GoDorama.com:443/login"))
        assertEquals(WebNavigation.StayInside, WebServicePolicy.navigation(godorama, "https://www.godorama.com/"))
    }

    @Test
    fun `a look-alike host is not the service`() {
        assertEquals(
            WebNavigation.OpenOutside("https://godorama.com.evil.example/"),
            WebServicePolicy.navigation(godorama, "https://godorama.com.evil.example/"),
        )
        assertEquals(
            WebNavigation.OpenOutside("https://notgodorama.com/"),
            WebServicePolicy.navigation(godorama, "https://notgodorama.com/"),
        )
    }

    @Test
    fun `other pages open outside and everything else is blocked`() {
        assertEquals(
            WebNavigation.OpenOutside("https://wa.me/5500000000000"),
            WebServicePolicy.navigation(godorama, "https://wa.me/5500000000000"),
        )
        listOf(
            "http://godorama.com/",
            "javascript:alert(1)",
            "intent://scan#Intent;end",
            "file:///sdcard/x",
            "https://user:secret@godorama.com/",
            "",
        ).forEach { url -> assertEquals(WebNavigation.Block, WebServicePolicy.navigation(godorama, url), url) }
    }

    @Test
    fun `only the scheme and host reach a log`() {
        assertEquals(
            "https://api.godorama.com",
            WebServicePolicy.loggable("https://api.godorama.com/media/x.webp?exp=1&sig=abc"),
        )
        assertEquals("<unparsable>", WebServicePolicy.loggable("not a url"))
        assertEquals("WebServiceBrand(godorama)", godorama.toString())
    }

    @Test
    fun `a page reaches the log as host and path only`() {
        assertEquals("godorama.com/login", WebServicePolicy.loggablePage("https://godorama.com/login?next=%2F&token=abc"))
        assertEquals("godorama.com/", WebServicePolicy.loggablePage("https://godorama.com/#sessao"))
        assertEquals("godorama.com/serie/a-filha-de-zeus", WebServicePolicy.loggablePage("https://godorama.com/serie/a-filha-de-zeus"))
        assertEquals(
            "godorama.com/reset/…",
            WebServicePolicy.loggablePage("https://godorama.com/reset/" + "a1b2c3d4".repeat(8)),
        )
        assertEquals("godorama.com/", WebServicePolicy.loggablePage("https://user:secret@godorama.com/"))
        assertEquals("<unparsable>", WebServicePolicy.loggablePage("not a url"))
    }

    @Test
    fun `a brand must open over https`() {
        assertFailsWith<IllegalArgumentException> { godorama.copy(homeUrl = "http://godorama.com/") }
    }
}
