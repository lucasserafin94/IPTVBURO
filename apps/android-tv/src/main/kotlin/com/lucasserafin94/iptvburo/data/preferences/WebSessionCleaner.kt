package com.lucasserafin94.iptvburo.data.preferences

import android.webkit.CookieManager
import android.webkit.WebStorage
import javax.inject.Inject
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

/** Erases whatever the app's browser view keeps between launches. */
interface WebSessionCleaner {
    /** Returns once it is gone. Throws where the device has no working browser view. */
    suspend fun clear()
}

class AndroidWebSessionCleaner
    @Inject
    constructor() : WebSessionCleaner {
        override suspend fun clear() =
            withContext(Dispatchers.Main) {
                suspendCancellableCoroutine { continuation -> clearWebSession { continuation.resume(Unit) } }
            }
    }

/**
 * Clears the browser view's cookies and site storage, then runs [then] on the main thread.
 *
 * The whole jar rather than the service's cookies alone: Android offers no per-site removal, and
 * the only other user of the view's cookies is the muted trailer, which keeps none worth having.
 */
internal fun clearWebSession(then: () -> Unit) {
    WebStorage.getInstance().deleteAllData()
    CookieManager.getInstance().removeAllCookies {
        CookieManager.getInstance().flush()
        then()
    }
}
