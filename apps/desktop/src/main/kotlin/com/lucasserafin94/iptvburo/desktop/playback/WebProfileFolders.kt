package com.lucasserafin94.iptvburo.desktop.playback

import com.lucasserafin94.iptvburo.desktop.DesktopStorage
import java.nio.file.Files
import java.nio.file.Path
import kotlin.concurrent.thread
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.deleteRecursively

/**
 * The browser data folders BURO creates, one per profile and web service, and how one is forgotten.
 *
 * A sign-in lives in that folder and nowhere else, so signing out means deleting it. The engine can
 * hold its files open for a while after its page closes, or until the app does, so the folder is
 * first marked as forgotten — which is immediate, and after which it is never opened again — and
 * then deleted, at the next start if it cannot be now. Signing in again meanwhile uses a folder
 * beside it.
 */
internal object WebProfileFolders {
    /** The folder to open for [base]: the one in use, or the first free name. Never a forgotten one. */
    fun current(base: Path): Path {
        val usable = variants(base).filterNot { folder -> Files.exists(marker(folder)) }
        return usable.take(MAX_VARIANTS).firstOrNull { folder -> Files.isDirectory(folder) } ?: usable.first()
    }

    /** Marks every folder of [base] as forgotten. They are deleted by [deleteForgotten]. */
    fun forget(base: Path) {
        variants(base).take(MAX_VARIANTS).filter { folder -> Files.isDirectory(folder) }.forEach { folder ->
            runCatching { Files.createFile(marker(folder)) }
        }
    }

    /**
     * Deletes the forgotten folders under [root]. False when the engine still holds one of them.
     *
     * One at a time: a name is free again once its marker is gone, and a second run working from an
     * older look at the markers would delete the new sign-in made under that name.
     */
    @OptIn(ExperimentalPathApi::class)
    @Synchronized
    fun deleteForgotten(root: Path): Boolean {
        if (!Files.isDirectory(root)) return true
        val markers =
            Files.newDirectoryStream(root, "*$MARKER_SUFFIX").use { entries -> entries.toList() }
        return markers
            .map { marker ->
                val folder = marker.resolveSibling(marker.fileName.toString().removeSuffix(MARKER_SUFFIX))
                runCatching {
                    folder.deleteRecursively()
                    // Last, so an interrupted deletion is finished the next time.
                    Files.deleteIfExists(marker)
                }.isSuccess
            }.all { deleted -> deleted }
    }

    /** [deleteForgotten] off the caller's thread, tried for a few seconds while the engine lets go. */
    fun deleteForgottenSoon(root: Path) {
        thread(name = "buro-web-profile-cleanup", isDaemon = true) {
            repeat(DELETE_ATTEMPTS) {
                if (runCatching { deleteForgotten(root) }.getOrDefault(false)) return@thread
                Thread.sleep(DELETE_RETRY_MILLIS)
            }
        }
    }

    /** Finishes what an earlier run of the app could not delete. */
    fun deleteLeftovers() =
        listOf(WEBVIEW2_ROOT, BROWSER_ROOT).forEach { name ->
            deleteForgottenSoon(DesktopStorage.localData().resolve(name))
        }

    // '~' cannot appear in a base name, so a variant can never be another profile's folder.
    private fun variants(base: Path): Sequence<Path> =
        generateSequence(0) { it + 1 }.map { index ->
            if (index == 0) base else base.resolveSibling("${base.fileName}~$index")
        }

    private fun marker(folder: Path): Path = folder.resolveSibling("${folder.fileName}$MARKER_SUFFIX")

    const val WEBVIEW2_ROOT = "webview2-profiles"
    const val BROWSER_ROOT = "web-profiles"

    private const val MARKER_SUFFIX = ".forgotten"
    private const val MAX_VARIANTS = 50
    private const val DELETE_ATTEMPTS = 20
    private const val DELETE_RETRY_MILLIS = 500L
}
