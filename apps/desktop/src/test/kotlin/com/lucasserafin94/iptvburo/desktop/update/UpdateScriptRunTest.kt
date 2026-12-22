package com.lucasserafin94.iptvburo.desktop.update

import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.TimeUnit
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.deleteRecursively
import kotlin.io.path.readLines
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.jupiter.api.condition.EnabledOnOs
import org.junit.jupiter.api.condition.OS

/**
 * Runs the generated script under the real cmd.exe, in a profile folder with an accent.
 *
 * Everything the script would start (Windows Installer, the app, Explorer, the notice) is replaced
 * by a stub that only writes down what it was asked to do, so nothing is installed or opened.
 */
@EnabledOnOs(OS.WINDOWS)
class UpdateScriptRunTest {
    private class Run(val calls: List<String>, val scriptKept: Boolean, val appKept: Boolean)

    @OptIn(ExperimentalPathApi::class)
    private fun run(
        exitCode: Int,
        installerPresent: Boolean = true,
        appPresent: Boolean = true,
    ): Run {
        val root = Files.createTempDirectory("iptvburo-update-run")
        try {
            val local = root.resolve("João").resolve("AppData").resolve("Local")
            val install = Files.createDirectories(local.resolve("IPTVBURO"))
            val launcher = install.resolve("IPTVBURO.exe")
            if (appPresent) Files.writeString(launcher, "simulated app")
            val installer = Files.createDirectories(install.resolve("updates")).resolve("IPTV-BURO-v9.9.9-windows-x64.msi")
            if (installerPresent) Files.writeString(installer, "simulated installer")

            // No process has this id, so the script does not wait.
            val script = writeUpdateScript(installer, pid = 4_000_000_001L, launcher = launcher, localAppData = local)
            val stub = root.resolve("stub.cmd")
            Files.writeString(stub, STUB.replace("\n", "\r\n"))
            val stubbed =
                Files.readString(script)
                    .replace("msiexec.exe ", "call \"%STUB%\" msiexec ")
                    .replace("explorer.exe ", "call \"%STUB%\" explorer ")
                    .replace("start \"\" ", "call \"%STUB%\" open ")
                    .replace("start \"IPTV BURO\" ", "call \"%STUB%\" notice ")
                    .replace(Regex("timeout /t \\d+ /nobreak >nul"), "rem no wait")
            Files.writeString(script, stubbed)

            val log = root.resolve("calls.log")
            val output = root.resolve("output.txt")
            val process =
                ProcessBuilder("cmd.exe", "/d", "/c", script.toString())
                    .redirectInput(ProcessBuilder.Redirect.from(java.io.File("NUL")))
                    .redirectErrorStream(true)
                    .redirectOutput(output.toFile())
                    .apply {
                        environment()["LOCALAPPDATA"] = local.toString()
                        // Never a real installation of this machine.
                        environment()["PROGRAMFILES"] = root.resolve("program-files").toString()
                        environment()["STUB"] = stub.toString()
                        environment()["STUB_LOG"] = log.toString()
                        environment()["STUB_EXIT"] = exitCode.toString()
                    }.start()
            assertTrue(process.waitFor(60, TimeUnit.SECONDS), "the script did not finish")
            return Run(
                calls = if (Files.exists(log)) log.readLines(Charsets.ISO_8859_1).map(String::trim) else emptyList(),
                scriptKept = Files.exists(script),
                appKept = Files.exists(launcher),
            )
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun `an update installs and reopens the app in a profile folder with an accent`() {
        for (code in listOf(0, 1638, 1641, 3010)) {
            val run = run(code)

            assertEquals(listOf("msiexec /i found", "open found"), run.calls, "exit code $code")
            assertTrue(!run.scriptKept, "exit code $code is a success, so the script cleans up")
        }
    }

    @Test
    fun `a failed or cancelled install leaves the app alone and says so`() {
        for (code in listOf(1602, 1603, 1618, 1619)) {
            val run = run(code)

            assertEquals(listOf("msiexec /i found", "open found", "notice $code"), run.calls, "exit code $code")
            assertTrue(run.appKept, "exit code $code must not cost the user the app")
            assertTrue(run.scriptKept, "exit code $code is a failure, so everything is kept for a retry")
        }
    }

    @Test
    fun `a missing installer never reaches Windows Installer`() {
        assertEquals(listOf("open found", "notice 1619"), run(0, installerPresent = false).calls)
    }

    @Test
    fun `an install that leaves no app points at the installer`() {
        val run = run(0, appPresent = false)

        assertEquals(listOf("msiexec /i found", "explorer"), run.calls)
        assertTrue(run.scriptKept)
    }

    private companion object {
        /** Logs the call and whether the path it was given really exists. */
        val STUB =
            """
            @echo off
            if "%~1"=="msiexec" goto :msiexec
            if "%~1"=="open" goto :open
            if "%~1"=="notice" goto :notice
            echo %~1>>"%STUB_LOG%"
            exit /b 0
            :msiexec
            set "FOUND=missing"
            if exist "%~3" set "FOUND=found"
            echo msiexec %~2 %FOUND%>>"%STUB_LOG%"
            exit /b %STUB_EXIT%
            :open
            set "FOUND=missing"
            if exist "%~2" set "FOUND=found"
            echo open %FOUND%>>"%STUB_LOG%"
            exit /b 0
            :notice
            echo notice %RC%>>"%STUB_LOG%"
            exit /b 0
            """.trimIndent() + "\n"
    }
}
