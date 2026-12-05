package com.phonebridge.app

import android.app.Application
import android.content.Context
import android.media.AudioManager
import android.os.Build
import android.util.Log
import com.phonebridge.app.net.DiscoveredHub
import com.phonebridge.app.net.HubDiscovery
import com.phonebridge.app.net.PairingApi
import com.phonebridge.app.net.UpdateChecker
import com.phonebridge.app.rtc.EncoderProbe
import com.phonebridge.app.rtc.VideoQuality
import com.phonebridge.app.rtc.WebRtcClient
import com.phonebridge.app.signaling.SignalingClient
import com.phonebridge.app.util.Protocol
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.VideoTrack

enum class Phase { NEEDS_PAIR, CONNECTING, READY }

data class UiState(
    val phase: Phase = Phase.NEEDS_PAIR,
    val deviceName: String = "Android",
    val hostInput: String = "",
    val portInput: String = "8787",
    val codeInput: String = "",
    val account: String = "",
    val error: String? = null,
    val discovered: List<DiscoveredHub> = emptyList(),
    val facing: String = "front",
    val torch: Boolean = false,
    val hasFlash: Boolean = false,
    val quality: VideoQuality = VideoQuality.UHD,
    /** Resolution the camera actually opened at, after clamping to hardware. */
    val captureWidth: Int = 0,
    val captureHeight: Int = 0,
    val captureFps: Int = 0,
    /** True when the preset exceeds what this lens supports. */
    val captureLimited: Boolean = false,
    val micMuted: Boolean = false,
    val volume: Float = 0.85f,
    val desktopOnline: Boolean = false,
    val connected: Boolean = false,
    val status: String = "未连接",
    /** Set when GitHub reports a release newer than Protocol.VERSION. */
    val latestVersion: String? = null,
    val updateChecked: Boolean = false,
)

/**
 * Single source of truth for the phone: owns the signaling socket, the WebRTC
 * peer and the persisted pairing data.
 */
class BridgeController(private val app: Application) {

    private val prefs = app.getSharedPreferences("phonebridge", Context.MODE_PRIVATE)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _state = MutableStateFlow(UiState(deviceName = defaultDeviceName()))
    val state: StateFlow<UiState> = _state.asStateFlow()

    private val _videoTrack = MutableStateFlow<VideoTrack?>(null)
    val videoTrack: StateFlow<VideoTrack?> = _videoTrack.asStateFlow()

    val eglContext: EglBase.Context = EglBase.create().eglBaseContext

    private val rtc: WebRtcClient = WebRtcClient(app, object : WebRtcClient.Listener {
        override fun onIceCandidate(candidate: IceCandidate) {
            val payload = JSONObject()
                .put("candidate", candidate.sdp)
                .put("sdpMid", candidate.sdpMid)
                .put("sdpMLineIndex", candidate.sdpMLineIndex)
            val peer = desktopPeerId ?: return
            signaling?.sendSignal(peer, "candidate", payload)
        }

        override fun onDataChannelMessage(text: String) {
            val json = runCatching { JSONObject(text) }.getOrNull() ?: return
            if (json.optString("type") == "cmd") {
                handleControl(json.optString("action"), json.opt("value"))
            }
        }

        override fun onConnectionState(state: String) {
            Log.d(TAG, "peer connection state=$state")
            val connected = state == "CONNECTED"
            _state.update {
                it.copy(
                    connected = connected,
                    status = when (state) {
                        "CONNECTED" -> "已连接，画面传输中"
                        "CONNECTING" -> "正在建立画面通道…"
                        "DISCONNECTED" -> "画面连接中断"
                        "FAILED" -> "画面连接失败"
                        else -> it.status
                    },
                )
            }
            if (connected) {
                sendData(Protocol.cameraState(_state.value.facing, _state.value.torch))
                sendData(Protocol.micState(_state.value.micMuted))
                applyPlaybackAudioRoute()
            }
        }

        override fun onLocalVideoTrack(track: VideoTrack) {
            _videoTrack.value = track
        }

        override fun onCaptureConfig(width: Int, height: Int, fps: Int, limited: Boolean) {
            _state.update {
                it.copy(
                    captureWidth = width,
                    captureHeight = height,
                    captureFps = fps,
                    captureLimited = limited,
                )
            }
            // Push the real numbers to the desktop so its HUD shows what the
            // phone is actually capturing, not just the preset we asked for.
            // The preset is sent as the enum name (e.g. "FHD") so the desktop
            // toolbar select can match it directly.
            sendData(Protocol.captureState(width, height, fps, _state.value.quality.name, limited))
        }

        override fun onError(message: String) {
            _state.update { it.copy(error = message) }
        }

        /**
         * The first capture report is produced while the camera starts, which is
         * before the data channel finishes opening — it used to be dropped, so
         * the desktop HUD never learned the real resolution. Replay the newest
         * dropped state now that the channel is usable.
         */
        override fun onDataChannelReady() {
            val queued = pendingData ?: return
            pendingData = null
            if (rtc.sendData(queued.toString())) {
                Log.d(TAG, "flushed queued ${queued.optString("type")}")
            }
        }
    })

    private var signaling: SignalingClient? = null
    private var discovery: HubDiscovery? = null
    private var desktopPeerId: String? = null
    private var token: String = ""
    private var host: String = ""
    private var port: Int = Protocol.DEFAULT_PORT
    private var reconnectJob: Job? = null
    private var reconnectAttempt = 0
    /** Newest state payload the data channel was not open for yet. */
    private var pendingData: JSONObject? = null

    init {
        _state.update { it.copy(hasFlash = rtc.hasFlash()) }
        // Enumerating MediaCodecList can take a few hundred ms, so warm the
        // encoder probe off the main thread now. By the time the first capture
        // starts (or the user switches preset) the result is already cached.
        EncoderProbe.warmUp()
    }

    /* -------------------------------- lifecycle ----------------------------- */

    fun start() {
        if (discovery == null) {
            discovery = HubDiscovery(app) { hubs -> _state.update { it.copy(discovered = hubs) } }
            discovery?.start()
        }
        // Restore the capture preset before any session starts so the very
        // first frame is already at the right size.
        val savedQuality = VideoQuality.fromName(prefs.getString(KEY_QUALITY, null))
        rtc.setQuality(savedQuality)
        _state.update { it.copy(quality = savedQuality) }
        val savedToken = prefs.getString(KEY_TOKEN, null)
        val savedHost = prefs.getString(KEY_HOST, null)
        if (!savedToken.isNullOrBlank() && !savedHost.isNullOrBlank()) {
            token = savedToken
            host = savedHost
            port = prefs.getInt(KEY_PORT, Protocol.DEFAULT_PORT)
            _state.update {
                it.copy(
                    phase = Phase.CONNECTING,
                    account = prefs.getString(KEY_ACCOUNT, "").orEmpty(),
                    hostInput = savedHost,
                    portInput = port.toString(),
                    status = "正在连接电脑…",
                )
            }
            // A reinstalled desktop regenerates its signing secret, so the saved
            // token can be dead on arrival. Probe it first — otherwise the app
            // sits on "连接中…" forever with no way forward.
            scope.launch {
                val probe = withContext(Dispatchers.IO) { PairingApi.probeSession(host, port, token) }
                if (probe == PairingApi.SessionProbe.UNAUTHORIZED) {
                    handleUnpaired("配对已失效（电脑端重装或数据结构变化），请重新输入配对码")
                } else {
                    connectSocket()
                }
            }
        }
        checkUpdate()
    }

    /** Asks GitHub for the newest release; silent when offline. */
    fun checkUpdate() {
        scope.launch {
            val latest = withContext(Dispatchers.IO) { UpdateChecker.latestVersion() }
            _state.update {
                it.copy(
                    updateChecked = true,
                    latestVersion = latest?.takeIf { v -> UpdateChecker.compare(v, Protocol.VERSION) > 0 },
                )
            }
        }
    }

    fun stop() {
        discovery?.stop()
        discovery = null
        reconnectJob?.cancel()
        signaling?.close()
        signaling = null
        rtc.closePeer()
    }

    fun releaseAll() {
        stop()
        rtc.dispose()
    }

    /* --------------------------------- pairing ------------------------------ */

    fun updateDeviceName(name: String) = _state.update { it.copy(deviceName = name.take(40)) }
    fun updateHost(value: String) = _state.update { it.copy(hostInput = value.trim(), error = null) }
    fun updatePort(value: String) = _state.update { it.copy(portInput = value.filter { c -> c.isDigit() }.take(5)) }
    fun updateCode(value: String) = _state.update { it.copy(codeInput = value.filter { c -> c.isDigit() }.take(6), error = null) }
    fun clearError() = _state.update { it.copy(error = null) }

    /**
     * Called from a scanned pairing link. Scanning should *connect*, not just
     * fill three text fields, so this kicks off pairing immediately.
     */
    fun prefill(hostValue: String, portValue: Int, code: String) {
        _state.update {
            it.copy(hostInput = hostValue, portInput = portValue.toString(), codeInput = code, error = null)
        }
        if (hostValue.isNotBlank() && code.length == 6) pair()
    }

    fun pair() {
        val snapshot = _state.value
        val (resolvedHost, resolvedPort) = parseAddress(
            snapshot.hostInput,
            snapshot.portInput.toIntOrNull() ?: Protocol.DEFAULT_PORT,
        )
        if (resolvedHost.isBlank()) {
            _state.update { it.copy(error = "请填写电脑的 IP 地址，例如 192.168.1.20") }
            return
        }
        if (snapshot.codeInput.length != 6) {
            _state.update { it.copy(error = "配对码是电脑上显示的 6 位数字") }
            return
        }

        scope.launch {
            _state.update { it.copy(phase = Phase.CONNECTING, error = null, status = "正在配对…") }
            val outcome = withContext(Dispatchers.IO) {
                runCatching { PairingApi.redeem(resolvedHost, resolvedPort, snapshot.codeInput, snapshot.deviceName) }
            }
            outcome.onSuccess { result ->
                token = result.token
                host = resolvedHost
                port = resolvedPort
                prefs.edit()
                    .putString(KEY_TOKEN, result.token)
                    .putString(KEY_HOST, resolvedHost)
                    .putInt(KEY_PORT, resolvedPort)
                    .putString(KEY_ACCOUNT, result.account)
                    .apply()
                _state.update {
                    it.copy(
                        phase = Phase.READY,
                        account = result.account,
                        hostInput = resolvedHost,
                        portInput = resolvedPort.toString(),
                        error = null,
                        status = "配对成功，正在连接…",
                    )
                }
                reconnectAttempt = 0
                connectSocket()
            }.onFailure { error ->
                _state.update {
                    it.copy(
                        phase = Phase.NEEDS_PAIR,
                        status = "未连接",
                        error = error.message ?: "配对失败，请检查 IP 与配对码",
                    )
                }
            }
        }
    }

    fun unpair() {
        reconnectJob?.cancel()
        signaling?.close()
        signaling = null
        rtc.closePeer()
        desktopPeerId = null
        token = ""
        prefs.edit().remove(KEY_TOKEN).apply()
        _videoTrack.value = null
        stopBridgeService()
        _state.update {
            it.copy(
                phase = Phase.NEEDS_PAIR,
                desktopOnline = false,
                connected = false,
                status = "未连接",
            )
        }
    }

    /** Nothing is streaming after an unpair, so give up the foreground slot. */
    private fun stopBridgeService() {
        runCatching { app.stopService(android.content.Intent(app, BridgeService::class.java)) }
    }

    fun reconnectNow() {
        if (token.isBlank()) return
        reconnectJob?.cancel()
        _state.update { it.copy(phase = Phase.READY, status = "正在重新连接…") }
        connectSocket()
    }

    /** The desktop dropped us: forget the token and surface a clear reason. */
    private fun handleUnpaired(message: String) {
        reconnectJob?.cancel()
        reconnectAttempt = 0
        signaling?.close()
        signaling = null
        rtc.closePeer()
        desktopPeerId = null
        token = ""
        prefs.edit().remove(KEY_TOKEN).apply()
        _videoTrack.value = null
        stopBridgeService()
        _state.update {
            it.copy(
                phase = Phase.NEEDS_PAIR,
                desktopOnline = false,
                connected = false,
                status = "未连接",
                error = message,
            )
        }
    }

    /* -------------------------------- signaling ----------------------------- */

    private fun connectSocket() {
        if (token.isBlank() || host.isBlank()) return
        signaling?.close()
        val client = SignalingClient(
            host = host,
            port = port,
            token = token,
            deviceName = _state.value.deviceName,
            listener = object : SignalingClient.Listener {
                override fun onOpen() {
                    reconnectAttempt = 0
                    _state.update { it.copy(status = "已连接中枢，等待电脑…") }
                }

                override fun onMessage(type: String, json: JSONObject) = handleMessage(type, json)

                override fun onClosed(code: Int, reason: String) {
                    // 4403 means the desktop unpaired this phone. Retrying would
                    // loop forever on a token that can never work again, so drop
                    // the saved pairing and go back to the pairing screen.
                    if (code == 4403) {
                        handleUnpaired("已在电脑端解除配对，请重新扫码连接")
                        return
                    }
                    // 4401 = the hub no longer recognises the token (its store
                    // was rebuilt). Same dead end — retrying is pointless.
                    if (code == 4401) {
                        handleUnpaired("配对令牌已失效，请重新输入配对码")
                        return
                    }
                    _state.update { it.copy(connected = false, desktopOnline = false, status = "连接已断开（$code）") }
                    scheduleReconnect()
                }

                override fun onFailure(message: String) {
                    _state.update { it.copy(connected = false, desktopOnline = false, status = "连接失败：$message") }
                    scheduleReconnect()
                }
            },
        )
        signaling = client
        client.connect()
    }

    private fun scheduleReconnect() {
        if (token.isBlank()) return
        val phase = _state.value.phase
        // CONNECTING matters as much as READY: a restored session starts there,
        // and the old guard made it impossible to retry — the UI just sat on
        // "连接中…" forever because the button is disabled in that phase.
        if (phase != Phase.READY && phase != Phase.CONNECTING) return
        if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
            handleUnpaired("连不上电脑（检查 IP、同一 Wi-Fi、电脑防火墙），或重新配对")
            return
        }
        reconnectJob?.cancel()
        val delayMs = (1000L * (1 shl reconnectAttempt.coerceAtMost(4))).coerceAtMost(15_000L)
        reconnectAttempt += 1
        reconnectJob = scope.launch {
            delay(delayMs)
            val now = _state.value.phase
            if (token.isNotBlank() && (now == Phase.READY || now == Phase.CONNECTING)) connectSocket()
        }
    }

    private fun handleMessage(type: String, json: JSONObject) {
        when (type) {
            "hello.ok" -> {
                val account = json.optJSONObject("account")?.optString("login").orEmpty()
                var desktop: String? = null
                val peers = json.optJSONArray("peers")
                if (peers != null) {
                    for (i in 0 until peers.length()) {
                        val peer = peers.optJSONObject(i) ?: continue
                        if (peer.optString("role") == "desktop") desktop = peer.optString("peerId")
                    }
                }
                desktopPeerId = desktop
                _state.update {
                    it.copy(
                        // Restored sessions enter as CONNECTING; nothing used to
                        // promote them, so the setup screen stayed on "连接中…"
                        // even though the socket was already up.
                        phase = Phase.READY,
                        account = account.ifBlank { it.account },
                        desktopOnline = desktop != null,
                        status = if (desktop != null) "电脑在线，等待画面" else "等待电脑连接",
                    )
                }
                sendData(Protocol.hello(_state.value.deviceName))
            }

            "peer.joined" -> {
                val peer = json.optJSONObject("peer") ?: return
                if (peer.optString("role") == "desktop") {
                    desktopPeerId = peer.optString("peerId")
                    _state.update { it.copy(desktopOnline = true, status = "电脑在线，正在协商画面…") }
                }
            }

            "peer.left" -> {
                val peer = json.optJSONObject("peer") ?: return
                if (peer.optString("role") == "desktop") {
                    desktopPeerId = null
                    rtc.closePeer()
                    _state.update { it.copy(desktopOnline = false, connected = false, status = "电脑已离线") }
                }
            }

            "signal" -> handleSignal(json)

            "control" -> handleControl(json.optString("action"), json.opt("value"))

            "error" -> _state.update { it.copy(error = json.optString("message")) }
        }
    }

    private fun handleSignal(json: JSONObject) {
        val kind = json.optString("kind")
        val payload = json.optJSONObject("payload") ?: return
        when (kind) {
            "offer" -> {
                val sdp = payload.optString("sdp")
                val type = payload.optString("type", "offer")
                if (sdp.isBlank()) return
                rtc.handleOffer(sdp, type) { answer ->
                    val peer = desktopPeerId ?: return@handleOffer
                    signaling?.sendSignal(peer, "answer", JSONObject().put("type", "answer").put("sdp", answer))
                }
            }

            "candidate" -> {
                val candidate = payload.optString("candidate")
                if (candidate.isBlank()) return
                rtc.addIceCandidate(
                    sdpMid = payload.optString("sdpMid").takeIf { it.isNotBlank() },
                    sdpMLineIndex = payload.optInt("sdpMLineIndex", 0),
                    candidate = candidate,
                )
            }
        }
    }

    private fun handleControl(action: String, value: Any?) {
        when (action) {
            "camera.facing" -> switchCamera((value as? String) ?: "front")
            "camera.switch" -> switchCamera(if (_state.value.facing == "front") "back" else "front")
            "camera.quality" -> setQuality(VideoQuality.fromName(value as? String))
            "torch" -> setTorch((value as? Boolean) ?: !_state.value.torch)
            "volume" -> setVolume((value as? Number)?.toFloat() ?: _state.value.volume)
            "mic.mute" -> setMicMuted((value as? Boolean) ?: !_state.value.micMuted)
        }
    }

    /* ---------------------------------- media ------------------------------- */

    fun switchCamera(facing: String) {
        if (facing == _state.value.facing) return
        rtc.switchCamera(facing)
        _state.update { it.copy(facing = facing, torch = false) }
        sendData(Protocol.cameraState(facing, false))
    }

    fun setTorch(on: Boolean) {
        val ok = rtc.setTorch(on)
        if (!ok) {
            _state.update { it.copy(error = "当前摄像头不支持手电筒") }
            return
        }
        _state.update { it.copy(torch = on) }
        sendData(Protocol.cameraState(_state.value.facing, on))
    }

    fun toggleTorch() = setTorch(!_state.value.torch)

    fun setMicMuted(muted: Boolean) {
        rtc.setMicEnabled(!muted)
        _state.update { it.copy(micMuted = muted) }
        // Tell the desktop so its "手机端静音" button reflects the real state,
        // no matter which side toggled it.
        sendData(Protocol.micState(muted))
    }

    fun setVolume(value: Float) {
        val manager = app.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val max = manager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
        val index = (max * value).toInt().coerceIn(0, max)
        runCatching { manager.setStreamVolume(AudioManager.STREAM_MUSIC, index, 0) }
        _state.update { it.copy(volume = value) }
    }

    /**
     * Play the PC's audio as media, not as a phone call.
     *
     * libwebrtc's Android ADM puts the device into MODE_IN_COMMUNICATION for the
     * lifetime of a session, which routes playback through the voice path:
     * earpiece instead of speakers, narrowband, extra DSP — the "sounds like a
     * phone call, and the volume slider does nothing" symptom. Reset the mode
     * once the session is up so the stream keeps its full bandwidth.
     */
    private fun applyPlaybackAudioRoute() {
        val manager = app.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        runCatching {
            manager.mode = AudioManager.MODE_NORMAL
            @Suppress("DEPRECATION")
            manager.isSpeakerphoneOn = true
            val max = manager.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
            val index = (max * _state.value.volume).toInt().coerceIn(0, max)
            manager.setStreamVolume(AudioManager.STREAM_MUSIC, index, 0)
        }
    }

    fun setQuality(next: VideoQuality) {
        if (next == _state.value.quality) return
        rtc.setQuality(next)
        prefs.edit().putString(KEY_QUALITY, next.name).apply()
        _state.update { it.copy(quality = next) }
    }

    /* ---------------------------------- helpers ------------------------------ */

    private fun sendData(json: JSONObject) {
        if (rtc.sendData(json.toString())) {
            pendingData = null
            return
        }
        // Channel not open yet (or its buffer is full). These payloads are state
        // snapshots, so keeping only the newest one is enough — it is replayed
        // from onDataChannelReady().
        pendingData = json
        Log.d(TAG, "data channel not ready, queueing ${json.optString("type")}")
    }

    private fun parseAddress(rawHost: String, fallbackPort: Int): Pair<String, Int> {
        var value = rawHost.trim()
            .removePrefix("http://")
            .removePrefix("https://")
            .removePrefix("ws://")
            .trim()
            .trimEnd('/')
        value = value.substringBefore("/")
        if (value.isBlank()) return "" to fallbackPort
        val parts = value.split(":")
        val hostPart = parts[0].trim()
        val portPart = parts.getOrNull(1)?.toIntOrNull() ?: fallbackPort
        return hostPart to portPart
    }

    private fun defaultDeviceName(): String {
        val maker = Build.MANUFACTURER?.replaceFirstChar { it.uppercase() } ?: ""
        val model = Build.MODEL ?: ""
        return listOf(maker, model).filter { it.isNotBlank() }.joinToString(" ").ifBlank { "Android" }
    }

    private companion object {
        const val TAG = "PB-Controller"
        const val KEY_TOKEN = "token"
        const val KEY_HOST = "host"
        const val KEY_PORT = "port"
        const val KEY_ACCOUNT = "account"
        const val KEY_QUALITY = "quality"
        /** Give up (and send the user back to pairing) after this many tries. */
        const val MAX_RECONNECT_ATTEMPTS = 6
    }
}
