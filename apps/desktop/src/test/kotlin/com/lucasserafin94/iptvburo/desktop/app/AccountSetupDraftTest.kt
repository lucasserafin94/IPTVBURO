package com.lucasserafin94.iptvburo.desktop.app

import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class AccountSetupDraftTest {
    /** "Add profile" opened with the previous profile's name, address and password filled in. */
    @Test
    fun `a finished setup leaves nothing for the next profile`() {
        val draft = AccountSetupDraft()
        val texts =
            listOf(draft.profileName, draft.listLabel, draft.server, draft.username, draft.password, draft.metadataKey)
        texts.forEach { field -> field.value = "typed" }
        draft.avatarIndex.value = 3
        draft.reusedSourceId.value = "list"
        draft.musicPlaylist.value = Path.of("music.m3u")

        draft.reset()

        texts.forEach { field -> assertEquals("", field.value) }
        assertEquals(0, draft.avatarIndex.value)
        assertNull(draft.reusedSourceId.value)
        assertNull(draft.musicPlaylist.value)
    }
}
