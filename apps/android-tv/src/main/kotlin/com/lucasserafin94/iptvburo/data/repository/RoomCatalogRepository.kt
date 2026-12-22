package com.lucasserafin94.iptvburo.data.repository

import com.lucasserafin94.iptvburo.core.logging.AppLogger
import com.lucasserafin94.iptvburo.data.local.IptvBuroDatabase
import com.lucasserafin94.iptvburo.data.local.dao.CategoryDao
import com.lucasserafin94.iptvburo.data.local.dao.ChannelDao
import com.lucasserafin94.iptvburo.data.local.dao.SourceDao
import com.lucasserafin94.iptvburo.data.local.entity.CategoryEntity
import com.lucasserafin94.iptvburo.data.local.entity.ChannelEntity
import com.lucasserafin94.iptvburo.data.local.entity.SourceEntity
import com.lucasserafin94.iptvburo.data.mapper.PlaylistEntityMapper
import com.lucasserafin94.iptvburo.data.mapper.toDomain
import com.lucasserafin94.iptvburo.data.security.ChannelFieldCipher
import com.lucasserafin94.iptvburo.data.security.SourceConnectionStore
import com.lucasserafin94.iptvburo.di.IoDispatcher
import com.lucasserafin94.iptvburo.domain.model.CatalogContentType
import com.lucasserafin94.iptvburo.domain.model.ProviderText
import com.lucasserafin94.iptvburo.domain.model.Category
import com.lucasserafin94.iptvburo.domain.model.Channel
import com.lucasserafin94.iptvburo.domain.model.Episode
import com.lucasserafin94.iptvburo.domain.model.MovieDetails
import com.lucasserafin94.iptvburo.domain.model.SeriesDetails
import com.lucasserafin94.iptvburo.domain.model.Source
import com.lucasserafin94.iptvburo.domain.model.SourceType
import com.lucasserafin94.iptvburo.playlist.M3uParser
import com.lucasserafin94.iptvburo.playlist.M3uParseSummary
import com.lucasserafin94.iptvburo.xtream.XtreamCatalogItem
import com.lucasserafin94.iptvburo.stalker.StalkerCatalogItem
import com.lucasserafin94.iptvburo.stalker.StalkerClient
import com.lucasserafin94.iptvburo.stalker.StalkerClientException
import com.lucasserafin94.iptvburo.stalker.StalkerContentType
import com.lucasserafin94.iptvburo.stalker.StalkerCredentials
import com.lucasserafin94.iptvburo.stalker.StalkerFailureReason
import com.lucasserafin94.iptvburo.stalker.StalkerMacAddress
import com.lucasserafin94.iptvburo.xtream.XtreamClient
import com.lucasserafin94.iptvburo.xtream.XtreamContentType
import com.lucasserafin94.iptvburo.xtream.XtreamCredentials
import com.lucasserafin94.iptvburo.xtream.XtreamEpgProgram
import com.lucasserafin94.iptvburo.xtream.XtreamEpisode
import com.lucasserafin94.iptvburo.xtream.XtreamShortEpg
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.time.ZoneId
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import javax.inject.Inject
import javax.inject.Singleton
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext

@Singleton
class RoomCatalogRepository @Inject constructor(
    private val database: IptvBuroDatabase,
    private val sourceDao: SourceDao,
    private val categoryDao: CategoryDao,
    private val channelDao: ChannelDao,
    private val parser: M3uParser,
    private val playlistEntityMapper: PlaylistEntityMapper,
    private val xtreamClient: XtreamClient,
    private val stalkerClient: StalkerClient,
    private val sourceConnectionStore: SourceConnectionStore,
    private val channelFieldCipher: ChannelFieldCipher,
    private val logger: AppLogger,
    @param:IoDispatcher private val ioDispatcher: CoroutineDispatcher,
) : CatalogRepository {
    /**
     * The last Xtream source's multi-day guide, indexed by channel id — filled once per source per
     * process and reused, never per channel opened. Keyed alongside the source it was fetched for
     * so switching sources (or reloading the same one) does not answer from a stale one; no TTL
     * beyond that, since the guide is a bonus and re-fetching it costs a real request against
     * something that can be tens of megabytes.
     */
    @Volatile
    private var xmltvGuideCache: Map<String, List<XtreamEpgProgram>>? = null

    @Volatile
    private var xmltvGuideCacheSourceId: String? = null

    /** The clock each Xtream provider runs on, asked once per source per process. */
    private val serverTimeZones = ConcurrentHashMap<String, ZoneId>()

    override fun observeSources(): Flow<List<Source>> =
        sourceDao.observeAll().map { entities -> entities.map(SourceEntity::toDomain) }

    override fun observeCategories(
        sourceId: String,
        contentType: CatalogContentType?,
    ): Flow<List<Category>> =
        categoryDao.observeForSource(sourceId, contentType?.name)
            .map { entities -> entities.map(CategoryEntity::toDomain) }

    override fun observeCategoryItemCounts(
        sourceId: String,
        contentType: CatalogContentType?,
    ): Flow<Map<String?, Int>> =
        categoryDao.observeItemCounts(sourceId, contentType?.name)
            .map { counts -> counts.associate { it.categoryId to it.itemCount } }

    override fun observeCategoryArtwork(
        sourceId: String,
        contentType: CatalogContentType?,
    ): Flow<Map<String, String>> =
        channelDao.observeCategoryArtwork(sourceId, contentType?.name)
            .map { rows -> rows.associate { it.categoryId to it.artworkUrl } }

    override fun observeChannels(
        sourceId: String,
        categoryId: String?,
        contentType: CatalogContentType?,
    ): Flow<List<Channel>> =
        channelDao.observeForSource(sourceId, categoryId, contentType?.name)
            .map { entities -> entities.map(ChannelEntity::toDomain) }

    override suspend fun loadChannelsPage(
        sourceId: String,
        categoryId: String?,
        contentType: CatalogContentType?,
        offset: Int,
        limit: Int,
    ): CatalogPage = withContext(ioDispatcher) {
        require(offset >= 0) { "offset cannot be negative" }
        require(limit in 1..MAX_PAGE_SIZE) { "limit must be between 1 and $MAX_PAGE_SIZE" }
        val type = contentType?.name
        // A blank source id asks for every subscription at once, each title kept only from the
        // largest list that has it. Blank rather than a second method, so the merged and single
        // paths stay one call with one set of paging arithmetic behind it.
        val merged = sourceId.isBlank()
        val total =
            if (merged) {
                channelDao.countMerged(categoryId, type)
            } else {
                channelDao.countForSource(sourceId, categoryId, type)
            }
        val items =
            if (merged) {
                channelDao.loadMergedPage(categoryId, type, limit, offset)
            } else {
                channelDao.loadPage(sourceId, categoryId, type, limit, offset)
            }.map(ChannelEntity::toDomain)
        CatalogPage(
            items = items,
            offset = offset,
            totalCount = total,
        )
    }

    override suspend fun loadChannelsPageAfter(
        sourceId: String,
        categoryId: String?,
        contentType: CatalogContentType?,
        cursor: CatalogCursor?,
        limit: Int,
    ): CatalogPage = withContext(ioDispatcher) {
        require(limit in 1..MAX_PAGE_SIZE) { "limit must be between 1 and $MAX_PAGE_SIZE" }
        val type = contentType?.name
        val total = channelDao.countForSource(sourceId, categoryId, type)
        val entities =
            if (cursor?.sortOrder != null && cursor.itemId != null) {
                channelDao.loadPageAfter(
                    sourceId = sourceId,
                    categoryId = categoryId,
                    contentType = type,
                    afterSortOrder = cursor.sortOrder,
                    afterId = cursor.itemId,
                    limit = limit,
                )
            } else {
                channelDao.loadFirstPage(sourceId, categoryId, type, limit)
            }
        val loadedBefore = cursor?.loadedItemCount ?: 0
        val loadedAfter = loadedBefore + entities.size
        val last = entities.lastOrNull()
        CatalogPage(
            items = entities.map(ChannelEntity::toDomain),
            offset = loadedBefore,
            totalCount = total,
            nextCursor =
                if (last != null && loadedAfter < total) {
                    CatalogCursor(
                        sortOrder = last.sortOrder,
                        itemId = last.id,
                        loadedItemCount = loadedAfter,
                    )
                } else {
                    null
                },
        )
    }

    override suspend fun search(query: String, limit: Int): List<Channel> =
        withContext(ioDispatcher) {
            val clean = query.trim()
            // Two characters is the shortest search worth running. One letter matches most of a
            // catalogue, which is slow to fetch and useless to read.
            if (clean.length < MIN_SEARCH_QUERY) {
                emptyList()
            } else {
                channelDao.search(clean, limit).map { it.toDomain() }
            }
        }

    override suspend fun findLibraryCandidates(titleFragment: String, limit: Int): List<Channel> =
        withContext(ioDispatcher) {
            val clean = titleFragment.trim()
            // Too short a fragment matches most of a catalogue and tells the matcher nothing.
            if (clean.length < MIN_LIBRARY_FRAGMENT) {
                emptyList()
            } else {
                channelDao.findLibraryCandidates(clean, limit).map { it.toDomain() }
            }
        }

    override suspend fun getChannel(id: String): Channel? = withContext(ioDispatcher) {
        val entity = channelDao.getById(id) ?: return@withContext null
        // Decrypted here, at the one point that resolves a row for playback — not in
        // ChannelEntity.toDomain(), which the catalogue listing also calls for every row on a
        // page. A source other than local M3U never wrote an encrypted value into these fields,
        // so decrypting is a harmless no-op for Xtream and Stalker rows.
        val channel = entity.toDomain().decryptPlaybackFields()
        if (channel.contentType !in PLAYABLE_XTREAM_TYPES) {
            return@withContext channel
        }
        val providerItemId = channel.providerItemId ?: return@withContext channel
        val source = sourceDao.getById(channel.sourceId)

        // A Stalker row stores the portal's opaque command, not a URL. Returning it unchanged
        // would hand the player a string like "ffmpeg http://..." and playback would fail.
        if (source?.type == SourceType.STALKER.name) {
            return@withContext channel.copy(streamUri = resolveStalkerPlayback(channel))
        }
        if (source?.type != SourceType.XTREAM.name) {
            return@withContext channel
        }
        val credentials =
            sourceConnectionStore.readXtream(channel.sourceId)
                ?: throw IllegalStateException("The encrypted source connection is unavailable.")
        val url =
            xtreamClient.buildPlaybackUrl(
                credentials = credentials,
                contentType = channel.contentType.toXtreamContentType(),
                providerId = providerItemId,
                containerExtension =
                    channel.containerExtension
                        ?: source.preferredLiveExtension
                            ?.takeIf { channel.contentType == CatalogContentType.LIVE },
            )
        channel.copy(streamUri = url.toString())
    }

    override suspend fun resolveCatchUp(
        channelId: String,
        startEpochSeconds: Long,
        endEpochSeconds: Long,
    ): Channel? = withContext(ioDispatcher) {
        val channel = channelDao.getById(channelId)?.toDomain() ?: return@withContext null
        if (channel.contentType != CatalogContentType.LIVE) return@withContext null
        val now = System.currentTimeMillis() / 1_000L
        if (!CatchUpPolicy.isReplayable(channel.catchUpDays, startEpochSeconds, endEpochSeconds, now)) {
            return@withContext null
        }
        val providerItemId = channel.providerItemId ?: return@withContext null
        // Xtream is the only source with a timeshift endpoint: a Stalker portal has none, and a
        // playlist file has no server to ask.
        if (sourceDao.getById(channel.sourceId)?.type != SourceType.XTREAM.name) return@withContext null
        val credentials = sourceConnectionStore.readXtream(channel.sourceId) ?: return@withContext null
        val url =
            xtreamClient.buildTimeshiftUrl(
                credentials = credentials,
                providerId = providerItemId,
                startLocal =
                    CatchUpPolicy.startLocal(
                        startEpochSeconds,
                        serverTimeZone(channel.sourceId, credentials) ?: ZoneId.systemDefault(),
                    ),
                durationMinutes = CatchUpPolicy.durationMinutes(startEpochSeconds, endEpochSeconds),
            )
        channel.copy(
            // Its own identity: two showings of one programme are two different recordings, and
            // neither is the live channel the favourites and the guide are filed under. Named on
            // this device's clock, as the ones already saved were.
            id = "catchup:${channel.id}:${CatchUpPolicy.startLocal(startEpochSeconds, ZoneId.systemDefault())}",
            streamUri = url.toString(),
            // Not LIVE: a recording has a beginning and an end and can be scrubbed. UNKNOWN keeps
            // it out of Continue watching, where a replay of last night's news does not belong.
            contentType = CatalogContentType.UNKNOWN,
            // The timeshift endpoint serves a transport stream, the same as the live channel.
            containerExtension = "ts",
            catchUpDays = null,
        )
    }

    /** Null when the provider does not say, or could not be asked just now. */
    private fun serverTimeZone(sourceId: String, credentials: XtreamCredentials): ZoneId? =
        serverTimeZones[sourceId]
            ?: runCatching { xtreamClient.authenticate(credentials).serverTimeZone }
                .getOrNull()
                ?.also { serverTimeZones[sourceId] = it }

    override suspend fun findStoredContent(
        sourceId: String,
        providerItemId: String,
        contentType: CatalogContentType,
    ): Channel? =
        withContext(ioDispatcher) {
            channelDao.findByProviderItem(sourceId, providerItemId, contentType.name)
                ?.toDomain()
                ?.decryptPlaybackFields()
        }

    override suspend fun findCompatibleMovieAlternative(
        sourceId: String,
        titlePrefix: String,
        excludeChannelId: String,
    ): Channel? = withContext(ioDispatcher) {
        channelDao.findCompatibleMovieAlternative(
            sourceId = sourceId,
            titlePrefix = titlePrefix.trim(),
            excludeChannelId = excludeChannelId,
        )?.toDomain()?.decryptPlaybackFields()
    }

    /**
     * Decrypts the fields [ChannelFieldCipher] may have encrypted at import time.
     *
     * A no-op for any row this cipher did not write — every Xtream/Stalker row, and every local
     * M3U row imported before this cipher existed — so it is safe to call on every row this
     * repository hands to a caller that might play it, not only ones known to be encrypted.
     */
    private fun Channel.decryptPlaybackFields(): Channel =
        copy(
            streamUri = channelFieldCipher.decrypt(streamUri).orEmpty(),
            requestHeaders = requestHeaders.mapValues { (_, value) -> channelFieldCipher.decrypt(value).orEmpty() },
        )

    override suspend fun loadForReleaseYear(
        sourceId: String,
        releaseYear: Int,
        limit: Int,
    ): List<Channel> = withContext(ioDispatcher) {
        val currentYear = java.util.Calendar.getInstance().get(java.util.Calendar.YEAR)
        require(releaseYear in 1888..currentYear + 3) { "Release year is outside the supported range." }
        require(limit in 1..MAX_PAGE_SIZE) { "Invalid release page size." }
        channelDao.loadForReleaseYear(sourceId, releaseYear, limit).map(ChannelEntity::toDomain)
    }

    override suspend fun loadRecentlyAdded(sourceId: String, limit: Int): List<Channel> =
        withContext(ioDispatcher) {
            require(limit in 1..MAX_PAGE_SIZE) { "Invalid recent page size." }
            channelDao.loadRecentlyAdded(sourceId, limit).map(ChannelEntity::toDomain)
        }

    override suspend fun loadShortEpg(sourceId: String, providerStreamId: String): LiveEpg =
        withContext(ioDispatcher) {
            require(providerStreamId.isNotBlank()) { "Provider stream ID is required." }
            val source = sourceDao.getById(sourceId) ?: return@withContext LiveEpg()
            if (source.type != SourceType.XTREAM.name) return@withContext LiveEpg()
            val credentials = sourceConnectionStore.readXtream(sourceId) ?: return@withContext LiveEpg()

            // The multi-day guide first, when the provider publishes one: get_short_epg is capped
            // by the panel itself to a few hours regardless of the limit asked for, so it can never
            // show more than "today" even when that is what the viewer actually wants. Matched on
            // the stream's own provider id, because most Xtream panels name xmltv.php's <channel>
            // elements with that same id — this app does not capture a separate epg_channel_id
            // today, so this is the one join available without a new column.
            val guidePrograms = xmltvGuideFor(sourceId, credentials)[providerStreamId.trim().lowercase()]
            val epg =
                if (!guidePrograms.isNullOrEmpty()) {
                    XtreamShortEpg(programs = guidePrograms, skippedProgramCount = 0)
                } else {
                    // The whole schedule, asked for at the provider's maximum rather than the
                    // default of eight: this is what a guide is, and the request costs the same
                    // either way. Falls back here whenever the guide has nothing for this channel
                    // — no xmltv.php published at all, or one that names channels differently.
                    xtreamClient.shortEpg(credentials, providerStreamId, limit = SCHEDULE_LIMIT)
                }
            val (now, next) = epg.nowAndNext(System.currentTimeMillis() / 1_000L)
            LiveEpg(
                now = now?.let { LiveProgram(it.title, it.description, it.startEpochSeconds, it.endEpochSeconds) },
                next = next?.let { LiveProgram(it.title, it.description, it.startEpochSeconds, it.endEpochSeconds) },
                schedule =
                    epg.programs
                        .sortedBy { it.startEpochSeconds ?: Long.MAX_VALUE }
                        .map { LiveProgram(it.title, it.description, it.startEpochSeconds, it.endEpochSeconds) },
            )
        }

    /**
     * The cached multi-day guide for [sourceId], fetching it once per source rather than once per
     * channel opened — a guide covers every channel a panel has, so the first lookup after a
     * source is opened (or re-opened after being switched away from) pays for all the ones after
     * it in the same session.
     */
    private fun xmltvGuideFor(
        sourceId: String,
        credentials: XtreamCredentials,
    ): Map<String, List<XtreamEpgProgram>> {
        xmltvGuideCache?.takeIf { xmltvGuideCacheSourceId == sourceId }?.let { return it }
        val guide = runCatching { xtreamClient.xmltvGuide(credentials) }.getOrDefault(emptyMap())
        xmltvGuideCache = guide
        xmltvGuideCacheSourceId = sourceId
        return guide
    }

    override suspend fun importPlaylist(
        displayName: String,
        inputStream: InputStream,
    ): PlaylistImportResult = withContext(ioDispatcher) {
        val sanitizedDisplayName = displayName.trim()
        require(sanitizedDisplayName.isNotEmpty()) { "The playlist display name cannot be blank." }
        require(sanitizedDisplayName.length <= MAX_DISPLAY_NAME_LENGTH) {
            "The playlist display name cannot exceed $MAX_DISPLAY_NAME_LENGTH characters."
        }

        logger.info(TAG, "Playlist import started")
        val sourceId = UUID.randomUUID().toString()
        val importedAt = System.currentTimeMillis()
        val mappingSession = playlistEntityMapper.newSession(sourceId)
        val channelBatch = ArrayList<ChannelEntity>(INSERT_BATCH_SIZE)
        val importContext = currentCoroutineContext()
        var importedChannelCount = 0

        val parserSummary =
            try {
                database.runInTransaction(
                    Callable<M3uParseSummary> {
                        sourceDao.upsertBlocking(
                            SourceEntity(
                                id = sourceId,
                                displayName = sanitizedDisplayName,
                                type = SourceType.LOCAL_M3U.name,
                                createdAtEpochMillis = importedAt,
                                updatedAtEpochMillis = importedAt,
                                channelCount = 0,
                            ),
                        )

                        val summary =
                            parser.parseStreaming(inputStream) { parsedChannel ->
                                importContext.ensureActive()
                                mappingSession.mapChannel(parsedChannel)?.let { mapped ->
                                    mapped.newCategory?.let(categoryDao::upsertBlocking)
                                    channelBatch += mapped.channel
                                    importedChannelCount += 1
                                    if (channelBatch.size == INSERT_BATCH_SIZE) {
                                        channelDao.insertAllBlocking(channelBatch)
                                        channelBatch.clear()
                                    }
                                }
                            }
                        require(importedChannelCount > 0) {
                            "The playlist does not contain any supported HTTP or HTTPS streams."
                        }
                        if (channelBatch.isNotEmpty()) {
                            channelDao.insertAllBlocking(channelBatch)
                            channelBatch.clear()
                        }
                        sourceDao.upsertBlocking(
                            SourceEntity(
                                id = sourceId,
                                displayName = sanitizedDisplayName,
                                type = SourceType.LOCAL_M3U.name,
                                createdAtEpochMillis = importedAt,
                                updatedAtEpochMillis = importedAt,
                                channelCount = importedChannelCount,
                            ),
                        )
                        summary
                    },
                )
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                logger.error(TAG, "Playlist import failed", error)
                throw error
            }

        val parserWarningCount =
            (parserSummary.warnings.size.toLong() + parserSummary.suppressedWarningCount)
                .coerceAtMost(Int.MAX_VALUE.toLong())
                .toInt()
        logger.info(
            TAG,
            "Playlist import completed: $importedChannelCount channels, " +
                "${mappingSession.categoryCount} categories, " +
                "$parserWarningCount parser warnings, " +
                "${mappingSession.skippedChannelCount} skipped",
        )

        PlaylistImportResult(
            sourceId = sourceId,
            importedChannelCount = importedChannelCount,
            importedCategoryCount = mappingSession.categoryCount,
            parserWarningCount = parserWarningCount,
            skippedChannelCount = mappingSession.skippedChannelCount,
        )
    }

    override suspend fun importXtream(
        request: XtreamImportRequest,
        onProgress: (XtreamImportStage) -> Unit,
    ): XtreamImportResult = withContext(ioDispatcher) {
        val displayName = request.displayName.trim()
        require(displayName.isNotEmpty()) { "The source display name cannot be blank." }
        require(displayName.length <= MAX_DISPLAY_NAME_LENGTH) {
            "The source display name cannot exceed $MAX_DISPLAY_NAME_LENGTH characters."
        }
        require(request.username.isNotBlank() && request.password.isNotBlank()) {
            "The Xtream username and password are required."
        }

        onProgress(XtreamImportStage.AUTHENTICATING)
        logger.info(TAG, "Xtream import started")
        val credentials =
            XtreamCredentials(
                serverUrl = request.serverUrl,
                username = request.username,
                password = request.password,
            )
        val account = xtreamClient.authenticate(credentials)
        currentCoroutineContext().ensureActive()
        require(account.authenticated) { "The Xtream account is not authenticated." }
        val preferredLiveExtension =
            account.allowedOutputFormats.preferredLiveExtension()

        val sourceId = UUID.randomUUID().toString()
        val importedAt = System.currentTimeMillis()
        val categoriesByProviderKey = linkedMapOf<String, CategoryEntity>()
        var categorySortOrder = 0
        var skippedItemCount = 0
        onProgress(XtreamImportStage.CATEGORIES)
        for (type in XtreamContentType.entries) {
            currentCoroutineContext().ensureActive()
            val collection = xtreamClient.categories(credentials, type)
            currentCoroutineContext().ensureActive()
            skippedItemCount += collection.skippedItemCount
            for (category in collection.items) {
                val contentType = type.toCatalogContentType()
                val key = categoryKey(contentType, category.providerId)
                categoriesByProviderKey[key] =
                    CategoryEntity(
                        id = stableId("$sourceId:xtream:category:$key"),
                        sourceId = sourceId,
                        name = category.name,
                        sortOrder = categorySortOrder++,
                        contentType = contentType.name,
                        providerCategoryId = category.providerId,
                    )
            }
        }

        // Downloaded before opening the write transaction, as the Stalker import does. A slow panel
        // used to hold the database's only writer for the whole download, so favourites and
        // progress waited minutes to be saved. Kept on disk meanwhile: see [XtreamCatalogSpool].
        val counts = mutableMapOf<XtreamContentType, Int>()
        val importContext = currentCoroutineContext()
        XtreamCatalogSpool().use { spool ->
            for (type in XtreamContentType.entries) {
                importContext.ensureActive()
                onProgress(
                    when (type) {
                        XtreamContentType.LIVE -> XtreamImportStage.LIVE
                        XtreamContentType.MOVIE -> XtreamImportStage.MOVIES
                        XtreamContentType.SERIES -> XtreamImportStage.SERIES
                    },
                )
                val summary =
                    xtreamClient.streamCatalog(credentials, type) { item ->
                        importContext.ensureActive()
                        spool.add(item)
                    }
                skippedItemCount += summary.skippedItemCount
                counts[type] = summary.itemCount
            }
            val totalItemCount = spool.size
            require(totalItemCount > 0) { "The Xtream account returned an empty catalog." }

            onProgress(XtreamImportStage.SAVING)
            try {
                importContext.ensureActive()
                sourceConnectionStore.saveXtream(sourceId, credentials)
                importContext.ensureActive()
                database.runInTransaction(
                    Callable {
                        sourceDao.upsertBlocking(
                            SourceEntity(
                                id = sourceId,
                                displayName = displayName,
                                type = SourceType.XTREAM.name,
                                createdAtEpochMillis = importedAt,
                                updatedAtEpochMillis = importedAt,
                                channelCount = totalItemCount,
                                preferredLiveExtension = preferredLiveExtension,
                                subscriptionExpiresAtEpochSeconds = account.expiresAtEpochSeconds,
                            ),
                        )
                        categoriesByProviderKey.values
                            .chunked(INSERT_BATCH_SIZE)
                            .forEach(categoryDao::upsertAllBlocking)
                        val nextSortOrder = mutableMapOf<XtreamContentType, Int>()
                        spool.forEachBatch(INSERT_BATCH_SIZE) { batch ->
                            // Leaving here rolls the whole source back.
                            importContext.ensureActive()
                            channelDao.insertAllBlocking(
                                batch.map { item ->
                                    val contentType = item.contentType.toCatalogContentType()
                                    val sortOrder = nextSortOrder[item.contentType] ?: 0
                                    nextSortOrder[item.contentType] = sortOrder + 1
                                    item.toEntity(
                                        sourceId = sourceId,
                                        sortOrder = sortOrder,
                                        categoryId =
                                            item.categoryIds.firstNotNullOfOrNull { providerCategoryId ->
                                                categoriesByProviderKey[
                                                    categoryKey(contentType, providerCategoryId),
                                                ]?.id
                                            },
                                    )
                                },
                            )
                        }
                    },
                )
            } catch (error: Exception) {
                runCatching { sourceConnectionStore.remove(sourceId) }
                if (error !is CancellationException) {
                    logger.error(TAG, "Xtream import failed during secure persistence", error)
                }
                throw error
            }
        }

        val result =
            XtreamImportResult(
                sourceId = sourceId,
                liveCount = counts[XtreamContentType.LIVE] ?: 0,
                movieCount = counts[XtreamContentType.MOVIE] ?: 0,
                seriesCount = counts[XtreamContentType.SERIES] ?: 0,
                categoryCount = categoriesByProviderKey.size,
                skippedItemCount = skippedItemCount,
                accountStanding = account.standing(importedAt / 1_000L),
            )
        logger.info(
            TAG,
            "Xtream import completed: ${result.totalItemCount} catalog items, " +
                "${result.categoryCount} categories, ${result.skippedItemCount} skipped",
        )
        result
    }

    /**
     * Compares against every stored Xtream source's decrypted credentials, because [SourceDao]
     * has no query over them — they exist only inside [sourceConnectionStore]'s encrypted vault,
     * by design, so there is nothing to match against in SQL. The device only ever holds a
     * handful of sources, so decrypting each one here costs nothing worth avoiding.
     */
    override suspend fun hasXtreamSource(
        serverUrl: String,
        username: String,
        password: String,
    ): Boolean = withContext(ioDispatcher) {
        sourceDao.observeAll().first()
            .asSequence()
            .filter { it.type == SourceType.XTREAM.name }
            .mapNotNull { sourceConnectionStore.readXtream(it.id) }
            .any {
                it.serverUrl == serverUrl && it.username == username && it.password == password
            }
    }

    override suspend fun loadSeriesDetails(
        sourceId: String,
        providerSeriesId: String,
    ): SeriesDetails = withContext(ioDispatcher) {
        val source = sourceDao.getById(sourceId)
        require(source?.type == SourceType.XTREAM.name) {
            "Series details require an Xtream source."
        }
        val credentials =
            sourceConnectionStore.readXtream(sourceId)
                ?: throw IllegalStateException("The encrypted source connection is unavailable.")
        val details = xtreamClient.seriesDetails(credentials, providerSeriesId)
        SeriesDetails(
            sourceId = sourceId,
            providerSeriesId = providerSeriesId,
            title = details.title,
            // Hidden when the provider's encoding destroyed the accents: some lists convert
            // their catalogue out of a single-byte encoding badly and every accent arrives as a
            // question mark, which no decoding can undo. Applied here so every screen that shows
            // a synopsis gets the same answer.
            plot = ProviderText.usableOrNull(details.plot),
            artworkUri = details.artworkUrl,
            backdropUris = details.backdropUrls,
            cast = details.cast,
            director = details.director,
            genre = details.genre,
            releaseDate = details.releaseDate,
            rating = details.rating,
            youtubeTrailerId = details.youtubeTrailerId,
            episodes =
                details.episodes.map { episode ->
                    Episode(
                        id = stableId("$sourceId:xtream:episode:${episode.providerId}"),
                        sourceId = sourceId,
                        providerEpisodeId = episode.providerId,
                        title = episode.title,
                        seasonNumber = episode.seasonNumber,
                        episodeNumber = episode.episodeNumber,
                        artworkUri = episode.artworkUrl,
                        containerExtension = episode.containerExtension,
                    )
                },
        )
    }

    override suspend fun loadMovieDetails(
        sourceId: String,
        providerMovieId: String,
    ): MovieDetails = withContext(ioDispatcher) {
        val source = sourceDao.getById(sourceId)
        require(source?.type == SourceType.XTREAM.name) {
            "Movie details require an Xtream source."
        }
        val credentials =
            sourceConnectionStore.readXtream(sourceId)
                ?: throw IllegalStateException("The encrypted source connection is unavailable.")
        val details = xtreamClient.movieDetails(credentials, providerMovieId)
        MovieDetails(
            sourceId = sourceId,
            providerMovieId = providerMovieId,
            title = details.title,
            // Hidden when the provider's encoding destroyed the accents: some lists convert
            // their catalogue out of a single-byte encoding badly and every accent arrives as a
            // question mark, which no decoding can undo. Applied here so every screen that shows
            // a synopsis gets the same answer.
            plot = ProviderText.usableOrNull(details.plot),
            cast = details.cast,
            director = details.director,
            genre = details.genre,
            duration = details.duration,
            releaseDate = details.releaseDate,
            country = details.country,
            rating = details.rating,
            artworkUri = details.artworkUrl,
            backdropUris = details.backdropUrls,
            youtubeTrailerId = details.youtubeTrailerId,
        )
    }

    override suspend fun resolveEpisode(episode: Episode): Channel = withContext(ioDispatcher) {
        require(episode.providerEpisodeId.isNotBlank()) {
            "The selected episode is unavailable."
        }
        val source = sourceDao.getById(episode.sourceId)
        require(source?.type == SourceType.XTREAM.name) {
            "Episode playback requires an Xtream source."
        }
        val credentials =
            sourceConnectionStore.readXtream(episode.sourceId)
                ?: throw IllegalStateException("The source connection is unavailable.")
        val playbackUrl =
            xtreamClient.buildEpisodePlaybackUrl(
                credentials = credentials,
                episode =
                    XtreamEpisode(
                        providerId = episode.providerEpisodeId,
                        title = episode.title,
                        seasonNumber = episode.seasonNumber,
                        episodeNumber = episode.episodeNumber,
                        containerExtension = episode.containerExtension,
                        artworkUrl = episode.artworkUri,
                    ),
            )
        Channel(
            id = episode.id,
            sourceId = episode.sourceId,
            name = episode.title,
            streamUri = playbackUrl.toString(),
            logoUri = episode.artworkUri,
            contentType = CatalogContentType.EPISODE,
            providerItemId = episode.providerEpisodeId,
            containerExtension = episode.containerExtension,
        )
    }

    private fun XtreamCatalogItem.toEntity(
        sourceId: String,
        sortOrder: Int,
        categoryId: String?,
    ): ChannelEntity {
        val catalogType = contentType.toCatalogContentType()
        return ChannelEntity(
            id = stableId("$sourceId:xtream:item:${catalogType.name}:$providerId"),
            sourceId = sourceId,
            categoryId = categoryId,
            tvgId = null,
            tvgName = null,
            name = name,
            logoUrl = artworkUrl,
            streamUrl =
                "xtream://catalog/$sourceId/${catalogType.name.lowercase()}/$providerId",
            userAgent = null,
            referer = null,
            origin = null,
            sortOrder = sortOrder,
            contentType = catalogType.name,
            providerItemId = providerId,
            containerExtension = containerExtension,
            year = year,
            rating = rating,
            addedAtEpochSeconds = addedAtEpochSeconds,
            catchUpDays = catchUpDays,
        )
    }

    private fun XtreamContentType.toCatalogContentType(): CatalogContentType =
        when (this) {
            XtreamContentType.LIVE -> CatalogContentType.LIVE
            XtreamContentType.MOVIE -> CatalogContentType.MOVIE
            XtreamContentType.SERIES -> CatalogContentType.SERIES
        }

    private fun CatalogContentType.toXtreamContentType(): XtreamContentType =
        when (this) {
            CatalogContentType.LIVE -> XtreamContentType.LIVE
            CatalogContentType.MOVIE -> XtreamContentType.MOVIE
            CatalogContentType.SERIES -> XtreamContentType.SERIES
            CatalogContentType.EPISODE,
            CatalogContentType.UNKNOWN,
            -> throw IllegalArgumentException("The catalog item is not an Xtream root item.")
        }

    /**
     * Imports a Stalker/Ministra portal.
     *
     * Differs from the Xtream import in one structural way: a Stalker item cannot be turned into a
     * playable URL at import time. The portal issues a single-use, short-lived link through
     * `create_link` when the user presses play, so the stored `streamUrl` holds the portal's opaque
     * command instead of a URL. [resolveStalkerPlayback] exchanges it later.
     */
    override suspend fun importStalker(
        request: StalkerImportRequest,
        onProgress: (XtreamImportStage) -> Unit,
    ): XtreamImportResult = withContext(ioDispatcher) {
        val displayName = request.displayName.trim()
        require(displayName.isNotEmpty()) { "The source display name cannot be blank." }
        require(displayName.length <= MAX_DISPLAY_NAME_LENGTH) {
            "The source display name cannot exceed $MAX_DISPLAY_NAME_LENGTH characters."
        }
        val normalisedMac =
            StalkerMacAddress.normalise(request.macAddress)
                ?: throw IllegalArgumentException("The MAC address is invalid.")

        onProgress(XtreamImportStage.AUTHENTICATING)
        logger.info(TAG, "Stalker import started")
        val credentials =
            StalkerCredentials(
                portalUrl = request.portalUrl,
                macAddress = normalisedMac,
                username = request.username,
                password = request.password,
            )
        val session = stalkerClient.handshake(credentials)
        currentCoroutineContext().ensureActive()
        val account = stalkerClient.account(credentials, session)
        if (account.blocked) {
            throw StalkerClientException(StalkerFailureReason.BLOCKED, "portal blocked the subscription")
        }

        val sourceId = UUID.randomUUID().toString()
        val importedAt = System.currentTimeMillis()
        val categoriesByProviderKey = linkedMapOf<String, CategoryEntity>()
        var categorySortOrder = 0

        onProgress(XtreamImportStage.CATEGORIES)
        // A portal without one of the modules still has the others. Only the category list may fail
        // this way: a section that starts to arrive and breaks off is not stored as if complete.
        var firstFailure: StalkerClientException? = null
        for (type in StalkerContentType.entries) {
            currentCoroutineContext().ensureActive()
            val categories =
                try {
                    stalkerClient.categories(credentials, session, type)
                } catch (error: StalkerClientException) {
                    firstFailure = firstFailure ?: error
                    emptyList()
                }
            for (category in categories) {
                val contentType = type.toCatalogContentType()
                val key = categoryKey(contentType, category.providerId)
                categoriesByProviderKey[key] =
                    CategoryEntity(
                        id = stableId("$sourceId:stalker:category:$key"),
                        sourceId = sourceId,
                        name = category.name,
                        sortOrder = categorySortOrder++,
                        contentType = contentType.name,
                        providerCategoryId = category.providerId,
                    )
            }
        }

        // Fetched before opening the write transaction. Room forbids network work inside one, and
        // a portal page can take seconds.
        val itemsByType = linkedMapOf<StalkerContentType, List<ChannelEntity>>()
        var skippedItemCount = 0
        for (type in StalkerContentType.entries) {
            currentCoroutineContext().ensureActive()
            onProgress(
                when (type) {
                    StalkerContentType.LIVE -> XtreamImportStage.LIVE
                    StalkerContentType.MOVIE -> XtreamImportStage.MOVIES
                    StalkerContentType.SERIES -> XtreamImportStage.SERIES
                },
            )
            val contentType = type.toCatalogContentType()
            val collected = ArrayList<ChannelEntity>()
            var sortOrder = 0
            for (category in categoriesByProviderKey.values.filter { it.contentType == contentType.name }) {
                var page = 1
                var collectedInCategory = 0
                while (page <= MAX_STALKER_PAGES) {
                    currentCoroutineContext().ensureActive()
                    val result =
                        stalkerClient.page(
                            credentials = credentials,
                            session = session,
                            contentType = type,
                            categoryId = category.providerCategoryId,
                            page = page,
                        )
                    if (result.items.isEmpty()) break
                    collectedInCategory += result.items.size
                    for (item in result.items) {
                        val command = item.command
                        if (command.isNullOrBlank()) {
                            // Without a command the item can never be played, so storing it would
                            // only produce a dead entry in the catalogue.
                            skippedItemCount += 1
                            continue
                        }
                        collected +=
                            ChannelEntity(
                                id = stableId("$sourceId:stalker:${type.name}:${item.providerId}"),
                                sourceId = sourceId,
                                categoryId = category.id,
                                tvgId = null,
                                tvgName = null,
                                name = item.name,
                                logoUrl = item.artworkUrl,
                                streamUrl = command,
                                userAgent = null,
                                referer = null,
                                origin = null,
                                sortOrder = sortOrder++,
                                contentType = contentType.name,
                                providerItemId = item.providerId,
                                containerExtension = null,
                                year = item.year,
                                rating = item.rating,
                            )
                    }
                    if (collectedInCategory >= result.totalItems || result.items.size < STALKER_PAGE_HINT) break
                    page += 1
                }
            }
            itemsByType[type] = collected
        }

        val totalItemCount = itemsByType.values.sumOf { it.size }
        if (totalItemCount == 0) firstFailure?.let { throw it }
        require(totalItemCount > 0) { "The portal returned an empty catalog." }

        onProgress(XtreamImportStage.SAVING)
        val importContext = currentCoroutineContext()
        try {
            importContext.ensureActive()
            sourceConnectionStore.saveStalker(sourceId, credentials)
            importContext.ensureActive()
            database.runInTransaction(
                Callable {
                    sourceDao.upsertBlocking(
                        SourceEntity(
                            id = sourceId,
                            displayName = displayName,
                            type = SourceType.STALKER.name,
                            createdAtEpochMillis = importedAt,
                            updatedAtEpochMillis = importedAt,
                            channelCount = totalItemCount,
                        ),
                    )
                    categoriesByProviderKey.values
                        .chunked(INSERT_BATCH_SIZE)
                        .forEach(categoryDao::upsertAllBlocking)
                    itemsByType.values.flatten()
                        .chunked(INSERT_BATCH_SIZE)
                        .forEach(channelDao::insertAllBlocking)
                },
            )
        } catch (error: Exception) {
            runCatching { sourceConnectionStore.remove(sourceId) }
            if (error !is CancellationException) {
                logger.error(TAG, "Stalker import failed during secure persistence", error)
            }
            throw error
        }

        val result =
            XtreamImportResult(
                sourceId = sourceId,
                liveCount = itemsByType[StalkerContentType.LIVE]?.size ?: 0,
                movieCount = itemsByType[StalkerContentType.MOVIE]?.size ?: 0,
                seriesCount = itemsByType[StalkerContentType.SERIES]?.size ?: 0,
                categoryCount = categoriesByProviderKey.size,
                skippedItemCount = skippedItemCount,
            )
        logger.info(
            TAG,
            "Stalker import completed: ${result.totalItemCount} catalog items, " +
                "${result.categoryCount} categories, ${result.skippedItemCount} skipped",
        )
        result
    }

    /**
     * Exchanges a stored portal command for a playable URL.
     *
     * The returned link carries a single-use play token and expires quickly, so it is resolved per
     * playback and never cached or persisted.
     */
    suspend fun resolveStalkerPlayback(channel: Channel): String =
        withContext(ioDispatcher) {
            val credentials =
                sourceConnectionStore.readStalker(channel.sourceId)
                    ?: throw IllegalStateException("The portal connection is unavailable.")
            val session = stalkerClient.handshake(credentials)
            stalkerClient.resolvePlaybackUrl(
                credentials = credentials,
                session = session,
                item =
                    StalkerCatalogItem(
                        providerId = channel.id,
                        name = channel.name,
                        contentType = channel.contentType.toStalkerContentType(),
                        categoryId = null,
                        artworkUrl = null,
                        year = null,
                        rating = null,
                        command = channel.streamUri,
                    ),
            )
        }

    private fun StalkerContentType.toCatalogContentType(): CatalogContentType =
        when (this) {
            StalkerContentType.LIVE -> CatalogContentType.LIVE
            StalkerContentType.MOVIE -> CatalogContentType.MOVIE
            StalkerContentType.SERIES -> CatalogContentType.SERIES
        }

    private fun CatalogContentType.toStalkerContentType(): StalkerContentType =
        when (this) {
            CatalogContentType.MOVIE -> StalkerContentType.MOVIE
            CatalogContentType.SERIES, CatalogContentType.EPISODE -> StalkerContentType.SERIES
            else -> StalkerContentType.LIVE
        }

    private fun categoryKey(
        contentType: CatalogContentType,
        providerCategoryId: String,
    ): String = "${contentType.name}:$providerCategoryId"

    private fun stableId(value: String): String =
        UUID.nameUUIDFromBytes(value.toByteArray(StandardCharsets.UTF_8)).toString()

    private fun Set<String>.preferredLiveExtension(): String? =
        when {
            "ts" in this -> "ts"
            "m3u8" in this -> "m3u8"
            else -> null
        }

    private companion object {
        /**
         * How many programmes to ask for.
         *
         * The provider's own maximum. A guide of eight entries usually stops before the evening,
         * which is exactly what somebody opening it wants to see.
         */
        const val SCHEDULE_LIMIT = 50

        /**
         * Shortest fragment worth searching on.
         *
         * Two characters match a large share of any catalogue, which gives the matcher a pile of
         * noise to sift and the database a scan for nothing.
         */
        const val MIN_LIBRARY_FRAGMENT = 3

        /**
         * Shortest query worth running against the catalogue.
         *
         * Lower than [MIN_LIBRARY_FRAGMENT] because the two answer different questions: a person
         * typing into the search box gets to see partial matches from the second letter, while the
         * automatic library matcher needs a fragment specific enough not to drown a title in
         * coincidences.
         */
        const val MIN_SEARCH_QUERY = 2

        const val TAG = "CatalogRepository"
        const val MAX_DISPLAY_NAME_LENGTH = 120
        const val INSERT_BATCH_SIZE = 500
        const val MAX_PAGE_SIZE = 500

        /** Portals page at 14 items; a shorter page means the category ended. */
        const val STALKER_PAGE_HINT = 14

        /** Hard stop so a portal that always answers with data cannot loop forever. */
        const val MAX_STALKER_PAGES = 200
        val PLAYABLE_XTREAM_TYPES =
            setOf(CatalogContentType.LIVE, CatalogContentType.MOVIE)
    }
}
