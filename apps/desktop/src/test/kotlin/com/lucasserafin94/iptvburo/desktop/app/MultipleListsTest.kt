package com.lucasserafin94.iptvburo.desktop.app

import java.nio.file.Path
import kotlin.io.path.readText
import kotlin.test.Test
import kotlin.test.assertTrue

/** A second list joins the first, with its own identity and its own stored credentials. */
class MultipleListsTest {
    private fun read(relative: String): String = Path.of(relative).readText()

    private val library =
        read("src/main/kotlin/com/lucasserafin94/iptvburo/desktop/security/XtreamSourceLibrary.kt")

    @Test
    fun `the library appends rather than replaces`() {
        val marker = "fun create(label: String): XtreamSource {"
        assertTrue(library.contains(marker), "create was renamed; this test needs updating")
        val body = library.substringAfter(marker).substringBefore("\n    }")
        assertTrue(
            body.contains("write(sources() + source)"),
            "a second list has to join the first, not overwrite the set",
        )
    }

    @Test
    fun `each delivery gets its own identity`() {
        // Two lists on the same host, must still be two rows — otherwise the
        // second would be indistinguishable from the first in the picker.
        val marker = "fun create(label: String): XtreamSource {"
        val body = library.substringAfter(marker).substringBefore("\n    }")
        assertTrue(body.contains("UUID.randomUUID()"), "identity is per source, not per host")
    }

    @Test
    fun `credentials are stored per source rather than in one shared slot`() {
        // One shared slot would mean the second list's password overwriting the first's, leaving a
        // source in the picker that can no longer sign in.
        assertTrue(
            library.contains("directory.resolve(\"source-\$sourceId.dpapi\")"),
            "each source keeps its own protected file",
        )
    }
}
