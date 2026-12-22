package com.lucasserafin94.iptvburo.sync

import com.google.gson.Gson

/**
 * Where a device keeps what it needs between syncs: whether it joined a household, and the ledger
 * of what it last agreed with it. Each platform backs this with its own preferences.
 */
interface SyncStateStore {
    var isMember: Boolean

    /** The ledger as [FavoriteSyncSession] wrote it, or null when there is none yet. */
    fun readLedger(): String?

    fun writeLedger(encoded: String)
}

/**
 * One device's side of favourite sync: pairing, and the push-and-pull exchange.
 *
 * Shared by every platform so they cannot drift apart on the rules — when a device counts as a
 * member, when the ledger starts over, how pages are walked. A platform supplies the client (which
 * signs with its own key) and the store, reads its favourites into [FavoriteSync.Local], and applies
 * the [Outcome].
 */
class FavoriteSyncSession(
    private val client: SyncClient,
    private val store: SyncStateStore,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    /** Favourites to apply on this device after an exchange. */
    data class Outcome(
        val add: List<FavoriteSync.Local>,
        val remove: List<FavoriteSync.Local>,
    )

    /**
     * Whether this device has joined a household, as far as it knows.
     *
     * Kept locally so nothing touches the network on a device that never asked for sync: the
     * platforms run their background exchange only while this is true.
     */
    val isMember: Boolean
        get() = store.isMember

    fun status(): SyncResult<SyncStatus> =
        client.status().also { result ->
            if (result is SyncResult.Success) store.isMember = result.value.inGroup
        }

    /** A code for another device to type. Asking for one puts this device in a household. */
    fun invite(): SyncResult<SyncInvite> =
        client.invite().also { result ->
            if (result is SyncResult.Success) store.isMember = true
        }

    /**
     * Joins the household [code] belongs to. The ledger starts over, so this device's favourites
     * are offered to the new household and the household's come down in full.
     */
    fun join(code: String): SyncResult<Int> =
        synchronized(lock) {
            client.join(normaliseCode(code)).also { result ->
                if (result is SyncResult.Success) {
                    saveLedger(FavoriteSync.Ledger())
                    store.isMember = true
                }
            }
        }

    /** Leaves the household. Favourites stay on the device; only the link is cut. */
    fun leave(): SyncResult<Unit> =
        synchronized(lock) {
            client.leave().also { result ->
                if (result is SyncResult.Success) {
                    saveLedger(FavoriteSync.Ledger())
                    store.isMember = false
                }
            }
        }

    /**
     * Forgets the household on this device, without asking the server.
     *
     * For an app being put back to how it was installed: what the ledger remembers belongs to
     * profiles that are gone, and kept, it would turn the emptied device into a household-wide
     * removal. [leave] first where the network allows it.
     */
    fun reset(): Unit =
        synchronized(lock) {
            saveLedger(FavoriteSync.Ledger())
            store.isMember = false
        }

    /**
     * To be called when a profile is deleted here. Its favourites stay with the household, and a
     * new profile of the same name starts from them instead of removing them.
     */
    fun forgetProfile(name: String): Unit =
        synchronized(lock) { saveLedger(FavoriteSync.withoutProfile(loadLedger(), name)) }

    /**
     * One exchange, join or leave at a time. Joining resets the ledger; an exchange running
     * alongside saved the old household's revision over it, and the device then skipped the new
     * household's records and never offered its own.
     */
    private val lock = Any()

    /**
     * Pushes what changed here and pulls what changed elsewhere, page after page.
     *
     * The ledger is saved after every page, so a crash half-way leaves the device asking again only
     * for what it had not yet taken in. For the same reason a page that fails after others were
     * accepted still ends in success, with what those pages brought: the saved ledger says they were
     * applied, so a caller that never saw them would lose an addition for good and push a removal
     * back as a new favourite. What was left goes in the next exchange.
     *
     * Being told the device is no longer in a household ends its membership, which stops the
     * background exchange.
     */
    fun exchange(
        current: Collection<FavoriteSync.Local>,
        localProfiles: Collection<String>,
        stillListed: (FavoriteSync.Local) -> Boolean = { true },
    ): SyncResult<Outcome> = synchronized(lock) { exchangeLocked(current, localProfiles, stillListed) }

    private fun exchangeLocked(
        current: Collection<FavoriteSync.Local>,
        localProfiles: Collection<String>,
        stillListed: (FavoriteSync.Local) -> Boolean,
    ): SyncResult<Outcome> {
        var ledger = FavoriteSync.meetProfiles(loadLedger(), localProfiles)
        val outgoing = FavoriteSync.localChanges(current, ledger, clock(), localProfiles, stillListed)
        val add = mutableListOf<FavoriteSync.Local>()
        val remove = mutableListOf<FavoriteSync.Local>()
        var pending = outgoing.records
        // What this exchange worked out, entry by entry. An entry whose record is pushed goes into
        // the saved ledger only once the server accepted the batch it travelled in: stamping them
        // all up front lost every change past the first page when a later page failed.
        val worked = outgoing.ledger.entries
        val pushed = outgoing.records.mapTo(HashSet(), SyncRecord::key)
        ledger = ledger.copy(entries = ledger.entries + worked.filterKeys { it !in pushed })
        var pages = 0
        while (true) {
            val batch = nextBatch(pending)
            pending = pending.drop(batch.size)
            val page =
                when (val result = client.exchange(ledger.revision, batch)) {
                    is SyncResult.Success -> result.value
                    is SyncResult.Failure -> {
                        if (result.reason == SyncFailure.NOT_IN_GROUP) store.isMember = false
                        if (pages > 0) break
                        return result
                    }
                }
            ledger = ledger.copy(entries = ledger.entries + batch.mapNotNull { sent -> worked[sent.key]?.let { sent.key to it } })
            val incoming = FavoriteSync.applyRemote(page.records, ledger, page.revision, localProfiles)
            // A later page has the last word on a title an earlier one also carried.
            val changed = (incoming.add + incoming.remove).mapTo(HashSet(), FavoriteSync.Local::recordKey)
            add.removeAll { it.recordKey in changed }
            remove.removeAll { it.recordKey in changed }
            add += incoming.add
            remove += incoming.remove
            ledger = incoming.ledger
            saveLedger(ledger)
            pages++
            if ((!page.hasMore && pending.isEmpty()) || pages >= MAX_PAGES) break
        }
        return SyncResult.Success(Outcome(add, remove))
    }

    /** As many of [pending] as one request may carry, by count and by size; at least one. */
    private fun nextBatch(pending: List<SyncRecord>): List<SyncRecord> {
        var bytes = 0
        val fitting =
            pending.take(MAX_PUSH).takeWhile { record ->
                bytes += SyncClient.encodedBytes(record)
                bytes <= MAX_PUSH_BYTES
            }
        return fitting.ifEmpty { pending.take(1) }
    }

    fun loadLedger(): FavoriteSync.Ledger = LedgerCodec.decode(store.readLedger())

    private fun saveLedger(ledger: FavoriteSync.Ledger) {
        runCatching { store.writeLedger(LedgerCodec.encode(ledger)) }
    }

    companion object {
        /** The server's limit per push. */
        private const val MAX_PUSH = 200

        /**
         * The server refuses a body over 32 KB as if it were empty, and 200 ordinary favourites are
         * more than 50 KB. The 2 KB left over hold the device's proof and the rest of the envelope.
         */
        private const val MAX_PUSH_BYTES = 30 * 1024

        /** A household's whole library many times over; stops a misbehaving server looping us. */
        private const val MAX_PAGES = 100

        /** Codes are shown as ABCD-EFGH; people type them with spaces, lower case, or no dash. */
        fun normaliseCode(code: String): String = code.uppercase().filter { it.isLetterOrDigit() }
    }
}

/** The ledger to and from the JSON a store keeps. Anything unreadable decodes to an empty ledger. */
internal object LedgerCodec {
    private val gson = Gson()

    private data class StoredLedger(
        val revision: Long = 0L,
        val entries: List<StoredEntry>? = null,
        val profiles: List<String>? = null,
    )

    private data class StoredEntry(
        val key: String?,
        val profile: String?,
        val identity: String?,
        val title: String?,
        val year: Int?,
        val kind: String?,
        val present: Boolean,
        val changedAt: Long,
        /** Missing in ledgers saved before it existed: read as not held, the side that never deletes. */
        val heldHere: Boolean? = null,
    )

    fun encode(ledger: FavoriteSync.Ledger): String =
        gson.toJson(
            StoredLedger(
                revision = ledger.revision,
                profiles = ledger.profiles?.toList(),
                entries =
                    ledger.entries.map { (key, entry) ->
                        StoredEntry(
                            key = key,
                            profile = entry.favorite.profile,
                            identity = entry.favorite.identityKey,
                            title = entry.favorite.title,
                            year = entry.favorite.year,
                            kind = entry.favorite.kind,
                            present = entry.present,
                            changedAt = entry.changedAtMillis,
                            heldHere = entry.heldHere,
                        )
                    },
            ),
        )

    fun decode(raw: String?): FavoriteSync.Ledger {
        if (raw.isNullOrBlank()) return FavoriteSync.Ledger()
        return runCatching {
            val stored = gson.fromJson(raw, StoredLedger::class.java)
            FavoriteSync.Ledger(
                revision = stored.revision,
                profiles = stored.profiles?.toSet(),
                entries =
                    stored.entries.orEmpty().mapNotNull { entry ->
                        val key = entry.key ?: return@mapNotNull null
                        val favorite =
                            FavoriteSync.Local(
                                profile = entry.profile ?: return@mapNotNull null,
                                identityKey = entry.identity ?: return@mapNotNull null,
                                title = entry.title.orEmpty(),
                                year = entry.year,
                                kind = entry.kind.orEmpty(),
                            )
                        key to FavoriteSync.LedgerEntry(favorite, entry.present, entry.changedAt, entry.heldHere == true)
                    }.toMap(),
            )
        }.getOrDefault(FavoriteSync.Ledger())
    }
}
