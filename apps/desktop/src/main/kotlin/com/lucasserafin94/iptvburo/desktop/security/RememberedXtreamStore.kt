package com.lucasserafin94.iptvburo.desktop.security

import com.sun.jna.Platform
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.Arrays

/**
 * Remembers one Xtream connection between Windows launches.
 *
 * The payload is protected with Windows DPAPI for the current OS user before it reaches disk.
 * Nothing is persisted on unsupported platforms, and [clear] is called by the explicit
 * "Encerrar sessao" action.
 */
class RememberedXtreamStore internal constructor(
    private val file: Path,
    private val legacyFile: Path? = null,
) {
    constructor() : this(defaultFile(), legacyDefaultFile())

    fun save(
        server: CharArray,
        username: CharArray,
        password: CharArray,
        stalkerPortal: Boolean = false,
    ) {
        if (!LocalSecretProtector.isAvailable) return
        require(server.size in 1..MAX_SERVER_CHARS)
        require(username.size in 1..MAX_CREDENTIAL_CHARS)
        require(password.size in 1..MAX_CREDENTIAL_CHARS)

        val plaintext = encode(server, username, password, stalkerPortal)
        var protected = ByteArray(0)
        try {
            protected = LocalSecretProtector.protect(plaintext)
            require(protected.size <= MAX_PROTECTED_BYTES)
            Files.createDirectories(file.parent)
            val temporary = file.resolveSibling("${file.fileName}.tmp")
            Files.write(
                temporary,
                protected,
                StandardOpenOption.CREATE,
                StandardOpenOption.TRUNCATE_EXISTING,
                StandardOpenOption.WRITE,
            )
            try {
                Files.move(
                    temporary,
                    file,
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(temporary, file, StandardCopyOption.REPLACE_EXISTING)
            }
            legacyFile?.takeIf { it != file }?.let { runCatching { Files.deleteIfExists(it) } }
        } finally {
            Arrays.fill(plaintext, ZERO_BYTE)
            Arrays.fill(protected, ZERO_BYTE)
        }
    }

    fun load(): XtreamLoginInput? {
        if (!LocalSecretProtector.isAvailable) return null
        val sourceFile = sourceFileAfterMigration() ?: return null
        val protected = runCatching { Files.readAllBytes(sourceFile) }.getOrNull() ?: return null
        if (protected.isEmpty() || protected.size > MAX_PROTECTED_BYTES) {
            Arrays.fill(protected, ZERO_BYTE)
            clear()
            return null
        }

        var plaintext = ByteArray(0)
        return try {
            plaintext = LocalSecretProtector.unprotect(protected)
            decode(plaintext)
        } catch (_: RuntimeException) {
            clear()
            null
        } finally {
            Arrays.fill(protected, ZERO_BYTE)
            Arrays.fill(plaintext, ZERO_BYTE)
        }
    }

    fun clear() {
        runCatching { Files.deleteIfExists(file) }
        legacyFile?.takeIf { it != file }?.let { runCatching { Files.deleteIfExists(it) } }
    }

    private fun sourceFileAfterMigration(): Path? {
        if (Files.isRegularFile(file)) return file
        val legacy = legacyFile?.takeIf(Files::isRegularFile) ?: return null
        runCatching {
            Files.createDirectories(file.parent)
            try {
                Files.move(legacy, file, StandardCopyOption.ATOMIC_MOVE)
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(legacy, file, StandardCopyOption.REPLACE_EXISTING)
            }
        }
        return when {
            Files.isRegularFile(file) -> file
            Files.isRegularFile(legacy) -> legacy
            else -> null
        }
    }

    private fun encode(
        server: CharArray,
        username: CharArray,
        password: CharArray,
        stalkerPortal: Boolean,
    ): ByteArray =
        ByteArrayOutputStream().use { bytes ->
            DataOutputStream(bytes).use { output ->
                output.writeInt(if (stalkerPortal) PORTAL_FORMAT_VERSION else FORMAT_VERSION)
                output.writeUTF(server.concatToString())
                output.writeUTF(username.concatToString())
                output.writeUTF(password.concatToString())
            }
            bytes.toByteArray()
        }

    private fun decode(plaintext: ByteArray): XtreamLoginInput =
        DataInputStream(ByteArrayInputStream(plaintext)).use { input ->
            val version = input.readInt()
            require(version == FORMAT_VERSION || version == PORTAL_FORMAT_VERSION)
            val server = input.readUTF().toCharArray()
            val username = input.readUTF().toCharArray()
            val password = input.readUTF().toCharArray()
            require(server.size in 1..MAX_SERVER_CHARS)
            require(username.size in 1..MAX_CREDENTIAL_CHARS)
            require(password.size in 1..MAX_CREDENTIAL_CHARS)
            require(input.available() == 0)
            XtreamLoginInput(server, username, password, stalkerPortal = version == PORTAL_FORMAT_VERSION)
        }

    override fun toString(): String = "RememberedXtreamStore(<redacted>)"

    private companion object {
        const val FORMAT_VERSION = 1

        /**
         * The same fields, for a Stalker portal.
         *
         * A version of its own rather than a flag added to every file: an Xtream list is written
         * byte for byte as before, so an older build still reads it instead of erasing it.
         */
        const val PORTAL_FORMAT_VERSION = 2
        const val MAX_SERVER_CHARS = 2_048
        const val MAX_CREDENTIAL_CHARS = 512
        const val MAX_PROTECTED_BYTES = 32 * 1_024
        const val ZERO_BYTE: Byte = 0

        fun defaultFile(): Path {
            return com.lucasserafin94.iptvburo.desktop.DesktopStorage.localData().resolve("remembered-source.dpapi")
        }

        fun legacyDefaultFile(): Path {
            return com.lucasserafin94.iptvburo.desktop.DesktopStorage.legacyLocalData().resolve("remembered-source.dpapi")
        }
    }
}
