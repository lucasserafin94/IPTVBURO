package com.lucasserafin94.iptvburo.desktop.update

import com.lucasserafin94.iptvburo.desktop.ui.DesktopStrings
import com.lucasserafin94.iptvburo.desktop.user.DesktopLanguage
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.deleteRecursively
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertTrue

class UpdateScriptTest {
    private fun <T> withDirectory(block: (Path) -> T): T {
        val directory = Files.createTempDirectory("iptvburo-update")
        return try {
            block(directory)
        } finally {
            @OptIn(kotlin.io.path.ExperimentalPathApi::class)
            directory.deleteRecursively()
        }
    }

    /**
     * The bug this exists for: msiexec ran while the app was still open, so the MSI could not
     * replace files in use and the app came back on the old version.
     */
    @Test
    fun `waits for the process to exit before running msiexec`() {
        withDirectory { directory ->
            val installer = directory.resolve("IPTVBURO-0.3.0.msi")
            val script = writeUpdateScript(installer, pid = 4321, launcher = null)
            val body = Files.readString(script)

            val waitAt = body.indexOf("PID eq 4321")
            val installAt = body.indexOf("msiexec.exe")
            assertTrue(waitAt in 0..<installAt, "the wait must precede the install")
        }
    }

    /**
     * 23/11/2026: the user had not pressed restart yet, the bounded wait ran out, and the install
     * ran over the open app - it failed, the fallback removed the old product, and the app was
     * gone. A wait that runs out must leave without touching anything.
     */
    @Test
    fun `an app that never exits is left alone`() {
        withDirectory { directory ->
            val installer = directory.resolve("IPTVBURO-0.3.0.msi")
            val body = Files.readString(writeUpdateScript(installer, pid = 4321, launcher = null))

            val loopEnd = body.indexOf("goto :install")
            val label = body.indexOf(":install", loopEnd + "goto :install".length)
            val giveUp = body.indexOf("exit /b", loopEnd)
            assertTrue(giveUp in loopEnd..<label, "a wait that runs out must exit before the install label")
            assertTrue("msiexec" !in body.substring(loopEnd, label), "nothing may be installed or removed while the app is open")
        }
    }

    @Test
    fun `relaunches the installed app when the launcher is known`() {
        withDirectory { directory ->
            val installer = directory.resolve("IPTVBURO-0.3.0.msi")
            val launcher = directory.resolve("IPTV BURO.exe")
            val script = writeUpdateScript(installer, pid = 1, launcher = launcher, localAppData = null)
            val body = Files.readString(script)

            val installAt = body.indexOf("msiexec.exe")
            val startAt = body.indexOf("start \"\" \"${launcher.toAbsolutePath()}\"")
            assertTrue(startAt > installAt, "the relaunch must follow the install")
        }
    }

    /** Without a launcher the update must still install rather than doing nothing. */
    @Test
    /**
     * The launcher path is read while the OLD build is running, so a fresh install can put the
     * executable somewhere that answer never covered. When it is unknown the script falls back to
     * the standard install locations rather than giving up - a user who updates and is left staring
     * at a closed app has, from their side, simply lost the application.
     */
    fun `relaunches from the standard locations when the launcher path is unknown`() {
        withDirectory { directory ->
            val installer = directory.resolve("IPTVBURO-0.3.0.msi")
            val body = Files.readString(writeUpdateScript(installer, pid = 1, launcher = null))

            assertContains(body, "msiexec.exe")
            assertContains(body, "%LOCALAPPDATA%")
            assertTrue(body.contains("start \"\" \""), "it must still try to reopen the app")
        }
    }

    @Test
    fun `passes norestart so the machine is never rebooted behind the user`() {
        withDirectory { directory ->
            val body =
                Files.readString(
                    writeUpdateScript(directory.resolve("a.msi"), pid = 1, launcher = null),
                )

            assertContains(body, "/norestart")
        }
    }

    /**
     * The removal that deleted the app off real machines, more than once: it ran after any failed
     * install, and the install after it failed for the same reason. The MSI is a major upgrade, so
     * nothing here has a reason to uninstall.
     */
    @Test
    fun `never uninstalls anything`() {
        withDirectory { directory ->
            val body = Files.readString(writeUpdateScript(directory.resolve("a.msi"), pid = 1, launcher = null))

            assertContains(body, "msiexec.exe /i")
            assertTrue(!body.contains("/x"), "a failed update must never remove the installed version")
        }
    }

    /** When Windows itself left no app behind, the user is told and the installer is kept. */
    @Test
    fun `a machine left without the app is told so instead of the window vanishing`() {
        withDirectory { directory ->
            val body = Files.readString(writeUpdateScript(directory.resolve("a.msi"), pid = 1, launcher = null))

            val label = body.indexOf("\n:removed_and_failed")
            val deleteAt = body.indexOf("del \"%~f0\"")
            assertTrue(label in 0..<deleteAt, "the recovery path must not reach the delete")
            assertTrue("pause" in body.substring(label), "the message must stay on screen")
        }
    }

    /** cmd.exe loses its place between labels in a script with bare LF endings. */
    @Test
    fun `every line ends in CRLF`() {
        withDirectory { directory ->
            val body = Files.readString(writeUpdateScript(directory.resolve("a.msi"), pid = 1, launcher = null))

            assertTrue(Regex("(?<!\r)\n").find(body) == null, "a bare LF reached the batch file")
            assertTrue("\r\n" in body)
        }
    }

    /** The app has closed by then, so the script carries the notice in the app's language. */
    @Test
    fun `the notice of a failed update is in the user's language and safe for cmd`() {
        withDirectory { directory ->
            for (language in DesktopLanguage.entries) {
                val notice = DesktopStrings.of(language).shareStrings.screens.updateKept
                assertContains(notice, "%s")
                val body =
                    Files.readString(
                        writeUpdateScript(directory.resolve("a.msi"), pid = 1, launcher = null, keptNotice = notice),
                    )
                assertTrue(body.all { it.code < 128 }, "$language left a non-ASCII character in the script")
                assertContains(body, "%RC%).")
            }

            val body =
                Files.readString(
                    writeUpdateScript(
                        directory.resolve("a.msi"),
                        pid = 1,
                        launcher = null,
                        keptNotice = "A versão foi mantida (código %s). \"& simulated",
                    ),
                )
            assertContains(body, "echo A versao foi mantida (codigo %RC%).  simulated& pause\"")
        }
    }

    /** cmd.exe reads the file in the OEM code page, so anything beyond ASCII names another path. */
    @Test
    fun `an accented profile name never reaches the script`() {
        withDirectory { directory ->
            val local = directory.resolve("João").resolve("AppData").resolve("Local")
            val install = Files.createDirectories(local.resolve("IPTVBURO"))
            val updates = Files.createDirectories(install.resolve("updates"))
            val body =
                Files.readString(
                    writeUpdateScript(
                        installer = updates.resolve("IPTVBURO-9.9.9.msi"),
                        pid = 1,
                        launcher = install.resolve("IPTVBURO.exe"),
                        localAppData = local,
                    ),
                )

            assertTrue(body.all { it.code < 128 }, "a non-ASCII character reached the batch file")
            assertContains(body, "msiexec.exe /i \"%~dp0IPTVBURO-9.9.9.msi\"")
            assertContains(body, "start \"\" \"%LOCALAPPDATA%\\")
        }
    }

    /** A failed update must leave the installer behind so it can be retried. */
    @Test
    fun `the script only deletes itself on success`() {
        withDirectory { directory ->
            val body =
                Files.readString(
                    writeUpdateScript(directory.resolve("a.msi"), pid = 1, launcher = null),
                )

            val failedAt = body.indexOf(":failed")
            val deleteAt = body.indexOf("del \"%~f0\"")
            assertTrue(failedAt in 0..<deleteAt, "the failure path must not reach the delete")
            assertTrue(body.indexOf("exit /b 1") in failedAt..deleteAt, "failure must exit early")
        }
    }

    @Test
    fun `the script deletes itself so the updates folder does not accumulate`() {
        withDirectory { directory ->
            val body =
                Files.readString(
                    writeUpdateScript(directory.resolve("a.msi"), pid = 1, launcher = null),
                )

            assertContains(body, "del \"%~f0\"")
        }
    }
}
