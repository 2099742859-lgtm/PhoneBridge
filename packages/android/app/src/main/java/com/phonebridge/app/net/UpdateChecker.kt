package com.phonebridge.app.net

import org.json.JSONObject
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * "Is there a newer build?" — the Android counterpart of the desktop's manual
 * update check.
 *
 * Deliberately silent on failure (no network, GitHub blocked): this app works
 * entirely on the LAN, so a failed check must never surface as an error.
 */
object UpdateChecker {

    private const val LATEST_URL = "https://api.github.com/repos/2099742859-lgtm/PhoneBridge/releases/latest"
    const val RELEASES_PAGE = "https://github.com/2099742859-lgtm/PhoneBridge/releases/latest"

    private val client = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    /** Newest published tag, without the leading `v`, or null when unknown. */
    fun latestVersion(): String? = runCatching {
        val request = Request.Builder()
            .url(LATEST_URL)
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "PhoneBridge-Android")
            .build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) return null
            val tag = JSONObject(response.body?.string().orEmpty()).optString("tag_name")
            tag.removePrefix("v").takeIf { it.isNotBlank() }
        }
    }.getOrNull()

    /** Compares dot/dash separated versions; >0 when `a` is newer than `b`. */
    fun compare(a: String, b: String): Int {
        val pa = a.split('.', '-').map { it.toIntOrNull() ?: 0 }
        val pb = b.split('.', '-').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(pa.size, pb.size)) {
            val d = (pa.getOrNull(i) ?: 0) - (pb.getOrNull(i) ?: 0)
            if (d != 0) return d
        }
        return 0
    }
}
