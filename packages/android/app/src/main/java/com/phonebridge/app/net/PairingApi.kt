package com.phonebridge.app.net

import android.os.Build
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

data class PairResult(
    val token: String,
    val account: String,
    val deviceId: String,
    val wsUrl: String,
)

/** Blocking REST client — always call from an IO dispatcher. */
object PairingApi {

    private val json = "application/json; charset=utf-8".toMediaType()

    private val client = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(8, TimeUnit.SECONDS)
        .build()

    fun redeem(host: String, port: Int, code: String, deviceName: String): PairResult {
        val payload = JSONObject()
            .put("code", code)
            .put("deviceName", deviceName.take(40))
            .put("platform", "android")
            .toString()

        val request = Request.Builder()
            .url("http://$host:$port/api/pair/redeem")
            .post(payload.toRequestBody(json))
            .build()

        client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val message = runCatching { JSONObject(body).optString("message") }.getOrNull()
                throw IOException(message?.takeIf { it.isNotBlank() } ?: "配对失败（HTTP ${response.code}）")
            }
            val obj = JSONObject(body)
            val token = obj.optString("token")
            if (token.isBlank()) throw IOException("服务器没有返回设备令牌")
            return PairResult(
                token = token,
                account = obj.optJSONObject("account")?.optString("login").orEmpty(),
                deviceId = obj.optString("deviceId"),
                wsUrl = obj.optString("wsUrl"),
            )
        }
    }

    fun health(host: String, port: Int): JSONObject? = runCatching {
        val request = Request.Builder().url("http://$host:$port/api/health").build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) return null
            JSONObject(response.body?.string().orEmpty())
        }
    }.getOrNull()

    enum class SessionProbe { VALID, UNAUTHORIZED, UNREACHABLE }

    /**
     * Checks whether a saved device token is still accepted.
     *
     * A reinstalled desktop regenerates `store.json` (and its signing secret),
     * which silently invalidates every token minted before it. Without this
     * probe the phone keeps a dead token forever: the socket closes with 4401
     * and the UI stays on "连接中…".
     */
    fun probeSession(host: String, port: Int, token: String): SessionProbe = try {
        val request = Request.Builder()
            .url("http://$host:$port/api/me")
            .header("Authorization", "Bearer $token")
            .build()
        client.newCall(request).execute().use { response ->
            when {
                response.isSuccessful -> SessionProbe.VALID
                response.code == 401 || response.code == 403 -> SessionProbe.UNAUTHORIZED
                else -> SessionProbe.UNREACHABLE
            }
        }
    } catch (err: IOException) {
        SessionProbe.UNREACHABLE
    } catch (err: Exception) {
        SessionProbe.UNREACHABLE
    }

    val deviceLabel: String
        get() = listOfNotNull(Build.MANUFACTURER?.takeIf { it.isNotBlank() }, Build.MODEL)
            .joinToString(" ")
            .ifBlank { "Android" }
}
