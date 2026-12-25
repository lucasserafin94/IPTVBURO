package com.lucasserafin94.iptvburo.desktop.update

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.io.path.readText
import kotlin.test.assertTrue

class GitHubReleaseUpdaterTest {
    @Test
    fun `semantic preview versions are ordered safely`() {
        assertTrue(isNewerVersion("0.2.0-alpha.2", "0.2.0-alpha.1"))
        assertTrue(isNewerVersion("0.2.0", "0.2.0-alpha.9"))
        assertTrue(isNewerVersion("0.3.0-alpha.1", "0.2.9"))
        assertFalse(isNewerVersion("0.1.0", "0.2.0-alpha.2"))
        assertFalse(isNewerVersion("invalid", "0.2.0-alpha.2"))
    }

    /**
     * The upgrade the people testing this build will actually perform.
     *
     * Someone running 2.0.0-alpha.2 must be offered 2.0.0-alpha.3 by "Buscar atualização", and must
     * not be offered the build they are already on. Written with the real numbers rather than the
     * 0.2.x placeholders above, because that is the claim being made to those users.
     */
    @Test
    fun `an alpha 2 install is offered alpha 3 and not itself`() {
        assertTrue(isNewerVersion("2.0.0-alpha.3", "2.0.0-alpha.2"))
        assertFalse(isNewerVersion("2.0.0-alpha.2", "2.0.0-alpha.2"))
        assertFalse(isNewerVersion("2.0.0-alpha.1", "2.0.0-alpha.2"))
        // "2.0" is the *final* 2.0.0, and a final release outranks any preview of the same number,
        // so an alpha must not be offered to someone already on it. Asserted rather than assumed:
        // the first version of this test had it backwards.
        assertFalse(isNewerVersion("2.0.0-alpha.3", "2.0"))
    }

    /**
     * The version the app actually ships as must parse.
     *
     * DESKTOP_VERSION has been written as two numbers — "1.1", then "2.0" — while the parser
     * requires three. An unparseable *current* version made compareVersions return 1 for every
     * candidate, so the updater would have offered the running build to itself as an update, over
     * and over. Nothing in the suite caught it because every existing case used three numbers on
     * both sides.
     */
    @Test
    fun `the shipped version string is comparable`() {
        // The shape, not the value. Pinning the literal made this fail on every legitimate version
        // bump while detecting nothing: the bug it exists for is a version the parser cannot read,
        // and "2.0" is unparseable whatever release it belongs to.
        assertTrue(
            Regex("""^\d+\.\d+\.\d+(-.+)?$""").matches(DESKTOP_VERSION),
            "DESKTOP_VERSION must carry three numbers or the comparator misreads it: '$DESKTOP_VERSION'",
        )
        assertEquals(
            "https://api.github.com/repositories/1325839099/releases?per_page=20",
            DESKTOP_RELEASES_URL,
        )
        assertFalse(
            isNewerVersion(DESKTOP_VERSION, DESKTOP_VERSION),
            "the running build must never be newer than itself — DESKTOP_VERSION is '$DESKTOP_VERSION'",
        )
        assertTrue(isNewerVersion("99.0.0", DESKTOP_VERSION), "a genuinely newer release must still be offered")
        assertFalse(isNewerVersion("0.0.1", DESKTOP_VERSION), "an older release must not be offered")
    }

    /** Two-number versions are what this project writes, so they have to order correctly. */
    @Test
    fun `two-number versions compare like their three-number form`() {
        assertTrue(isNewerVersion("2.0", "1.1"))
        assertFalse(isNewerVersion("1.1", "2.0"))
        assertFalse(isNewerVersion("2.0", "2.0"))
        assertTrue(isNewerVersion("2.0.1", "2.0"))
        assertFalse(isNewerVersion("2.0", "2.0.1"))
    }

    @Test
    fun `release check accepts only a newer installer with github digest`() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody(
                    """
                    [{
                      "draft": false,
                      "prerelease": true,
                      "tag_name": "v0.2.0-alpha.5",
                      "name": "Preview 0.2 alpha 5",
                      "assets": [{
                        "name": "IPTV-BURO-v0.2.0-alpha.5-windows-x64-unsigned.msi",
                        "id": 101,
                        "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v0.2.0-alpha.5/IPTV-BURO-v0.2.0-alpha.5-windows-x64-unsigned.msi",
                        "size": 1234,
                        "digest": "sha256:${"0".repeat(64)}"
                      }]
                    }]
                    """.trimIndent(),
                ),
            )
            val updater =
                GitHubReleaseUpdater(
                    // These releases carry MSIs, so the test plays a Windows machine on every host.
                    installerName = ::isWindowsInstallerName,
                    releasesUrl = server.url("/releases").toString(),
                    currentVersion = "0.2.0-alpha.4",
                )
            val result = updater.check()
            assertIs<UpdateCheckResult.Available>(result)
            assertTrue(result.release.version == "0.2.0-alpha.5")
            val request = server.takeRequest()
            assertEquals("no-cache", request.getHeader("Cache-Control"))
            assertEquals("no-cache", request.getHeader("Pragma"))
        }
    }

    @Test
    fun `stable installs ignore newer unsigned previews`() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody(
                    """
                    [{
                      "draft": false,
                      "prerelease": true,
                      "tag_name": "v2.1.0-alpha.1",
                      "assets": [{
                        "name": "IPTV-BURO-v2.1.0-alpha.1-windows-x64-unsigned.msi",
                        "id": 102,
                        "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v2.1.0-alpha.1/IPTV-BURO-v2.1.0-alpha.1-windows-x64-unsigned.msi",
                        "size": 1234,
                        "digest": "sha256:${"1".repeat(64)}"
                      }]
                    }]
                    """.trimIndent(),
                ),
            )

            val result =
                GitHubReleaseUpdater(
                    // These releases carry MSIs, so the test plays a Windows machine on every host.
                    installerName = ::isWindowsInstallerName,
                    releasesUrl = server.url("/releases").toString(),
                    currentVersion = "2.0.0",
                ).check()

            assertIs<UpdateCheckResult.UpToDate>(result)
        }
    }

    /**
     * Every release so far has been unsigned. Refusing unsigned stable installers left stable
     * installs with no update path at all, so one is taken when no signed installer is published.
     */
    @Test
    fun `stable installs take an unsigned stable installer when no signed one exists`() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody(
                    """
                    [{
                      "draft": false,
                      "prerelease": false,
                      "tag_name": "v2.0.1",
                      "assets": [{
                        "name": "IPTV-BURO-v2.0.1-windows-x64-unsigned.msi",
                        "id": 103,
                        "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v2.0.1/IPTV-BURO-v2.0.1-windows-x64-unsigned.msi",
                        "size": 1234,
                        "digest": "sha256:${"2".repeat(64)}"
                      }]
                    }]
                    """.trimIndent(),
                ),
            )

            val result =
                GitHubReleaseUpdater(
                    // These releases carry MSIs, so the test plays a Windows machine on every host.
                    installerName = ::isWindowsInstallerName,
                    releasesUrl = server.url("/releases").toString(),
                    currentVersion = "2.0.0",
                ).check()

            val available = assertIs<UpdateCheckResult.Available>(result)
            kotlin.test.assertEquals("IPTV-BURO-v2.0.1-windows-x64-unsigned.msi", available.release.assetName)
        }
    }

    /** A Mac takes only the disk image built for its own processor, never the MSI. */
    @Test
    fun `a mac installer name matches only its own architecture`() {
        kotlin.test.assertTrue(isMacInstallerName("IPTV-BURO-v4.3.0-macos-arm64.dmg", "arm64"))
        kotlin.test.assertTrue(isMacInstallerName("IPTV-BURO-v4.3.0-macos-x64-unsigned.dmg", "x64"))
        kotlin.test.assertFalse(isMacInstallerName("IPTV-BURO-v4.3.0-macos-x64.dmg", "arm64"))
        kotlin.test.assertFalse(isMacInstallerName("IPTV-BURO-v4.3.0-windows-x64.msi", "arm64"))
    }

    @Test
    fun `a signed installer is preferred over an unsigned one in the same release`() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody(
                    """
                    [{
                      "draft": false,
                      "prerelease": false,
                      "tag_name": "v2.0.1",
                      "assets": [{
                        "name": "IPTV-BURO-v2.0.1-windows-x64-unsigned.msi",
                        "id": 104,
                        "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v2.0.1/IPTV-BURO-v2.0.1-windows-x64-unsigned.msi",
                        "size": 1234,
                        "digest": "sha256:${"2".repeat(64)}"
                      }, {
                        "name": "IPTV-BURO-v2.0.1-windows-x64.msi",
                        "id": 105,
                        "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v2.0.1/IPTV-BURO-v2.0.1-windows-x64.msi",
                        "size": 1234,
                        "digest": "sha256:${"3".repeat(64)}"
                      }]
                    }]
                    """.trimIndent(),
                ),
            )

            val result =
                GitHubReleaseUpdater(
                    // These releases carry MSIs, so the test plays a Windows machine on every host.
                    installerName = ::isWindowsInstallerName,
                    releasesUrl = server.url("/releases").toString(),
                    currentVersion = "2.0.0",
                ).check()

            val available = assertIs<UpdateCheckResult.Available>(result)
            kotlin.test.assertEquals("IPTV-BURO-v2.0.1-windows-x64.msi", available.release.assetName)
        }
    }

    @Test
    fun `stable installs accept a newer stable installer`() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody(
                    """
                    [{
                      "draft": false,
                      "prerelease": false,
                      "tag_name": "v2.0.1",
                      "assets": [{
                        "name": "IPTV-BURO-v2.0.1-windows-x64.msi",
                        "id": 106,
                        "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v2.0.1/IPTV-BURO-v2.0.1-windows-x64.msi",
                        "size": 1234,
                        "digest": "sha256:${"3".repeat(64)}"
                      }]
                    }]
                    """.trimIndent(),
                ),
            )

            val result =
                GitHubReleaseUpdater(
                    // These releases carry MSIs, so the test plays a Windows machine on every host.
                    installerName = ::isWindowsInstallerName,
                    releasesUrl = server.url("/releases").toString(),
                    currentVersion = "2.0.0",
                ).check()

            assertIs<UpdateCheckResult.Available>(result)
        }
    }

    @Test
    fun `the version-stamped installer wins when a release carries several`() = runBlocking {
        // Real releases ship both the versioned artefact and a legacy name left by the packaging
        // task. Taking the first match meant installing whichever asset GitHub happened to list
        // first, which is not necessarily the build the tag advertises.
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody(
                    """
                    [{
                      "draft": false,
                      "tag_name": "v0.2.0-alpha.9",
                      "name": "Preview",
                      "assets": [
                        {
                          "name": "IPTVBURO-0.2.6.msi",
                          "id": 107,
                          "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v0.2.0-alpha.9/IPTVBURO-0.2.6.msi",
                          "size": 10,
                          "digest": "sha256:${"a".repeat(64)}"
                        },
                        {
                          "name": "IPTV-BURO-v0.2.0-alpha.9-windows-x64.msi",
                          "id": 108,
                          "browser_download_url": "https://github.com/lucasserafin94/IPTVBURO/releases/download/v0.2.0-alpha.9/IPTV-BURO-v0.2.0-alpha.9-windows-x64.msi",
                          "size": 20,
                          "digest": "sha256:${"b".repeat(64)}"
                        }
                      ]
                    }]
                    """.trimIndent(),
                ),
            )
            val updater =
                GitHubReleaseUpdater(
                    // These releases carry MSIs, so the test plays a Windows machine on every host.
                    installerName = ::isWindowsInstallerName,
                    releasesUrl = server.url("/releases").toString(),
                    currentVersion = "0.2.0-alpha.5",
                )

            val result = updater.check()

            val available = assertIs<UpdateCheckResult.Available>(result)
            assertEquals(
                "IPTV-BURO-v0.2.0-alpha.9-windows-x64.msi",
                available.release.assetName,
            )
        }
    }

    @Test
    fun `a download only ever comes from this repository whoever owns it`() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse().setBody(
                    """
                    [{
                      "draft": false,
                      "tag_name": "v99.0.0",
                      "assets": [{
                        "name": "IPTV-BURO-v99.0.0-windows-x64.msi",
                        "id": 109,
                        "browser_download_url": "https://github.com/example/other/releases/download/v99.0.0/IPTV-BURO-v99.0.0-windows-x64.msi",
                        "size": 1234,
                        "digest": "sha256:${"c".repeat(64)}"
                      }]
                    }]
                    """.trimIndent(),
                ),
            )

            val result =
                GitHubReleaseUpdater(
                    // These releases carry MSIs, so the test plays a Windows machine on every host.
                    installerName = ::isWindowsInstallerName,
                    releasesUrl = server.url("/releases").toString(),
                    currentVersion = "2.0.0-alpha.1",
                ).check()

            // The link in the answer names another owner, as every one did after the repository
            // moved. It is not followed: the address is built from the asset's id.
            assertIs<UpdateCheckResult.Available>(result)
            assertEquals(
                "https://api.github.com/repositories/1325839099/releases/assets/109",
                result.release.downloadUrl,
            )
            requireTrustedDownloadUrl(result.release.downloadUrl)
            listOf(
                "https://github.com/example/other/releases/download/v99.0.0/IPTV-BURO-v99.0.0-windows-x64.msi",
                "https://api.github.com/repositories/1/releases/assets/109",
                "https://api.github.com/repositories/1325839099/releases/assets/../../1/releases/assets/109",
                "http://api.github.com/repositories/1325839099/releases/assets/109",
            ).forEach { url ->
                assertTrue(runCatching { requireTrustedDownloadUrl(url) }.isFailure, "must refuse $url")
            }
        }
    }

    @Test
    fun `a build already installed is not offered again`() {
        // The root of the 25/08/2026 report. A 3.3.0 window was still open after 3.4.0 had been
        // installed, so it compared the release against itself and offered an update to a version
        // Windows already had. The installer then met its own ProductCode and refused.
        //
        // The baseline has to be whichever is further ahead — the build running or the one
        // registered — so an update is offered only when it is genuinely newer than what is on the
        // machine.
        assertTrue(isNewerVersion("3.4.0", "3.3.0"), "3.4.0 is newer than a running 3.3.0")
        assertFalse(
            isNewerVersion("3.4.0", "3.4.0"),
            "but not newer than a 3.4.0 already installed, which is the case that failed",
        )

        // The arithmetic above was already right; what was missing is the caller using it against
        // the installed version. Read from the source because the check runs inside a network
        // call, and asserting the arithmetic alone passed while the caller still compared against
        // itself — a test that could not fail.
        val source =
            java.nio.file.Path
                .of("src/main/kotlin/com/lucasserafin94/iptvburo/desktop/update/GitHubReleaseUpdater.kt")
                .readText()
        assertTrue(
            source.contains("val baseline =") && source.contains("installedVersion()"),
            "the baseline has to consider what Windows has registered",
        )
        assertTrue(
            source.contains("isNewerVersion(tag, baseline)"),
            "and the release has to be compared against that baseline, not against the running build",
        )
    }

    @Test
    fun `the installer name that older apps ignore is accepted`() {
        val name = "Windows-IPTV-BURO-v4.6.1-windows-x64-unsigned.msi"
        val acceptedUpTo460 = Regex("(?i)IPTV[-_]?BURO[-_A-Za-z0-9.]*\\.msi")

        assertTrue(isWindowsInstallerName(name))
        assertTrue(!name.matches(acceptedUpTo460), "an app up to 4.6.0 would remove itself installing this")
    }
}
