package com.lucasserafin94.iptvburo.data.repository

import androidx.room.InvalidationTracker
import com.lucasserafin94.iptvburo.core.logging.AppLogger
import com.lucasserafin94.iptvburo.data.local.IptvBuroDatabase
import com.lucasserafin94.iptvburo.data.local.dao.CategoryDao
import com.lucasserafin94.iptvburo.data.local.dao.ChannelDao
import com.lucasserafin94.iptvburo.data.local.dao.SourceDao
import com.lucasserafin94.iptvburo.data.local.entity.ChannelEntity
import com.lucasserafin94.iptvburo.data.local.entity.SourceEntity
import com.lucasserafin94.iptvburo.data.mapper.PlaylistEntityMapper
import com.lucasserafin94.iptvburo.data.security.ChannelFieldCipher
import com.lucasserafin94.iptvburo.data.security.SourceConnectionStore
import com.lucasserafin94.iptvburo.playlist.M3uParser
import com.lucasserafin94.iptvburo.stalker.StalkerClient
import com.lucasserafin94.iptvburo.stalker.StalkerClientException
import com.lucasserafin94.iptvburo.stalker.StalkerFailureReason
import com.lucasserafin94.iptvburo.xtream.XtreamAccountStanding
import com.lucasserafin94.iptvburo.xtream.XtreamClient
import com.lucasserafin94.iptvburo.xtream.XtreamCredentials
import java.lang.reflect.InvocationHandler
import java.lang.reflect.Proxy
import java.time.ZoneId
import java.util.concurrent.Callable
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.test.runTest
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The provider is never waited for while the database's one writer is held. */
class XtreamImportTransactionTest {
    private val database = RecordingDatabase()
    private val requestsDuringTransaction = mutableListOf<String>()
    private val written = mutableListOf<ChannelEntity>()
    private val sources = mutableListOf<SourceEntity>()
    private val stored = mutableSetOf<String>()
    private var loginStatus = "Active"
    private var serverInfo = "{}"
    private var storedChannel: ChannelEntity? = null
    private var storedSource: SourceEntity? = null

    @Test
    fun `the catalogue is downloaded before the transaction opens`() = runTest {
        val stages = mutableListOf<XtreamImportStage>()

        val result = repository(failing = null).importXtream(request, stages::add)

        assertEquals(emptyList<String>(), requestsDuringTransaction)
        assertEquals(1, database.transactions)
        assertEquals(listOf(1, 1, 1), listOf(result.liveCount, result.movieCount, result.seriesCount))
        assertEquals(listOf("News", "Film", "Series"), written.map(ChannelEntity::name))
        assertEquals(3, sources.last().channelCount)
        assertEquals(XtreamImportStage.entries, stages)
    }

    @Test
    fun `a download that breaks half way leaves nothing behind`() = runTest {
        val failure = runCatching { repository(failing = "get_series").importXtream(request) }

        assertTrue(failure.isFailure)
        assertEquals("nothing may be written for a catalogue that never arrived", 0, database.transactions)
        assertEquals(emptyList<ChannelEntity>(), written)
        assertEquals(emptySet<String>(), stored)
    }

    @Test
    fun `an expired line is imported and says nothing will play`() = runTest {
        loginStatus = "Expired"

        val result = repository(failing = null).importXtream(request)

        assertEquals(3, result.totalItemCount)
        assertEquals(XtreamAccountStanding.EXPIRED, result.accountStanding)
    }

    @Test
    fun `a recording is asked for on the provider's clock and named on the device's`() = runTest {
        val repository = repository(failing = null)
        repository.importXtream(request)
        storedChannel = written.first().copy(catchUpDays = 7)
        storedSource = sources.last()
        val start = System.currentTimeMillis() / 1_000L - 86_400L

        serverInfo = """{"timezone":"Asia/Tokyo"}"""
        val replay = checkNotNull(repository.resolveCatchUp("any", start, start + 3_600L))

        assertTrue(CatchUpPolicy.startLocal(start, ZoneId.of("Asia/Tokyo")) in replay.streamUri)
        assertTrue(replay.id.endsWith(CatchUpPolicy.startLocal(start, ZoneId.systemDefault())))
    }

    @Test
    fun `a provider that cannot be asked still gets the device's clock`() = runTest {
        repository(failing = null).importXtream(request)
        storedChannel = written.first().copy(catchUpDays = 7)
        storedSource = sources.last()
        val start = System.currentTimeMillis() / 1_000L - 86_400L

        val replay = checkNotNull(repository(failing = "login").resolveCatchUp("any", start, start + 3_600L))

        assertTrue(CatchUpPolicy.startLocal(start, ZoneId.systemDefault()) in replay.streamUri)
    }

    @Test
    fun `a portal without a series module is still imported`() = runTest {
        val result =
            repository(failing = null, portalAnswers = portalWithoutSeries)
                .importStalker(portalRequest) { }

        assertEquals(1, result.liveCount)
        assertEquals(0, result.seriesCount)
        assertEquals(listOf("News"), written.map { it.name })
    }

    @Test
    fun `a blocked portal says so`() = runTest {
        val blocked = portalWithoutSeries + ("account_info/get_main_info" to """{"js":{"blocked":"1"}}""")

        val error =
            runCatching {
                repository(failing = null, portalAnswers = blocked).importStalker(portalRequest) { }
            }.exceptionOrNull()

        assertEquals(StalkerFailureReason.BLOCKED, (error as StalkerClientException).reason)
        assertEquals(emptyList<ChannelEntity>(), written)
    }

    private val portalRequest =
        StalkerImportRequest(
            displayName = "Portal",
            portalUrl = "http://portal.example",
            macAddress = "00:1A:79:AB:CD:EF",
            username = null,
            password = null,
        )

    private val portalWithoutSeries =
        mapOf(
            "stb/handshake" to """{"js":{"token":"t"}}""",
            "account_info/get_main_info" to """{"js":{"blocked":"0"}}""",
            "itv/get_genres" to """{"js":[{"id":"7","title":"General"}]}""",
            "itv/get_ordered_list" to """{"js":{"data":[{"id":"1","name":"News","cmd":"c"}]}}""",
            "vod/get_categories" to """{"js":false}""",
        )

    /** Answers by `type/action`; anything it was not told about is a 404. */
    private fun portal(answers: Map<String, String>): OkHttpClient =
        OkHttpClient.Builder()
            .addInterceptor { chain ->
                val url = chain.request().url
                val body = answers["${url.queryParameter("type")}/${url.queryParameter("action")}"]
                Response.Builder()
                    .request(chain.request())
                    .protocol(Protocol.HTTP_1_1)
                    .code(if (body == null) 404 else 200)
                    .message("")
                    .body(body.orEmpty().toResponseBody("application/json".toMediaType()))
                    .build()
            }.build()

    private val request = XtreamImportRequest("List", "http://provider.example", "user", "secret")

    private fun repository(
        failing: String?,
        portalAnswers: Map<String, String> = emptyMap(),
    ): RoomCatalogRepository {
        val client =
            OkHttpClient.Builder()
                .addInterceptor { chain ->
                    val action = chain.request().url.queryParameter("action") ?: "login"
                    if (database.isWriting) requestsDuringTransaction += action
                    Response.Builder()
                        .request(chain.request())
                        .protocol(Protocol.HTTP_1_1)
                        .code(if (action == failing) 404 else 200)
                        .message("")
                        .body(answerTo(action).toResponseBody("application/json".toMediaType()))
                        .build()
                }.build()
        return RoomCatalogRepository(
            database = database,
            sourceDao = fake<SourceDao> { name, argument ->
                if (name == "upsertBlocking") sources += argument as SourceEntity
                storedSource.takeIf { name == "getById" }
            },
            categoryDao = fake<CategoryDao> { _, _ -> null },
            channelDao = fake<ChannelDao> { name, argument ->
                @Suppress("UNCHECKED_CAST")
                if (name == "insertAllBlocking") written += argument as List<ChannelEntity>
                storedChannel.takeIf { name == "getById" }
            },
            parser = M3uParser(),
            playlistEntityMapper = PlaylistEntityMapper(PlainCipher),
            xtreamClient = XtreamClient(httpClient = client, maximumTransientRetries = 0),
            stalkerClient = StalkerClient(httpClient = portal(portalAnswers), maximumTransientRetries = 0),
            sourceConnectionStore =
                object : SourceConnectionStore by fake<SourceConnectionStore>({ _, _ -> null }) {
                    override fun saveXtream(sourceId: String, credentials: XtreamCredentials) {
                        stored += sourceId
                    }

                    override fun readXtream(sourceId: String) =
                        XtreamCredentials("http://provider.example", "user", "secret")

                    override fun remove(sourceId: String) {
                        stored -= sourceId
                    }
                },
            channelFieldCipher = PlainCipher,
            logger = fake<AppLogger> { _, _ -> null },
            ioDispatcher = Dispatchers.Unconfined,
        )
    }

    private fun answerTo(action: String): String =
        when (action) {
            "login" -> """{"user_info":{"auth":1,"status":"$loginStatus","allowed_output_formats":["ts"]},"server_info":$serverInfo}"""
            "get_live_streams" -> """[{"stream_id":1,"name":"News","category_id":"1"}]"""
            "get_vod_streams" -> """[{"stream_id":2,"name":"Film","category_id":"1","container_extension":"mp4"}]"""
            "get_series" -> """[{"series_id":3,"name":"Series","category_id":"1"}]"""
            else -> """[{"category_id":"1","category_name":"General"}]"""
        }

    private object PlainCipher : ChannelFieldCipher {
        override fun encrypt(value: String?): String? = value

        override fun decrypt(value: String?): String? = value
    }

    /** Records whether a transaction is open. Holds no rows: the fake DAOs do that. */
    private class RecordingDatabase : IptvBuroDatabase() {
        var isWriting = false
        var transactions = 0

        override fun <V> runInTransaction(body: Callable<V>): V {
            transactions += 1
            isWriting = true
            return try {
                body.call()
            } finally {
                isWriting = false
            }
        }

        override fun createInvalidationTracker(): InvalidationTracker = error("Not used")

        override fun clearAllTables() = Unit

        override fun sourceDao() = error("Not used")

        override fun categoryDao() = error("Not used")

        override fun channelDao() = error("Not used")

        override fun profileDao() = error("Not used")

        override fun reminderDao() = error("Not used")

        override fun seriesWatchDao() = error("Not used")

        override fun favoriteDao() = error("Not used")

        override fun playbackProgressDao() = error("Not used")

        override fun libraryEntryDao() = error("Not used")
    }

    /** Answers the handful of calls an import makes; nearly all of them return nothing. */
    private inline fun <reified T : Any> fake(crossinline onCall: (String, Any?) -> Any?): T =
        Proxy.newProxyInstance(
            T::class.java.classLoader,
            arrayOf(T::class.java),
            InvocationHandler { _, method, arguments ->
                onCall(method.name, arguments?.firstOrNull())
            },
        ) as T
}
