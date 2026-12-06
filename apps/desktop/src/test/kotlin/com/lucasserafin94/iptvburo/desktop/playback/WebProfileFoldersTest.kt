package com.lucasserafin94.iptvburo.desktop.playback

import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.createDirectories
import kotlin.io.path.createTempDirectory
import kotlin.io.path.deleteRecursively
import kotlin.io.path.writeText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/** Forgetting a web service sign-in, which is nothing but the folder its engine keeps. */
class WebProfileFoldersTest {
    @Test
    fun `a forgotten sign-in is never opened again, even while its files cannot be deleted`() =
        withRoot { root ->
            val base = root.resolve("ana-godorama")
            signInTo(WebProfileFolders.current(base))
            assertEquals(base, WebProfileFolders.current(base), "an ordinary reopening lost the sign-in")

            WebProfileFolders.forget(base)

            // Not deleted yet, as when the engine still holds it.
            assertTrue(Files.exists(base.resolve("Cookies")))
            val next = WebProfileFolders.current(base)
            assertNotEquals(base, next)
            assertFalse(Files.exists(next.resolve("Cookies")))
        }

    @Test
    fun `signing in again right after signing out is kept once the old folder is gone`() =
        withRoot { root ->
            val base = root.resolve("ana-godorama")
            signInTo(base)
            WebProfileFolders.forget(base)
            val second = WebProfileFolders.current(base)
            signInTo(second)

            assertTrue(WebProfileFolders.deleteForgotten(root))

            assertFalse(Files.exists(base))
            assertEquals(second, WebProfileFolders.current(base))
            assertTrue(Files.exists(second.resolve("Cookies")), "the new sign-in went with the old one")

            // And signing out of that one forgets it too.
            WebProfileFolders.forget(base)
            assertTrue(WebProfileFolders.deleteForgotten(root))
            assertEquals(emptySet(), namesIn(root))
        }

    @Test
    fun `nothing but that profile's folder for that service is deleted`() =
        withRoot { root ->
            listOf("ana-godorama", "ana-noprivado", "bia-godorama").forEach { signInTo(root.resolve(it)) }

            WebProfileFolders.forget(root.resolve("ana-godorama"))
            WebProfileFolders.deleteForgotten(root)

            assertEquals(setOf("ana-noprivado", "bia-godorama"), namesIn(root))
        }

    private fun signInTo(folder: Path) {
        folder.createDirectories()
        folder.resolve("Cookies").writeText("session")
    }

    private fun namesIn(root: Path): Set<String> =
        Files.newDirectoryStream(root).use { entries -> entries.map { it.fileName.toString() }.toSet() }

    @OptIn(ExperimentalPathApi::class)
    private fun withRoot(block: (Path) -> Unit) {
        val root = createTempDirectory("iptvburo-web-profiles")
        try {
            block(root)
        } finally {
            root.deleteRecursively()
        }
    }
}
