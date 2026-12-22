package com.lucasserafin94.iptvburo.playlist

import java.io.BufferedInputStream
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.util.zip.GZIPInputStream
import org.xmlpull.v1.XmlPullParser
import org.xmlpull.v1.XmlPullParserFactory

/** One programme from an XMLTV guide, tied to a channel by the id the playlist uses. */
data class XmltvProgramme(
    /** Matches a playlist entry's `tvg-id`; that is the only join between the two files. */
    val channelId: String,
    val title: String,
    val description: String?,
    val startEpochSeconds: Long,
    val endEpochSeconds: Long,
)

/**
 * Reads an XMLTV guide without holding it in memory.
 *
 * These files are big — a week of a few hundred channels runs to tens of megabytes, and several
 * hundred once uncompressed — so the document is never materialised. Each programme is handed to a
 * callback and forgotten, which is the same shape the catalogue parser uses for the same reason.
 *
 * Only what the guide screen shows is read: the channel id, the title, the description and the two
 * times. Everything else in the format — credits, icons, ratings, star ratings, episode numbering —
 * is skipped rather than parsed and discarded, because parsing it would cost time on every element
 * of a file this size.
 */
object XmltvParser {
    /**
     * Parses [input], calling [onProgramme] for each entry that has everything it needs.
     *
     * Gzip is detected from the first two bytes rather than from the file name or the content type:
     * providers serve `.xml.gz` under `.xml` often enough that trusting either produces a parser
     * error on what is actually a valid file.
     *
     * @param maximumProgrammes a ceiling, so a malformed or hostile file cannot fill memory through
     *   the callback. Reached quietly: a truncated guide is better than none.
     * @param maximumDecompressedBytes a ceiling on the bytes read **after** gzip decompression.
     *   A caller's own byte limit applies to the compressed stream, and a small `.gz` can expand a
     *   thousandfold — forty kilobytes of gzip is a perfectly good four-hundred-megabyte XML — so
     *   the compressed ceiling alone does not bound what the parser actually reads. Exceeding the
     *   ceiling throws [XmltvDecompressedLimitExceededException] (possibly wrapped by the XML
     *   reader) rather than returning a quietly truncated guide: a guide cut short mid-document is
     *   indistinguishable from a complete one, and the caller decides what partial data is worth.
     * @return how many programmes were handed over.
     */
    fun parse(
        input: InputStream,
        maximumProgrammes: Int = DEFAULT_MAXIMUM_PROGRAMMES,
        maximumDecompressedBytes: Long = DEFAULT_MAXIMUM_DECOMPRESSED_BYTES,
        onProgramme: (XmltvProgramme) -> Unit,
    ): Int {
        require(maximumProgrammes > 0) { "maximumProgrammes must be positive" }
        require(maximumDecompressedBytes > 0) { "maximumDecompressedBytes must be positive" }
        val buffered = BufferedInputStream(input, BUFFER_BYTES)
        val decompressed = if (buffered.looksGzipped()) GZIPInputStream(buffered) else buffered
        val bounded = DecompressedBytesLimitedInputStream(decompressed, maximumDecompressedBytes)

        val reader = newSecureParser()
        // Null encoding: the parser reads it from the XML declaration, as StAX did.
        reader.setInput(AmpersandRepairingInputStream(bounded), null)
        var emitted = 0
        try {
            var event = reader.eventType
            while (event != XmlPullParser.END_DOCUMENT && emitted < maximumProgrammes) {
                if (event == XmlPullParser.START_TAG && reader.name == "programme") {
                    reader.readProgramme()?.let { programme ->
                        onProgramme(programme)
                        emitted += 1
                    }
                }
                event = reader.next()
            }
        } finally {
            runCatching { bounded.close() }
        }
        return emitted
    }

    /**
     * The two attributes and two child elements a programme needs, or null when any is missing.
     *
     * A programme without both times cannot be placed on a schedule, and one without a channel
     * cannot be attached to anything — so an incomplete entry is dropped rather than guessed at.
     * Guides in the wild carry plenty of them.
     */
    private fun XmlPullParser.readProgramme(): XmltvProgramme? {
        val channelId = getAttributeValue(null, "channel")?.trim().orEmpty()
        val start = parseXmltvTime(getAttributeValue(null, "start"))
        val stop = parseXmltvTime(getAttributeValue(null, "stop"))

        var title: String? = null
        var description: String? = null
        var depth = 1
        while (depth > 0) {
            when (next()) {
                XmlPullParser.START_TAG -> {
                    depth += 1
                    when (name) {
                        // The first of each wins. A guide repeats these per language, and the
                        // first is the file's own preferred one; picking the last would silently
                        // prefer whichever translation happens to be ordered last.
                        //
                        // nextText() consumes through the end tag, so the depth it added is given
                        // back here.
                        "title" -> {
                            val text = nextText()
                            if (title == null) title = text.trim().takeIf(String::isNotEmpty)
                            depth -= 1
                        }
                        "desc" -> {
                            val text = nextText()
                            if (description == null) description = text.trim().takeIf(String::isNotEmpty)
                            depth -= 1
                        }
                        else -> Unit
                    }
                }
                XmlPullParser.END_TAG -> depth -= 1
                XmlPullParser.END_DOCUMENT -> break
                else -> Unit
            }
        }

        if (channelId.isEmpty() || title == null || start == null || stop == null) return null
        // A programme that ends before it starts is a broken row, and drawing it would produce a
        // negative duration on the schedule.
        if (stop <= start) return null
        return XmltvProgramme(
            channelId = channelId.take(MAX_FIELD_LENGTH),
            title = title.take(MAX_FIELD_LENGTH),
            description = description?.take(MAX_DESCRIPTION_LENGTH),
            startEpochSeconds = start,
            endEpochSeconds = stop,
        )
    }

    /**
     * XMLTV time: `YYYYMMDDHHMM`, usually with `SS`, followed by an optional ` +HHMM` offset.
     *
     * The offset is part of the format and is not optional in practice — a guide without one is
     * being read in whichever zone the reader happens to sit in, which is how a schedule ends up
     * three hours out. When it is absent this assumes UTC and says so here rather than silently
     * using the machine's zone, because a wrong-but-consistent guide is easier to recognise than
     * one that shifts with the reader.
     */
    internal fun parseXmltvTime(value: String?): Long? {
        val text = value?.trim()?.takeIf(String::isNotEmpty) ?: return null
        val digits = text.takeWhile(Char::isDigit)
        // Seconds are optional in the format.
        if (digits.length < 14 && digits.length != 12) return null

        val year = digits.substring(0, 4).toIntOrNull() ?: return null
        val month = digits.substring(4, 6).toIntOrNull() ?: return null
        val day = digits.substring(6, 8).toIntOrNull() ?: return null
        val hour = digits.substring(8, 10).toIntOrNull() ?: return null
        val minute = digits.substring(10, 12).toIntOrNull() ?: return null
        val second = digits.drop(12).take(2).ifEmpty { "0" }.toIntOrNull() ?: return null

        val offsetSeconds =
            text.drop(digits.length).trim().takeIf(String::isNotEmpty)?.let { raw ->
                val sign = if (raw.startsWith("-")) -1 else 1
                val body = raw.removePrefix("+").removePrefix("-").replace(":", "")
                if (body.length < 4) return@let null
                val offsetHours = body.substring(0, 2).toIntOrNull() ?: return@let null
                val offsetMinutes = body.substring(2, 4).toIntOrNull() ?: return@let null
                sign * (offsetHours * 3600L + offsetMinutes * 60L)
            } ?: 0L

        return runCatching {
            java.time.LocalDateTime
                .of(year, month, day, hour, minute, second)
                .toEpochSecond(java.time.ZoneOffset.UTC) - offsetSeconds
        }.getOrNull()
    }

    /**
     * A pull parser that will not fetch anything or expand anything.
     *
     * An XMLTV file is downloaded from whatever address a playlist names, so it is untrusted input.
     * External entities are how such a file reads local files or reaches the network on the
     * reader's behalf, and entity expansion is how a few kilobytes becomes gigabytes of memory.
     * With document declarations left unprocessed (the XmlPull default, stated here so it cannot
     * drift) a DTD defines nothing, and any entity it would have declared fails to resolve
     * instead of expanding.
     *
     * XmlPull rather than StAX because Android has no `javax.xml.stream`. The StAX version
     * compiled, failed on every Android device with a class that does not exist there, and the
     * caller's error handling swallowed it: the phone and the television never had an XMLTV guide,
     * and the minified release build would not link at all. Android ships an XmlPull
     * implementation in the platform; the desktop brings kXML2 for the same interface.
     */
    private fun newSecureParser(): XmlPullParser {
        val parser =
            runCatching { XmlPullParserFactory.newInstance().newPullParser() }
                .getOrElse {
                    // A plain JVM without the factory's service file still finds kXML2 directly.
                    Class.forName("org.kxml2.io.KXmlParser").getDeclaredConstructor().newInstance() as XmlPullParser
                }
        // kXML (on Android and the desktop alike) never processes a document declaration and
        // refuses even to be told so, so the request is best-effort; the hostile-DTD tests are
        // what actually hold the line.
        runCatching { parser.setFeature(XmlPullParser.FEATURE_PROCESS_DOCDECL, false) }
        check(!parser.getFeature(XmlPullParser.FEATURE_PROCESS_DOCDECL)) { "XML parser would process DTDs" }
        parser.setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, false)
        return parser
    }

    /** The gzip magic number, read without consuming it. */
    private fun BufferedInputStream.looksGzipped(): Boolean {
        mark(2)
        val first = read()
        val second = read()
        reset()
        return first == 0x1f && second == 0x8b
    }

    private const val BUFFER_BYTES = 64 * 1024

    /**
     * Enough for a fortnight of a large provider, and short of what would exhaust memory.
     *
     * A guide of five hundred channels at forty programmes a day for two weeks is about 280,000.
     */
    const val DEFAULT_MAXIMUM_PROGRAMMES = 400_000

    /**
     * Ceiling on the decompressed size of a guide, matching the largest compressed body the
     * Xtream client will accept. A real fortnight guide is tens of megabytes; half a gigabyte of
     * XML is either a malfunctioning panel or a hostile one, and reading further helps neither.
     */
    const val DEFAULT_MAXIMUM_DECOMPRESSED_BYTES = 512L * 1024L * 1024L

    private const val MAX_FIELD_LENGTH = 300
    private const val MAX_DESCRIPTION_LENGTH = 2_000
}

/**
 * The decompressed byte ceiling of an XMLTV guide was exceeded.
 *
 * Carries no content from the file: a guide is downloaded from whatever address a playlist names,
 * and anything it contains is untrusted.
 */
class XmltvDecompressedLimitExceededException(
    val maximumBytes: Long,
) : IOException("XMLTV guide exceeds the configured decompressed byte limit ($maximumBytes bytes).")

/**
 * Counts bytes after any decompression and refuses to read past the ceiling.
 *
 * Same shape as the byte-limited streams the other packages carry, duplicated deliberately rather
 * than shared: the packages must not depend on each other for an internal safety detail.
 */
private class DecompressedBytesLimitedInputStream(
    delegate: InputStream,
    private val maximumBytes: Long,
) : FilterInputStream(delegate) {
    private var bytesRead = 0L

    override fun read(): Int {
        if (bytesRead >= maximumBytes) return probeOverflow()
        val value = super.read()
        if (value >= 0) bytesRead += 1
        return value
    }

    override fun read(
        buffer: ByteArray,
        offset: Int,
        length: Int,
    ): Int {
        if (length == 0) return 0
        if (bytesRead >= maximumBytes) return probeOverflow()
        val allowed = minOf(length.toLong(), maximumBytes - bytesRead).toInt()
        val count = super.read(buffer, offset, allowed)
        if (count > 0) bytesRead += count
        return count
    }

    private fun probeOverflow(): Int {
        val value = super.read()
        if (value == -1) return -1
        throw XmltvDecompressedLimitExceededException(maximumBytes)
    }
}

/**
 * Makes a hand-made guide readable: `Tom & Jerry` and `&eacute;` are errors to an XML parser, and
 * one of them would end the guide where it stands.
 *
 * On bytes, because the encoding is only known once the parser has read the declaration; every
 * encoding a guide is served in writes these characters as ASCII, except UTF-16, which passes
 * through untouched. An entity the document declares for itself becomes its own text: nothing here
 * expands or fetches anything.
 */
private class AmpersandRepairingInputStream(
    private val source: InputStream,
) : InputStream() {
    private val chunk = ByteArray(CHUNK_BYTES)
    private var at = 0
    private var end = 0
    private var started = false
    private var passThrough = false

    private var pending = ByteArray(0)
    private var pendingAt = 0

    private var openMatched = 0
    private var insideCdata = false
    private var closingBrackets = 0

    override fun read(): Int {
        val single = ByteArray(1)
        return if (read(single, 0, 1) == -1) -1 else single[0].toInt() and 0xFF
    }

    override fun read(
        buffer: ByteArray,
        offset: Int,
        length: Int,
    ): Int {
        if (length == 0) return 0
        if (!started) {
            started = true
            ensure(2)
            passThrough = end - at >= 2 && isUtf16(chunk[0].toInt() and 0xFF, chunk[1].toInt() and 0xFF)
        }
        var written = 0
        while (written < length) {
            if (pendingAt < pending.size) {
                buffer[offset + written++] = pending[pendingAt++]
                continue
            }
            // What is ready goes out before waiting for more.
            if (at == end && (written > 0 || !ensure(1))) break
            val next = chunk[at]
            if (next == AMPERSAND && !insideCdata && !passThrough) {
                pending = reference()
                pendingAt = 0
                continue
            }
            at += 1
            if (!passThrough) trackCdata(next)
            buffer[offset + written++] = next
        }
        return if (written == 0) -1 else written
    }

    override fun close() = source.close()

    /** What the ampersand at [at] is written as; the bytes it stands for are consumed. */
    private fun reference(): ByteArray {
        ensure(MAX_REFERENCE_BYTES)
        val limit = minOf(end, at + MAX_REFERENCE_BYTES)
        val semicolon = (at + 1 until limit).firstOrNull { chunk[it] == SEMICOLON }
        val name = semicolon?.let { String(chunk, at + 1, it - at - 1, Charsets.ISO_8859_1) }
        val codePoint = name?.let(HTML_ENTITIES::get)
        if (semicolon != null && codePoint != null) {
            at = semicolon + 1
            return "&#$codePoint;".toByteArray(Charsets.ISO_8859_1)
        }
        at += 1
        val valid = name != null && (name in XML_ENTITIES || isCharacterReference(name))
        return if (valid) byteArrayOf(AMPERSAND) else ESCAPED_AMPERSAND
    }

    private fun isCharacterReference(name: String): Boolean {
        if (!name.startsWith("#")) return false
        val hexadecimal = name.startsWith("#x")
        val digits = name.drop(if (hexadecimal) 2 else 1)
        if (digits.isEmpty() || !digits.all(Char::isLetterOrDigit)) return false
        val value = digits.toIntOrNull(if (hexadecimal) 16 else 10) ?: return false
        return value in 1..Character.MAX_CODE_POINT
    }

    private fun trackCdata(byte: Byte) {
        if (insideCdata) {
            if (byte == GREATER_THAN && closingBrackets >= 2) insideCdata = false
            closingBrackets = if (byte == RIGHT_BRACKET) closingBrackets + 1 else 0
            return
        }
        openMatched =
            when (byte) {
                CDATA_OPEN[openMatched] -> openMatched + 1
                CDATA_OPEN[0] -> 1
                else -> 0
            }
        if (openMatched == CDATA_OPEN.size) {
            insideCdata = true
            openMatched = 0
            closingBrackets = 0
        }
    }

    /** Reads until [count] bytes are ahead or the input ends; true when anything is ahead. */
    private fun ensure(count: Int): Boolean {
        if (at + count > chunk.size || at == end) {
            chunk.copyInto(chunk, 0, at, end)
            end -= at
            at = 0
        }
        while (end - at < count) {
            val read = source.read(chunk, end, chunk.size - end)
            if (read == -1) break
            end += read
        }
        return end > at
    }

    private fun isUtf16(
        first: Int,
        second: Int,
    ): Boolean = first == 0 || second == 0 || (first == 0xFE && second == 0xFF) || (first == 0xFF && second == 0xFE)

    private companion object {
        const val CHUNK_BYTES = 16 * 1024

        /** `&`, the longest name or number below, and `;`. */
        const val MAX_REFERENCE_BYTES = 12
        const val AMPERSAND = '&'.code.toByte()
        const val SEMICOLON = ';'.code.toByte()
        const val GREATER_THAN = '>'.code.toByte()
        const val RIGHT_BRACKET = ']'.code.toByte()
        val ESCAPED_AMPERSAND = "&amp;".toByteArray(Charsets.ISO_8859_1)
        val CDATA_OPEN = "<![CDATA[".toByteArray(Charsets.ISO_8859_1)
        val XML_ENTITIES = setOf("amp", "lt", "gt", "quot", "apos")

        /** The HTML names for U+00A0 to U+00FF, in order, and the punctuation text is written with. */
        val HTML_ENTITIES: Map<String, Int> =
            (
                "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr " +
                    "deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
                    "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml " +
                    "ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
                    "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml " +
                    "eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
            ).split(' ').withIndex().associate { (index, name) -> name to 0xA0 + index } +
                mapOf(
                    "ndash" to 0x2013,
                    "mdash" to 0x2014,
                    "lsquo" to 0x2018,
                    "rsquo" to 0x2019,
                    "sbquo" to 0x201A,
                    "ldquo" to 0x201C,
                    "rdquo" to 0x201D,
                    "bdquo" to 0x201E,
                    "bull" to 0x2022,
                    "hellip" to 0x2026,
                    "euro" to 0x20AC,
                    "trade" to 0x2122,
                    "OElig" to 0x152,
                    "oelig" to 0x153,
                )
    }
}
