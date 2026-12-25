package com.lucasserafin94.iptvburo.desktop.playback

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.nio.file.Path
import kotlin.io.path.readText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class UpscalingTest {
    private fun status(category: String): JsonObject =
        JsonParser.parseString("""{"state":"playing","information":{"category":$category}}""").asJsonObject

    @Test
    fun `the scaler is asked for only when it is wanted`() {
        assertEquals(listOf("--d3d11-upscale-mode=super"), upscalingArguments(true))
        assertEquals(emptyList(), upscalingArguments(false))
    }

    @Test
    fun `an HDR stream is recognised in the language VLC answers in`() {
        assertTrue(status("""{"meta":{},"Stream 0":{"Color primaries":"ITU-R BT.2020"}}""").declaresHdr())
        assertTrue(
            status("""{"meta":{},"Transmissão 0":{"Cores_primárias":"ITU-R BT.2020"}}""").declaresHdr(),
        )
    }

    @Test
    fun `ordinary video keeps the scaler`() {
        assertFalse(status("""{"meta":{},"Stream 0":{"Color primaries":"ITU-R BT.709"}}""").declaresHdr())
        // A release name is not evidence about the picture.
        assertFalse(status("""{"meta":{"filename":"Film BT.2020.mkv"},"Stream 0":{}}""").declaresHdr())
        assertFalse(JsonParser.parseString("""{"state":"stopped"}""").asJsonObject.declaresHdr())
        assertFalse(JsonParser.parseString("""{"information":null}""").asJsonObject.declaresHdr())
    }

    @Test
    fun `the single title player uses the graphics card and multiview leaves the scaler off`() {
        val folder = Path.of("src/main/kotlin/com/lucasserafin94/iptvburo/desktop/playback")
        val overlay = folder.resolve("DesktopPlayerOverlay.kt").readText()
        assertTrue("hardwareDecoding = VlcHardwareDecoding.AUTOMATIC" in overlay)
        assertTrue("sharpUpscaling = true" in overlay)
        assertFalse("sharpUpscaling" in folder.resolve("MultiviewSurface.kt").readText())
    }

    @Test
    fun `VLC is told to answer in English`() {
        assertEquals("en", VLC_ENVIRONMENT["LANGUAGE"])
        val player =
            Path.of("src/main/kotlin/com/lucasserafin94/iptvburo/desktop/playback/VlcDesktopPlayer.kt").readText()
        assertTrue("environment().putAll(VLC_ENVIRONMENT)" in player)
    }
}
