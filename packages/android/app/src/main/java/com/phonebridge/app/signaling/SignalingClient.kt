package com.phonebridge.app.signaling

import android.os.Handler
import android.os.Looper
import com.phonebridge.app.util.Protocol
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

/**
 * Thin WebSocket client for the hub's signaling channel. All callbacks are
 * dispatched on the main thread so the rest of the app can touch UI state.
 */
class SignalingClient(
    private val host: String,
    private val port: Int,
    private val token: String,
    private val deviceName: String,
    private val listener: Listener,
) {
    interface Listener {
        fun onOpen()
        fun onMessage(type: String, json: JSONObject)
        fun onClosed(code: Int, reason: String)
        fun onFailure(message: String)
    }

    private val main = Handler(Looper.getMainLooper())
    private var socket: WebSocket? = null
    private var closedByUser = false

    private val client = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS) // keep the socket open
        .pingInterval(20, TimeUnit.SECONDS)
        .build()

    fun connect() {
        closedByUser = false
        val url = Protocol.wsUrl(host, port, token, deviceName)
        val request = Request.Builder().url(url).build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                main.post { listener.onOpen() }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val json = runCatching { JSONObject(text) }.getOrNull() ?: return
                val type = json.optString("type")
                main.post { listener.onMessage(type, json) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                main.post { if (!closedByUser) listener.onClosed(code, reason) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                main.post { if (!closedByUser) listener.onFailure(t.message ?: "网络错误") }
            }
        })
    }

    fun send(json: JSONObject): Boolean = socket?.send(json.toString()) ?: false

    fun sendSignal(to: String, kind: String, payload: JSONObject) = send(Protocol.signal(to, kind, payload))

    fun sendControl(to: String, action: String, value: Any? = null) = send(Protocol.control(to, action, value))

    fun close() {
        closedByUser = true
        runCatching { socket?.close(1000, "bye") }
        socket = null
    }
}
