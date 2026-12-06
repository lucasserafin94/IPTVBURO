package com.lucasserafin94.iptvburo.data.repository

import com.lucasserafin94.iptvburo.xtream.XtreamCatalogItem
import com.lucasserafin94.iptvburo.xtream.XtreamContentType
import java.io.Closeable
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File

/**
 * Holds one downloaded catalogue on disk between the provider and the database.
 *
 * The download must finish before the write transaction opens, and a catalogue can have hundreds of
 * thousands of titles: kept in memory it would not fit in the heap of a small television box. The
 * file is in the app's private cache, carries no credentials, and goes when this is closed.
 */
internal class XtreamCatalogSpool(
    directory: File = File(System.getProperty("java.io.tmpdir").orEmpty()),
) : Closeable {
    private val file: File
    private val output: DataOutputStream

    var size = 0
        private set

    init {
        // What an import killed half way left behind. A running one is never this old.
        val abandonedBefore = System.currentTimeMillis() - ABANDONED_AFTER_MILLIS
        directory
            .listFiles { candidate -> candidate.name.startsWith(PREFIX) && candidate.lastModified() < abandonedBefore }
            ?.forEach(File::delete)
        file = File.createTempFile(PREFIX, null, directory)
        output = DataOutputStream(file.outputStream().buffered())
    }

    fun add(item: XtreamCatalogItem) {
        output.writeText(item.providerId)
        output.writeText(item.name)
        output.writeInt(item.contentType.ordinal)
        output.writeInt(item.categoryIds.size)
        item.categoryIds.forEach { id -> output.writeText(id) }
        output.writeOptional(item.containerExtension) { writeText(it) }
        output.writeOptional(item.artworkUrl) { writeText(it) }
        output.writeOptional(item.year) { writeInt(it) }
        output.writeOptional(item.rating) { writeDouble(it) }
        output.writeOptional(item.addedAtEpochSeconds) { writeLong(it) }
        output.writeOptional(item.catchUpDays) { writeInt(it) }
        size += 1
    }

    /** Every item, in the order it was added, at most [batchSize] of them in memory at a time. */
    fun forEachBatch(
        batchSize: Int,
        action: (List<XtreamCatalogItem>) -> Unit,
    ) {
        output.flush()
        DataInputStream(file.inputStream().buffered()).use { input ->
            var left = size
            while (left > 0) {
                val count = minOf(batchSize, left)
                action(List(count) { input.readItem() })
                left -= count
            }
        }
    }

    override fun close() {
        runCatching { output.close() }
        file.delete()
    }

    private fun DataInputStream.readItem() =
        XtreamCatalogItem(
            providerId = readText(),
            name = readText(),
            contentType = XtreamContentType.entries[readInt()],
            categoryIds = List(readInt()) { readText() },
            containerExtension = readOptional { readText() },
            artworkUrl = readOptional { readText() },
            year = readOptional { readInt() },
            rating = readOptional { readDouble() },
            addedAtEpochSeconds = readOptional { readLong() },
            catchUpDays = readOptional { readInt() },
        )

    // Not writeUTF, which refuses a text over 64 KB: the provider decides how long these are.
    private fun DataOutputStream.writeText(value: String) {
        val bytes = value.toByteArray()
        writeInt(bytes.size)
        write(bytes)
    }

    private fun DataInputStream.readText(): String = String(ByteArray(readInt()).also(::readFully))

    private inline fun <T : Any> DataOutputStream.writeOptional(
        value: T?,
        writeValue: DataOutputStream.(T) -> Unit,
    ) {
        writeBoolean(value != null)
        if (value != null) writeValue(value)
    }

    private inline fun <T : Any> DataInputStream.readOptional(readValue: DataInputStream.() -> T): T? =
        if (readBoolean()) readValue() else null

    private companion object {
        const val PREFIX = "buro-catalogue-"
        const val ABANDONED_AFTER_MILLIS = 24L * 60 * 60 * 1_000
    }
}
