package com.phonebridge.app.util

import android.net.Uri
import org.json.JSONObject
import java.net.URLEncoder

/**
 * Wire protocol constants. Mirrors packages/server/src/protocol.ts.
 */
object Protocol {
    const val VERSION = "0.2.0"
    const val WS_PATH = "/ws"
    const val DEFAULT_PORT = 8787
    const val MDNS_SERVICE_TYPE = "_phonebridge._tcp."
    const val SCHEME = "phonebridge"

    fun wsUrl(host: String, port: Int, token: String, deviceName: String, platform: String = "android"): String {
        val encoded = URLEncoder.encode(deviceName, "UTF-8")
        return "ws://$host:$port$WS_PATH?token=${URLEncoder.encode(token, "UTF-8")}&name=$encoded&platform=$platform"
    }

    /** Parses `phonebridge://pair?host=..&port=..&code=..` produced by the desktop QR code. */
    data class PairLink(val host: String, val port: Int, val code: String)

    fun parsePairLink(uri: Uri?): PairLink? {
        if (uri == null) return null
        if (uri.scheme != SCHEME || uri.host != "pair") return null
        val host = uri.getQueryParameter("host") ?: return null
        val port = uri.getQueryParameter("port")?.toIntOrNull() ?: DEFAULT_PORT
        val code = uri.getQueryParameter("code") ?: return null
        return PairLink(host, port, code)
    }

    fun signal(to: String, kind: String, payload: JSONObject): JSONObject = JSONObject()
        .put("type", "signal")
        .put("to", to)
        .put("kind", kind)
        .put("payload", payload)

    fun control(to: String, action: String, value: Any? = null): JSONObject = JSONObject()
        .put("type", "control")
        .put("to", to)
        .put("action", action)
        .put("value", value ?: JSONObject.NULL)

    fun stt(text: String, final: Boolean, lang: String): JSONObject = JSONObject()
        .put("type", "stt")
        .put("text", text)
        .put("final", final)
        .put("lang", lang)

    fun cameraState(facing: String, torch: Boolean): JSONObject = JSONObject()
        .put("type", "camera")
        .put("facing", facing)
        .put("torch", torch)

    /**
     * Tells the desktop what the phone is really capturing, so the HUD can show
     * the actual resolution instead of the preset — and flag when the hardware
     * capped it (e.g. a 720p-only front camera asked for 1080p).
     */
    fun captureState(
        width: Int,
        height: Int,
        fps: Int,
        preset: String,
        limited: Boolean,
    ): JSONObject = JSONObject()
        .put("type", "capture")
        .put("width", width)
        .put("height", height)
        .put("fps", fps)
        .put("preset", preset)
        .put("limited", limited)

    fun hello(device: String, platform: String = "android"): JSONObject = JSONObject()
        .put("type", "hello")
        .put("device", device)
        .put("platform", platform)
        .put("appVersion", VERSION)
}
