package com.lucasserafin94.iptvburo.desktop

import java.util.prefs.Preferences

/*
 * Values longer than java.util.prefs accepts.
 *
 * One preference value holds at most 8,192 characters and `put` throws above that. The lists the
 * app keeps this way — favourites, reminders, playlists, the sync ledger — have no such limit: at
 * a couple of hundred favourites the click threw, and nothing added after it was ever saved.
 *
 * A short value is stored exactly as it always was, so everything an earlier version wrote reads
 * back unchanged. A long one is cut into pieces under keys of their own, and the original key then
 * holds only a pointer naming them.
 *
 * Writing that pointer is the single step that replaces the old value. The pieces go first, into
 * whichever of the two slots the current value is not using, so a write that is interrupted leaves
 * the previous value whole.
 */

private const val POINTER_PREFIX = "~pieces:"
private val POINTER = Regex("""~pieces:([01]):(\d{1,6})""")

/** One writer or reader at a time: a reader must not follow a pointer whose pieces are being removed. */
private val lock = Any()

private fun pieceKey(
    key: String,
    slot: Int,
    index: Int,
): String = "$key~$slot~$index"

/** The value stored by [putLongText], or by an ordinary `put`. */
internal fun Preferences.getLongText(
    key: String,
    default: String?,
): String? =
    synchronized(lock) {
        val stored = get(key, null) ?: return default
        val (slot, count) = POINTER.matchEntire(stored)?.destructured ?: return stored
        buildString {
            repeat(count.toInt()) { index ->
                append(get(pieceKey(key, slot.toInt(), index), null) ?: return default)
            }
        }
    }

/** Stores [value] whatever its length, replacing the previous one only once it is complete. */
internal fun Preferences.putLongText(
    key: String,
    value: String,
) = synchronized(lock) {
    // A short value that looked like a pointer would be read as one, so it is cut up as well.
    if (value.length <= Preferences.MAX_VALUE_LENGTH && !value.startsWith(POINTER_PREFIX)) {
        put(key, value)
        removePieces(key, slot = 0, from = 0)
        removePieces(key, slot = 1, from = 0)
        return@synchronized
    }
    val current = get(key, null)?.let(POINTER::matchEntire)?.groupValues?.get(1)?.toInt()
    val slot = if (current == 0) 1 else 0
    val pieces = value.chunked(Preferences.MAX_VALUE_LENGTH)
    pieces.forEachIndexed { index, piece -> put(pieceKey(key, slot, index), piece) }
    put(key, "$POINTER_PREFIX$slot:${pieces.size}")
    removePieces(key, slot = 1 - slot, from = 0)
    removePieces(key, slot = slot, from = pieces.size)
}

/** Removes a value stored by [putLongText], pieces included. */
internal fun Preferences.removeLongText(key: String) =
    synchronized(lock) {
        remove(key)
        removePieces(key, slot = 0, from = 0)
        removePieces(key, slot = 1, from = 0)
    }

/** Last piece first, so a removal that is interrupted never leaves a gap that hides the rest. */
private fun Preferences.removePieces(
    key: String,
    slot: Int,
    from: Int,
) {
    var end = from
    while (get(pieceKey(key, slot, end), null) != null) end += 1
    for (index in end - 1 downTo from) remove(pieceKey(key, slot, index))
}
