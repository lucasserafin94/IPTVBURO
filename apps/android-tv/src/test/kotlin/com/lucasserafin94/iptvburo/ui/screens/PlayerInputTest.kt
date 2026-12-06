package com.lucasserafin94.iptvburo.ui.screens

import org.junit.Assert.assertEquals
import org.junit.Test

/** The decisions behind the player's remote keys and volume slider. */
class PlayerInputTest {
    private fun action(
        pictureFocused: Boolean = true,
        controlsVisible: Boolean = false,
        controlsLocked: Boolean = false,
        isControlsKey: Boolean = true,
        isRelease: Boolean = true,
    ) = hiddenControlsKeyAction(pictureFocused, controlsVisible, controlsLocked, isControlsKey, isRelease)

    @Test
    fun `a remote key brings hidden controls back`() {
        assertEquals(HiddenControlsKeyAction.SHOW_CONTROLS, action())
    }

    /** Shown on the press, the release would land on the play button and pause. */
    @Test
    fun `the press that brings them back does nothing else`() {
        assertEquals(HiddenControlsKeyAction.SWALLOW, action(isRelease = false))
    }

    @Test
    fun `every other key goes where it was going`() {
        assertEquals("controls are up", HiddenControlsKeyAction.PASS, action(controlsVisible = true))
        assertEquals("a card over the picture has focus", HiddenControlsKeyAction.PASS, action(pictureFocused = false))
        assertEquals("locked", HiddenControlsKeyAction.PASS, action(controlsLocked = true))
        assertEquals("back, channel and media keys", HiddenControlsKeyAction.PASS, action(isControlsKey = false))
    }

    @Test
    fun `the slider moves the device volume and leaves the player at full`() {
        assertEquals(VolumeLevels(playerGain = 1f, streamIndex = 10), volumeLevels(0.5f, 20, isVolumeFixed = false))
    }

    @Test
    fun `where the device volume is fixed the slider moves the player`() {
        assertEquals(VolumeLevels(playerGain = 0.5f, streamIndex = null), volumeLevels(0.5f, 20, isVolumeFixed = true))
    }
}
