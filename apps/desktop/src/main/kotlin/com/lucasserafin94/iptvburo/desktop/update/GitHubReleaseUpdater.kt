package com.lucasserafin94.iptvburo.desktop.update

import com.google.gson.JsonParser
import com.lucasserafin94.iptvburo.desktop.build.DESKTOP_RELEASE_VERSION
import com.lucasserafin94.iptvburo.desktop.ui.DesktopStrings
import com.lucasserafin94.iptvburo.desktop.ui.ScreenStrings
import com.lucasserafin94.iptvburo.desktop.user.DesktopLanguage
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.text.Normalizer
import java.time.Duration
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request

const val DESKTOP_VERSION = DESKTOP_RELEASE_VERSION

/**
 * The repository by its GitHub id, which survives a rename or a change of owner.
 *
 * It was addressed as "serafinnike-create/IPTVBURO" until the repository moved to lucasserafin94 in
 * November 2026. GitHub redirected the release list, but every download link in it then named the
 * new owner, the check for the old one refused them all, and no installed build could update.
 */
internal const val DESKTOP_RELEASE_REPOSITORY_ID = 1325839099L
private const val DESKTOP_REPOSITORY_API = "https://api.github.com/repositories/$DESKTOP_RELEASE_REPOSITORY_ID"
internal const val DESKTOP_RELEASES_URL = "$DESKTOP_REPOSITORY_API/releases?per_page=20"
private const val DESKTOP_ASSETS_URL = "$DESKTOP_REPOSITORY_API/releases/assets/"

sealed interface UpdateCheckResult {
    data object UpToDate : UpdateCheckResult
    data class Available(val release: DesktopRelease) : UpdateCheckResult
    data class Failed(val userMessage: String) : UpdateCheckResult
}

data class DesktopRelease(
    val version: String,
    val displayName: String,
    val assetName: String,
    val downloadUrl: String,
    val sizeBytes: Long,
    val sha256: String,
)

class GitHubReleaseUpdater(
    private val client: OkHttpClient =
        OkHttpClient.Builder()
            .connectTimeout(Duration.ofSeconds(15))
            .readTimeout(Duration.ofMinutes(10))
            .followRedirects(true)
            .build(),
    private val releasesUrl: String = DESKTOP_RELEASES_URL,
    private val currentVersion: String = DESKTOP_VERSION,
    private val updatesDirectory: Path = defaultUpdatesDirectory(),
    /**
     * The failure text, in the language the app is running in.
     *
     * Defaulted so the tests can construct an updater without one; the app passes the current
     * language, because this string reaches the user in the update panel.
     */
    private val text: ScreenStrings =
        DesktopStrings.of(DesktopLanguage.PORTUGUESE_BRAZIL).shareStrings.screens,
    private val installerLauncher: (Path) -> Boolean =
        if (com.sun.jna.Platform.isMac()) {
            ::openMacDiskImage
        } else {
            { installer -> launchWindowsInstaller(installer, text.updateKept) }
        },
    /** Which installers this machine can use: the MSI on Windows, this architecture's DMG on a Mac. */
    private val installerName: (String) -> Boolean = ::isInstallerForThisMachine,
) {
    suspend fun check(): UpdateCheckResult =
        withContext(Dispatchers.IO) {
            runCatching {
                val request =
                    Request.Builder()
                        .url(releasesUrl)
                        .header("Accept", "application/vnd.github+json")
                        .header("X-GitHub-Api-Version", "2022-11-28")
                        .header("User-Agent", "IPTV-BURO-Updater/$currentVersion")
                        // The button is an explicit refresh action. Do not let a local or proxy
                        // cache turn it into a check against yesterday's release list.
                        .header("Cache-Control", "no-cache")
                        .header("Pragma", "no-cache")
                        .build()
                client.newCall(request).execute().use { response ->
                    check(response.isSuccessful) { "GitHub responded with ${response.code}" }
                    val releases = JsonParser.parseString(requireNotNull(response.body).string()).asJsonArray
                    // Preview builds are the tester channel and may update to another preview. A
                    // stable build is the customer channel: it must never cross into alpha/beta/rc,
                    // even when that preview has a numerically newer major or minor version.
                    //
                    // Preview MSIs deliberately remain unsigned for now. Keeping the channel
                    // decision here means that exception cannot leak into a stable installation.
                    val runningPreview = isPreviewVersion(currentVersion)
                    // Whichever is further ahead: the build running, or the one Windows has
                    // registered. They differ when a newer build was installed while an older
                    // window stayed open, and comparing against the running one alone offered an
                    // update to a version already installed. Windows refuses that with error 1316
                    // — after the script has already removed the old product, so the download runs,
                    // the removal runs, and nothing is installed. Reported on 25/08/2026.
                    val baseline =
                        installedVersion()
                            ?.takeIf { candidate -> isNewerVersion(candidate, currentVersion) }
                            ?: currentVersion
                    val candidates =
                        releases.mapNotNull { element ->
                            val release = element.asJsonObject
                            if (release["draft"]?.asBoolean == true) return@mapNotNull null
                            val tag = release["tag_name"]?.asString?.removePrefix("v") ?: return@mapNotNull null
                            val previewRelease =
                                release["prerelease"]?.asBoolean == true || isPreviewVersion(tag)
                            if (!runningPreview && previewRelease) return@mapNotNull null
                            if (!isNewerVersion(tag, baseline)) return@mapNotNull null
                            // A release can carry more than one installer: the versioned artefact
                            // and a legacy name from the packaging task. Picking the first match
                            // would sometimes install an older build than the tag advertises, so
                            // the version-stamped asset is preferred explicitly.
                            val verified =
                                release["assets"]?.asJsonArray
                                    ?.map { it.asJsonObject }
                                    ?.filter { candidate ->
                                        candidate["name"]?.asString?.let(installerName) == true &&
                                            candidate["digest"]?.asString?.startsWith("sha256:") == true
                                    }
                                    .orEmpty()
                            // A signed installer whenever the release has one. Without one, the
                            // unsigned MSI is taken on every channel: no release has ever been
                            // signed, and refusing unsigned ones on a stable build meant a stable
                            // install was never offered an update at all — 4.0.0 never saw 4.1.0.
                            // The digest GitHub publishes for the asset is still checked below
                            // before anything runs.
                            val installers =
                                verified.filterNot { isUnsignedPreviewInstaller(it["name"].asString) }
                                    .ifEmpty { verified }
                            val asset =
                                installers.firstOrNull { candidate ->
                                    candidate["name"].asString.contains(tag, ignoreCase = true)
                                } ?: installers.firstOrNull() ?: return@mapNotNull null
                            // Built from the asset's id, never taken from the answer: whatever the
                            // list says, the download can only come from this repository.
                            val assetId = asset["id"]?.asLong ?: return@mapNotNull null
                            DesktopRelease(
                                version = tag,
                                displayName = release["name"]?.asString?.takeIf(String::isNotBlank) ?: "IPTV BURO $tag",
                                assetName = asset["name"].asString,
                                downloadUrl = "$DESKTOP_ASSETS_URL$assetId",
                                sizeBytes = asset["size"]?.asLong ?: 0L,
                                sha256 = asset["digest"].asString.removePrefix("sha256:").lowercase(),
                            )
                        }.sortedWith { left, right -> compareVersions(right.version, left.version) }
                    candidates.firstOrNull()?.let(UpdateCheckResult::Available) ?: UpdateCheckResult.UpToDate
                }
            }.getOrElse {
                UpdateCheckResult.Failed(text.updateCheckFailed)
            }
        }

    /**
     * Downloads the installer, reporting progress as a 0..1 fraction and the bytes read so far.
     *
     * The installer is well over a hundred megabytes, so a caller that shows only "updating…" for
     * several minutes is indistinguishable from one that has hung. The byte count rides along
     * because a percentage alone cannot answer "should I wait": measuring a rate needs the count
     * and the moment it was taken, and only this loop knows both.
     */
    suspend fun download(
        release: DesktopRelease,
        onProgress: (fraction: Float, bytesRead: Long) -> Unit = { _, _ -> },
    ): Result<Path> =
        withContext(Dispatchers.IO) {
            runCatching {
                require(installerName(release.assetName))
                require(release.sha256.matches(Regex("[a-f0-9]{64}")))
                requireTrustedDownloadUrl(release.downloadUrl)
                Files.createDirectories(updatesDirectory)
                val finalFile = updatesDirectory.resolve(release.assetName)
                val temporary = updatesDirectory.resolve("${release.assetName}.part")
                val request =
                    Request.Builder()
                        .url(release.downloadUrl)
                        // Without this the API describes the asset instead of sending it.
                        .header("Accept", "application/octet-stream")
                        .header("User-Agent", "IPTV-BURO-Updater/$currentVersion")
                        .build()
                client.newCall(request).execute().use { response ->
                    check(response.isSuccessful) { "Download failed with ${response.code}" }
                    val body = requireNotNull(response.body)
                    check(body.contentLength() in 1..MAX_INSTALLER_BYTES || body.contentLength() == -1L)
                    var copied = 0L
                    body.byteStream().use { input ->
                        Files.newOutputStream(temporary).use { output ->
                            val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                            while (true) {
                                val read = input.read(buffer)
                                if (read < 0) break
                                copied += read
                                check(copied <= MAX_INSTALLER_BYTES)
                                output.write(buffer, 0, read)
                                // The byte count is reported even when the size is unknown, so the
                                // rate can still be measured; the fraction keeps the meaning it had.
                                val fraction =
                                    if (release.sizeBytes > 0L) {
                                        (copied.toFloat() / release.sizeBytes).coerceIn(0f, 1f)
                                    } else {
                                        0f
                                    }
                                onProgress(fraction, copied)
                            }
                        }
                    }
                }
                check(sha256(temporary) == release.sha256) { "Installer digest mismatch" }
                Files.move(temporary, finalFile, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
                finalFile
            }
        }

    /**
     * Hands a downloaded installer to the system, at the moment the user chose to restart.
     *
     * It used to start the moment the download finished. The Windows script waits only a bounded
     * time for this process to leave and then installs anyway, so a user who had not yet pressed
     * "restart" — the prompt was hidden behind the settings window — had the install run over an
     * open app: files in use, the install failed, the fallback removed the old product, and the
     * machine was left with no app at all. Reported on 23/11/2026.
     */
    fun launchInstaller(installer: Path): Boolean = installerLauncher(installer)

    private companion object {
        const val MAX_INSTALLER_BYTES = 1_000_000_000L

        fun defaultUpdatesDirectory(): Path {
            if (com.sun.jna.Platform.isMac()) {
                return Path.of(System.getProperty("user.home"), "Library", "Caches", "IPTVBURO", "updates")
            }
            val localAppData = System.getenv("LOCALAPPDATA")?.takeIf(String::isNotBlank)
            val root = localAppData?.let(Path::of) ?: Path.of(System.getProperty("user.home"), "AppData", "Local")
            return root.resolve("IPTVBURO").resolve("updates")
        }

        /**
         * Installs the update after this process has exited, then starts the new build.
         *
         * Running msiexec directly while the app is open meant the MSI could not replace files that
         * were in use: it rolled back or deferred to a reboot, so the app restarted on the version
         * it started with and nothing explained why. A detached script waits for the process to go
         * away first, which is the only point at which the install can actually succeed, and it is
         * also what makes an automatic relaunch possible — the app cannot start itself after exit.
         */
        fun launchWindowsInstaller(
            installer: Path,
            keptNotice: String,
        ): Boolean =
            runCatching {
                val script = writeInstallScript(installer, keptNotice)
                ProcessBuilder(
                    "cmd.exe",
                    "/c",
                    "start",
                    "",
                    "/min",
                    "cmd.exe",
                    "/c",
                    script.toAbsolutePath().toString(),
                ).start()
                true
            }.getOrDefault(false)

        fun writeInstallScript(
            installer: Path,
            keptNotice: String,
        ): Path =
            writeUpdateScript(
                installer = installer,
                pid = ProcessHandle.current().pid(),
                launcher = installedLauncher(),
                keptNotice = keptNotice,
            )

        /**
         * The installed executable, so the script can start the version it just installed.
         *
         * The MSI installs per-user into LOCALAPPDATA, not into Program Files, and names the binary
         * IPTVBURO.exe. Resolving from the running process is the reliable route; the fixed paths
         * are only a fallback for a layout this build did not produce.
         */
        private fun installedLauncher(): Path? {
            // resources.dir is <install>/app/resources, so the executable is two levels up.
            val fromRuntime =
                System.getProperty("compose.application.resources.dir")
                    ?.let(Path::of)
                    ?.parent
                    ?.parent
                    ?.resolve(LAUNCHER_NAME)
            val localAppData =
                System.getenv("LOCALAPPDATA")
                    ?.let(Path::of)
                    ?.resolve("IPTVBURO")
                    ?.resolve(LAUNCHER_NAME)
            return listOfNotNull(fromRuntime, localAppData).firstOrNull(Files::isRegularFile)
        }

        const val LAUNCHER_NAME = "IPTVBURO.exe"
    }
}

/**
 * Writes the batch file that performs the swap.
 *
 * Only paths the updater produced are interpolated — the installer inside our own updates directory
 * and the launcher inside the install directory — so no user input reaches the shell. The process is
 * identified by [pid] rather than by window title: a title match would wait on, or act against, an
 * unrelated window with the same name.
 *
 * ## Never leave the machine without the app
 *
 * The script never uninstalls. It used to, as a fallback when the install failed, and every version
 * of that fallback ended up deleting somebody's working app: a cancelled, blocked or unreadable
 * install fails again after the removal. The MSI is a major upgrade that replaces the old product by
 * itself, so any failure now leaves the installed version alone and reopens it.
 *
 * ## No accented path is ever written into the script
 *
 * cmd.exe reads this file in the console's OEM code page, so `C:\Users\João` written here named a
 * folder that does not exist. The installer is addressed as `%~dp0` and the launcher through
 * `%LOCALAPPDATA%`. The lines end in CRLF: with LF alone cmd.exe can lose its place between labels.
 *
 * The script also keeps itself and the downloaded installer when anything goes wrong, so a failed
 * update can be inspected and re-run by hand instead of disappearing without trace.
 *
 * The wait is bounded, and running out of it cancels the update without touching anything.
 */
/** The installed executable's file name, used by the relaunch fallbacks. */
internal const val LAUNCHER_EXE = "IPTVBURO.exe"

internal fun writeUpdateScript(
    installer: Path,
    pid: Long,
    launcher: Path?,
    /** Said when the update did not apply; `%s` is the exit code. See [DesktopStrings]. */
    keptNotice: String = "%s",
    localAppData: Path? = System.getenv("LOCALAPPDATA")?.takeIf(String::isNotBlank)?.let(Path::of),
): Path {
    val script = installer.resolveSibling("apply-update.cmd")
    // The script sits beside the installer, and an installer name is always plain ASCII.
    val installerPath = "%~dp0${installer.fileName}"
    // The launcher is read while the OLD build is running, and a fresh install can land the
    // executable somewhere the old one never looked, so the standard locations are checked too.
    val launchers =
        listOfNotNull(
            launcher?.let { path -> launcherInScript(path, localAppData) },
            """%LOCALAPPDATA%\IPTVBURO\$LAUNCHER_EXE""",
            """%PROGRAMFILES%\IPTVBURO\$LAUNCHER_EXE""",
        ).distinct()

    fun relaunch(startedLabel: String) =
        buildString {
            appendLine("rem Give the installer a moment to release the new executable.")
            appendLine("timeout /t 2 /nobreak >nul")
            launchers.forEach { path ->
                appendLine("if exist \"$path\" (")
                appendLine("  start \"\" \"$path\"")
                appendLine("  goto :$startedLabel")
                appendLine(")")
            }
            append(":$startedLabel")
        }

    // An exit code is not proof: a rolled-back transaction can end quietly, with the product
    // deregistered and the files gone. The one question worth asking is whether the launcher is on
    // disk right now.
    fun ifInstalledGoTo(label: String) =
        launchers.joinToString("\n") { path -> "if exist \"$path\" goto :$label" }

    val text =
        """
        @echo off
        rem Wait for IPTV BURO to exit so the installer can replace files that are in use.
        for /l %%i in (1,1,120) do (
          tasklist /fi "PID eq $pid" | find "$pid" >nul || goto :install
          timeout /t 1 /nobreak >nul
        )
        rem Still running: installing now would fight the open app for its own files and fail.
        rem Nothing has been touched yet, so stop here and keep the installer.
        echo O IPTV BURO ainda esta aberto. A atualizacao foi cancelada sem alterar nada.
        exit /b 2

        :install
        rem 1619 is Windows Installer's own code for a package that cannot be opened.
        set "RC=1619"
        if not exist "$installerPath" goto :failed
        rem A plain install, because this MSI is already a major upgrade: its UpgradeCode is fixed
        rem across builds, its Upgrade table matches every older version, and it runs
        rem RemoveExistingProducts. Windows therefore removes the old product and installs the new
        rem one inside a single transaction, which either succeeds or rolls back to the old build.
        rem
        rem It used to pass REINSTALLMODE=amus, and that is what erased a user's installation on
        rem 21/08/2026. REINSTALLMODE means "repair the installed product", but jpackage mints a new
        rem ProductCode for every build, so it addressed a product that was not installed. Windows
        rem tried to reinstall components already owned by the other ProductCode, failed with error
        rem 1316, and rolled back, deregistering the app.
        echo Atualizando o IPTV BURO...
        msiexec.exe /i "$installerPath" /passive /norestart
        set "RC=%errorlevel%"
        rem 0: installed. 1641 and 3010: installed, Windows wants a restart to finish.
        rem 1638: this exact version is already installed, so the app on disk is the one wanted.
        for %%c in (0 1638 1641 3010) do if "%RC%"=="%%c" goto :verify
        goto :failed

        rem The launcher is checked on disk before anything is deleted or declared done.
        :verify
        ${ifInstalledGoTo("done")}
        goto :removed_and_failed

        :failed
        rem The update did not apply: cancelled, blocked, or the disk is full. This script removed
        rem nothing, so the installed version should still be there. Checked rather than assumed.
        ${ifInstalledGoTo("kept")}
        goto :removed_and_failed

        :kept
        ${relaunch("kept_started")}
        rem In a window of its own, because this one was started minimised.
        start "IPTV BURO" cmd.exe /c "echo ${keptNotice.forBatchFile().replace("%s", "%RC%")}& pause"
        exit /b 1

        :removed_and_failed
        rem The worst case: Windows left no app to relaunch, so say so plainly and leave the
        rem installer where the user can run it. Silently exiting here is what made the app appear
        rem to simply vanish.
        echo.
        echo =====================================================================
        echo  A atualizacao nao pode ser concluida e a versao anterior foi
        echo  removida pelo Windows.
        echo.
        echo  O instalador foi mantido em:
        echo  "$installerPath"
        echo.
        echo  Abra esse arquivo para reinstalar o IPTV BURO.
        echo =====================================================================
        echo.
        rem Opens the folder holding the installer, so the file is one click away rather than a path
        rem the user has to copy out of a console window.
        explorer.exe /select,"$installerPath"
        pause
        exit /b 1

        :done
        ${relaunch("started")}
        rem Deleted only on the verified path, so a failed update always leaves the installer and
        rem this script behind for a retry by hand.
        del "%~f0"
        """
    Files.writeString(script, text.trim().lines().joinToString("\r\n", postfix = "\r\n", transform = String::trim))
    return script
}

/** Plain ASCII, for the code page cmd.exe reads in, and nothing the shell would act on. */
private fun String.forBatchFile(): String =
    Normalizer.normalize(this, Normalizer.Form.NFD)
        .replace("\u00DF", "ss")
        .filter { it.code in 32..126 && it !in "&|<>^\"" }

/**
 * [launcher] as the script may name it: through %LOCALAPPDATA% when it lives there, as it is when
 * plain ASCII, and otherwise null, which leaves the standard locations.
 */
private fun launcherInScript(
    launcher: Path,
    localAppData: Path?,
): String? {
    val absolute = launcher.toAbsolutePath()
    val root = localAppData?.toAbsolutePath()
    val written = if (root != null && absolute.startsWith(root)) "%LOCALAPPDATA%\\${root.relativize(absolute)}" else "$absolute"
    return written.takeIf { path -> path.all { it.code < 128 } }
}

/**
 * The version Windows currently has registered, which is not always the one running.
 *
 * They differ whenever a build is installed while an older copy is still open — which is exactly
 * what happened on 25/08/2026: 3.4.0 was installed at 22:07, a 3.3.0 window stayed open, and at
 * 23:09 that window offered an update to 3.4.0 because it compared against *itself*. The installer
 * then tried to lay 3.4.0 over an already-registered 3.4.0 with the same ProductCode, and Windows
 * refused with error 1316 and status 1603 — the download ran, the removal ran, and nothing was
 * installed.
 *
 * Null when nothing is registered or the value cannot be read, which the caller treats as "no
 * opinion" and falls back to the running version.
 */
internal fun installedVersion(): String? =
    // The registry is Windows'; on a Mac the running build is the installed one.
    if (com.sun.jna.Platform.isMac()) null else UNINSTALL_KEYS.firstNotNullOfOrNull { key ->
        runCatching {
            val process =
                ProcessBuilder("reg", "query", key, "/s", "/f", "IPTVBURO")
                    .redirectErrorStream(true)
                    .start()
            val output = process.inputStream.bufferedReader().use { it.readText() }
            process.waitFor()
            // The value line reads "DisplayVersion    REG_SZ    3.4.0".
            Regex("""DisplayVersion\s+REG_SZ\s+(\S+)""").find(output)?.groupValues?.get(1)
        }.getOrNull()
    }

// This MSI registers under HKLM even though it installs per-user into LOCALAPPDATA. HKCU is searched
// too, since the hive is a packaging detail that could change and querying both costs nothing.
private val UNINSTALL_KEYS =
    listOf(
        "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    )

internal fun isNewerVersion(candidate: String, current: String): Boolean = compareVersions(candidate, current) > 0

/** Whether [version] belongs to the tester channel rather than the stable customer channel. */
internal fun isPreviewVersion(version: String): Boolean = ParsedVersion.parse(version)?.preRelease != null

internal fun compareVersions(left: String, right: String): Int {
    val leftVersion = ParsedVersion.parse(left) ?: return -1
    val rightVersion = ParsedVersion.parse(right) ?: return 1
    for (index in 0..2) {
        val compared = leftVersion.numbers[index].compareTo(rightVersion.numbers[index])
        if (compared != 0) return compared
    }
    if (leftVersion.preRelease == null && rightVersion.preRelease != null) return 1
    if (leftVersion.preRelease != null && rightVersion.preRelease == null) return -1
    return comparePreRelease(leftVersion.preRelease.orEmpty(), rightVersion.preRelease.orEmpty())
}

private data class ParsedVersion(val numbers: List<Int>, val preRelease: String?) {
    companion object {
        /**
         * Parses "2.0", "2.0.1", "v2.0.1" and "0.2.0-alpha.5" alike.
         *
         * The patch number is optional, and that is not cosmetic. This project writes its shipped
         * version with two numbers in older builds — DESKTOP_VERSION was "1.1" and then "2.0" —
         * while the pattern used to demand three. An unparseable *current* version made compareVersions
         * return 1 for every candidate, so the updater offered the running build to itself as an
         * update, repeatedly, and there was no version it would ever consider itself up to date
         * against. A missing patch means zero, which is what "2.0" means.
         */
        fun parse(value: String): ParsedVersion? {
            val match =
                Regex("^v?(\\d+)\\.(\\d+)(?:\\.(\\d+))?(?:-([0-9A-Za-z.-]+))?$").matchEntire(value)
                    ?: return null
            return ParsedVersion(
                numbers =
                    listOf(
                        match.groupValues[1].toInt(),
                        match.groupValues[2].toInt(),
                        match.groupValues[3].toIntOrNull() ?: 0,
                    ),
                preRelease = match.groupValues[4].takeIf(String::isNotBlank),
            )
        }
    }
}

private fun comparePreRelease(left: String, right: String): Int {
    val leftParts = left.split('.', '-')
    val rightParts = right.split('.', '-')
    for (index in 0 until maxOf(leftParts.size, rightParts.size)) {
        val leftPart = leftParts.getOrNull(index) ?: return -1
        val rightPart = rightParts.getOrNull(index) ?: return 1
        val leftNumber = leftPart.toIntOrNull()
        val rightNumber = rightPart.toIntOrNull()
        val compared =
            when {
                leftNumber != null && rightNumber != null -> leftNumber.compareTo(rightNumber)
                leftNumber != null -> -1
                rightNumber != null -> 1
                else -> leftPart.compareTo(rightPart, ignoreCase = true)
            }
        if (compared != 0) return compared
    }
    return 0
}

/**
 * The installer this machine runs.
 *
 * A Mac was offered the Windows MSI — 300 MB downloaded, then "Windows Installer could not be
 * started". It now takes only the DMG built for its own processor: an Intel build on Apple Silicon
 * runs under translation, and an Apple Silicon one on Intel does not run at all.
 */
internal fun isInstallerForThisMachine(value: String): Boolean =
    if (com.sun.jna.Platform.isMac()) {
        isMacInstallerName(value, if (com.sun.jna.Platform.isARM()) "arm64" else "x64")
    } else {
        isWindowsInstallerName(value)
    }

internal fun isMacInstallerName(
    value: String,
    architecture: String,
): Boolean = value.matches(Regex("(?i)IPTV[-_]?BURO[-_A-Za-z0-9.]*-macos-$architecture[-_A-Za-z0-9.]*\\.dmg"))

/**
 * Opens the downloaded disk image in Finder, where the new app is dragged over the old one.
 *
 * A DMG cannot be installed silently the way an MSI can, and copying into /Applications from here
 * would need the user's password for anything installed by another account. Finder's own window is
 * the step every Mac user knows.
 */
private fun openMacDiskImage(path: Path): Boolean =
    runCatching { ProcessBuilder("/usr/bin/open", path.toAbsolutePath().toString()).start().waitFor() == 0 }
        .getOrDefault(false)

internal fun isWindowsInstallerName(value: String): Boolean =
    value.matches(Regex("(?i)IPTV[-_]?BURO[-_A-Za-z0-9.]*\\.msi"))

/** The explicit marker emitted by preview-release.yml when no Authenticode certificate is present. */
private fun isUnsignedPreviewInstaller(value: String): Boolean =
    value.contains("-unsigned", ignoreCase = true)

internal fun requireTrustedDownloadUrl(value: String) {
    require(value.startsWith(DESKTOP_ASSETS_URL))
    require(value.removePrefix(DESKTOP_ASSETS_URL).matches(Regex("[0-9]{1,19}")))
}

private fun sha256(path: Path): String =
    Files.newInputStream(path).use { input ->
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            digest.update(buffer, 0, read)
        }
        digest.digest().joinToString("") { "%02x".format(it) }
    }
