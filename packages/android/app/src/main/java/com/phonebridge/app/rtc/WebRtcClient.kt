package com.phonebridge.app.rtc

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioAttributes
import android.media.MediaRecorder
import android.util.Log
import java.nio.ByteBuffer
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.CameraVideoCapturer
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpParameters
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule

/**
 * Capture / encode presets.
 *
 * `minBitrateBps` matters as much as the maximum: libwebrtc starts a fresh
 * encode around 300 kbps and ramps up over several seconds, which is exactly
 * the "blurry for the first few seconds, then sharp" behaviour. Asking for a
 * high floor makes the first keyframe already look right on a LAN.
 */
enum class VideoQuality(
    val label: String,
    val width: Int,
    val height: Int,
    val fps: Int,
    val minBitrateBps: Int,
    val maxBitrateBps: Int,
) {
    SD("480p", 854, 480, 30, 1_000_000, 2_500_000),
    HD("720p", 1280, 720, 30, 1_500_000, 5_000_000),
    FHD("1080p", 1920, 1080, 30, 3_000_000, 14_000_000),
    QHD("2K", 2560, 1440, 30, 5_000_000, 22_000_000),
    UHD("4K", 3840, 2160, 30, 9_000_000, 40_000_000);

    companion object {
        /**
         * Defaults to the highest preset on purpose. `CameraProbe.clamp` snaps
         * the request down to whatever the lens actually supports, so asking
         * for 4K is really "give me the most pixels this camera has" — a
         * 1080p phone just gets 1080p and the UI says so.
         */
        fun fromName(name: String?): VideoQuality =
            entries.firstOrNull { it.name == name } ?: UHD
    }
}

/**
 * Wraps the libwebrtc peer connection.
 *
 * The desktop is the offerer and publishes three m-lines:
 *   video(recvonly) · audio(recvonly, phone mic) · audio(sendonly, PC sound)
 * so this client only has to attach the camera + mic tracks to the two
 * send-capable transceivers and answer.
 */
class WebRtcClient(
    private val context: Context,
    private val listener: Listener,
) {
    interface Listener {
        fun onIceCandidate(candidate: IceCandidate)
        fun onDataChannelMessage(text: String)
        fun onConnectionState(state: String)
        fun onLocalVideoTrack(track: VideoTrack)
        /**
         * Reported right after the camera starts, and again whenever the preset
         * or lens changes. Carries the resolution we actually asked for *and*
         * whether the hardware had to cap it, so the UI never shows a preset
         * the phone cannot honour.
         */
        fun onCaptureConfig(width: Int, height: Int, fps: Int, limited: Boolean) {}
        /** The data channel just became usable — queued state can be flushed. */
        fun onDataChannelReady() {}
        fun onError(message: String)
    }

    private val eglBase: EglBase = EglBase.create()
    val eglContext: EglBase.Context get() = eglBase.eglBaseContext

    private val factory: PeerConnectionFactory
    private var peerConnection: PeerConnection? = null
    private var surfaceHelper: SurfaceTextureHelper? = null
    private var videoSource: VideoSource? = null
    private var audioSource: AudioSource? = null
    private var capturer: CameraVideoCapturer? = null
    private var dataChannel: DataChannel? = null
    private var videoSender: RtpSender? = null
    private var audioSender: RtpSender? = null

    var videoTrack: VideoTrack? = null
        private set
    var audioTrack: AudioTrack? = null
        private set
    var facing: String = "front"
        private set
    var micEnabled: Boolean = true
        private set

    /** Current capture preset; changing it restarts the camera in place. */
    var quality: VideoQuality = VideoQuality.UHD
        private set

    /**
     * Resolution actually in use after clamping to the lens and hardware
     * encoder ceilings. Drives the bitrate tier, because the requested preset
     * may be far larger than what this device can sustain.
     */
    var effectiveWidth: Int = 0
        private set
    var effectiveHeight: Int = 0
        private set

    init {
        initializeFactory(context)
        // Intel VP8 acceleration stays on, but H.264 High profile is off on
        // purpose: many phone SoCs only expose Baseline in hardware and fall
        // back to software for High, which is the exact opposite of low latency.
        // Baseline hardware encode is what the desktop offer asks for first.
        val encoder = DefaultVideoEncoderFactory(eglBase.eglBaseContext, true, false)
        val decoder = DefaultVideoDecoderFactory(eglBase.eglBaseContext)
        factory = PeerConnectionFactory.builder()
            .setOptions(PeerConnectionFactory.Options())
            .setVideoEncoderFactory(encoder)
            .setVideoDecoderFactory(decoder)
            .setAudioDeviceModule(createAudioModule())
            .createPeerConnectionFactory()
    }

    /* ------------------------------- peer connection ------------------------ */

    fun handleOffer(sdp: String, type: String, onAnswer: (String) -> Unit) {
        try {
            ensurePeerConnection()
        } catch (err: Throwable) {
            listener.onError("无法创建 PeerConnection：${err.message}")
            return
        }
        val pc = peerConnection ?: return
        ensureLocalMedia()

        val remote = SessionDescription(SessionDescription.Type.fromCanonicalForm(type), sdp)
        // setRemoteDescription is asynchronous. Reading `pc.transceivers` before
        // it completes returns the pre-offer list, so attaching the camera/mic
        // there falls through to `pc.addTrack()` — which appends m-lines that an
        // answer is not allowed to carry. Do the attach and the answer from the
        // callback instead, so the offer's transceivers are always in place.
        pc.setRemoteDescription(object : SimpleSdpObserver("setRemote") {
            override fun onSetSuccess() {
                attachLocalTracks()
                pc.createAnswer(object : SimpleSdpObserver("createAnswer") {
                    override fun onCreateSuccess(desc: SessionDescription) {
                        pc.setLocalDescription(object : SimpleSdpObserver("setLocal") {
                            override fun onSetSuccess() {
                                // Encodings only exist once the answer is applied.
                                applyVideoBitrate()
                            }
                        }, desc)
                        onAnswer(desc.description)
                    }

                    override fun onCreateFailure(error: String?) {
                        listener.onError("createAnswer 失败：$error")
                    }
                }, MediaConstraints())
            }

            override fun onSetFailure(error: String?) {
                listener.onError("应用远端 SDP 失败：$error")
            }
        }, remote)
    }

    fun addIceCandidate(sdpMid: String?, sdpMLineIndex: Int, candidate: String) {
        runCatching {
            peerConnection?.addIceCandidate(IceCandidate(sdpMid, sdpMLineIndex, candidate))
        }.onFailure { Log.w(TAG, "addIceCandidate: ${it.message}") }
    }

    private fun ensurePeerConnection() {
        if (peerConnection != null) return
        // LAN-only by design: phone and PC share a subnet, so the host
        // candidate connects directly. Listing a STUN server here is actively
        // harmful — stun.l.google.com is unreachable from mainland China, and
        // ICE would sit waiting for the STUN transaction to time out (several
        // seconds) before falling back to the host candidate. No ICE servers
        // means the very first host candidate pair is used immediately.
        val config = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            // GATHER_ONCE instead of GATHER_CONTINUALLY: on a LAN the host
            // candidate is enough, and continual gathering keeps the socket
            // busy re-probing long after the session is up.
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_ONCE
            iceCandidatePoolSize = 4
            enableCpuOveruseDetection = true
        }
        peerConnection = factory.createPeerConnection(config, observer)
            ?: throw IllegalStateException("createPeerConnection 返回 null")
    }

    private val observer = object : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState) = Unit
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
            listener.onConnectionState(state.name)
        }

        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) = Unit

        override fun onIceCandidate(candidate: IceCandidate) {
            listener.onIceCandidate(candidate)
        }

        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) = Unit
        override fun onAddStream(stream: MediaStream) = Unit
        override fun onRemoveStream(stream: MediaStream) = Unit
        override fun onRenegotiationNeeded() = Unit

        override fun onDataChannel(channel: DataChannel) {
            bindDataChannel(channel)
        }

        override fun onAddTrack(receiver: RtpReceiver, mediaStreams: Array<out MediaStream>) = Unit
    }

    private fun attachLocalTracks() {
        val pc = peerConnection ?: return
        val transceivers = runCatching { pc.transceivers }.getOrDefault(emptyList())

        val videoTx = transceivers.firstOrNull { tx ->
            tx.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO &&
                tx.direction != RtpTransceiver.RtpTransceiverDirection.RECV_ONLY
        }
        val micTx = transceivers.firstOrNull { tx ->
            tx.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO &&
                tx.direction != RtpTransceiver.RtpTransceiverDirection.RECV_ONLY
        }

        videoTrack?.let { track ->
            if (videoTx != null) {
                videoSender = videoTx.sender
                videoTx.sender.setTrack(track, false)
            } else {
                videoSender = pc.addTrack(track, listOf(STREAM_ID))
            }
        }
        audioTrack?.let { track ->
            if (micTx != null) {
                audioSender = micTx.sender
                micTx.sender.setTrack(track, false)
            } else {
                audioSender = pc.addTrack(track, listOf(STREAM_ID))
            }
        }
        Log.d(TAG, "attached local tracks (transceivers=${transceivers.size})")
    }

    /* ---------------------------------- media ------------------------------- */

    private fun ensureLocalMedia() {
        if (videoSource == null) videoSource = factory.createVideoSource(false)
        if (videoTrack == null) {
            val track = factory.createVideoTrack("video0", videoSource)
            videoTrack = track
            listener.onLocalVideoTrack(track)
        }
        if (audioTrack == null) {
            val source = factory.createAudioSource(MediaConstraints())
            audioSource = source
            audioTrack = factory.createAudioTrack("audio0", source).also { it.setEnabled(micEnabled) }
        }
        startCapturer(facing)
    }

    private fun startCapturer(facingName: String) {
        val lens = CameraProbe.lens(context, facingName)

        val helper = surfaceHelper ?: SurfaceTextureHelper.create("PB-CaptureThread", eglBase.eglBaseContext)
            .also { surfaceHelper = it }
        val source = videoSource ?: return

        val newCapturer = CameraProbe.createCapturer(context, facingName, object : CameraVideoCapturer.CameraEventsHandler {
            override fun onCameraError(errorDescription: String?) {
                listener.onError("摄像头错误：$errorDescription")
            }

            override fun onCameraDisconnected() {
                listener.onError("摄像头已断开")
            }

            override fun onCameraFreezed(errorDescription: String?) = Unit
            override fun onCameraOpening(cameraId: String?) = Unit
            override fun onFirstFrameAvailable() = Unit
            override fun onCameraClosed() = Unit
        })

        if (newCapturer == null) {
            // Braces are required: Kotlin identifiers may contain CJK letters,
            // so "$facingName摄像头" parses as one long unresolved name.
            listener.onError(if (lens == null) "这台设备没有可用的${facingName}摄像头" else "无法打开摄像头")
            return
        }

        // Two ceilings, both must hold. First snap to what the sensor can
        // deliver, then to what the hardware encoder can sustain — a 4K sensor
        // on a SoC that cannot encode 4K in hardware would otherwise fall back
        // to software encoding, which is slower than the lower resolution it is
        // protecting. The effective ceiling is min(camera, encoder).
        val (camW, camH, camFps) = CameraProbe.clamp(lens, quality.width, quality.height, quality.fps)
        val (capW, capH, capFps) = EncoderProbe.clamp(camW, camH, camFps)
        val limited = CameraProbe.isLimited(lens, quality.width, quality.height) ||
            EncoderProbe.isLimited(camW, camH)

        this.effectiveWidth = capW
        this.effectiveHeight = capH
        // initialize() throws when the camera is busy (another app grabbed it)
        // or the session is already in use, and startCapture() throws on an
        // unsupported size. Both used to propagate out of a signaling callback
        // and take the whole app down.
        try {
            newCapturer.initialize(helper, context, source.capturerObserver)
            newCapturer.startCapture(capW, capH, capFps)
        } catch (err: Throwable) {
            runCatching { newCapturer.dispose() }
            listener.onError("打开摄像头失败：${err.message ?: err.javaClass.simpleName}")
            return
        }
        capturer = newCapturer
        this.facing = facingName
        Log.d(TAG, "capturing $facingName at ${capW}x${capH}@$capFps (preset=${quality.label} limited=$limited)")
        listener.onCaptureConfig(capW, capH, capFps, limited)
        applyVideoBitrate()
    }

    /**
     * Pins the encoder to the *effective* resolution, not the requested preset.
     *
     * Two reasons this matters. First, without pinning, libwebrtc uses a
     * "balanced" degradation strategy and starts every session near 300 kbps,
     * ramping up over several seconds — exactly the "blurry at first, then
     * sharp" behaviour. Second, the bitrate must match what we actually
     * captured: if 4K was requested but the lens or encoder capped it to
     * 1080p, feeding a 9 Mbps floor into a 1080p stream just wastes bandwidth
     * and can trigger congestion the LAN does not need.
     */
    private fun applyVideoBitrate() {
        val sender = videoSender ?: return
        val tier = bitrateTierFor(effectiveWidth, effectiveHeight)
        runCatching {
            val params = sender.parameters
            if (params.encodings.isNullOrEmpty()) return
            params.encodings.forEach { encoding ->
                encoding.minBitrateBps = tier.minBitrateBps
                encoding.maxBitrateBps = tier.maxBitrateBps
                encoding.maxFramerate = tier.fps
            }
            // Latency first: keep the framerate and let resolution drop under
            // CPU/bandwidth pressure. MAINTAIN_RESOLUTION would instead queue
            // frames to keep the picture sharp, which is felt as lag.
            params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
            val applied = sender.setParameters(params)
            Log.d(TAG, "bitrate ${tier.label} ${tier.minBitrateBps}..${tier.maxBitrateBps} applied=$applied")
        }.onFailure { Log.w(TAG, "applyVideoBitrate: ${it.message}") }
    }

    /**
     * Picks the preset whose pixel count is the smallest one that still covers
     * the effective resolution. Clamping to the encoder may land on a size
     * between two named presets (e.g. 1440x1080); matching the closest tier
     * keeps the bitrate sane instead of overshooting.
     */
    private fun bitrateTierFor(width: Int, height: Int): VideoQuality {
        if (width <= 0 || height <= 0) return quality
        val pixels = width.toLong() * height
        return VideoQuality.entries
            .filter { it.width.toLong() * it.height >= pixels }
            .minByOrNull { it.width.toLong() * it.height }
            ?: VideoQuality.UHD
    }

    /** Switches capture preset; restarts the camera in place, keeps the track. */
    fun setQuality(next: VideoQuality) {
        if (next == quality) return
        quality = next
        if (capturer == null) return
        val old = capturer
        capturer = null
        runCatching { old?.stopCapture() }
        runCatching { old?.dispose() }
        startCapturer(facing)
    }

    /** Swaps the capturer while keeping the same video track / sender. */
    fun switchCamera(facingName: String) {
        if (facingName == facing) return
        val old = capturer
        capturer = null
        runCatching { old?.stopCapture() }
        runCatching { old?.dispose() }
        startCapturer(facingName)
    }

    fun setTorch(on: Boolean): Boolean {
        val manager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return false
        return runCatching {
            val id = manager.cameraIdList.firstOrNull { cid ->
                val lensFacing = manager.getCameraCharacteristics(cid).get(CameraCharacteristics.LENS_FACING)
                (facing == "front" && lensFacing == CameraCharacteristics.LENS_FACING_FRONT) ||
                    (facing == "back" && lensFacing == CameraCharacteristics.LENS_FACING_BACK)
            } ?: return false
            val hasFlash = manager.getCameraCharacteristics(id)
                .get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            if (!hasFlash) return false
            manager.setTorchMode(id, on)
            true
        }.getOrDefault(false)
    }

    fun hasFlash(): Boolean {
        val manager = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return false
        return runCatching {
            val id = manager.cameraIdList.firstOrNull { cid ->
                manager.getCameraCharacteristics(cid).get(CameraCharacteristics.LENS_FACING) ==
                    CameraCharacteristics.LENS_FACING_BACK
            } ?: return false
            manager.getCameraCharacteristics(id).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
        }.getOrDefault(false)
    }

    fun setMicEnabled(enabled: Boolean) {
        micEnabled = enabled
        audioTrack?.setEnabled(enabled)
    }

    /* ------------------------------- data channel --------------------------- */

    private fun bindDataChannel(channel: DataChannel) {
        dataChannel = channel
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) = Unit
            override fun onStateChange() {
                Log.d(TAG, "data channel state=${channel.state()}")
                if (channel.state() == DataChannel.State.OPEN) listener.onDataChannelReady()
            }

            override fun onMessage(buffer: DataChannel.Buffer) {
                val bytes = ByteArray(buffer.data.remaining())
                buffer.data.get(bytes)
                listener.onDataChannelMessage(String(bytes, Charsets.UTF_8))
            }
        })
    }

    fun sendData(text: String): Boolean {
        val channel = dataChannel ?: return false
        return runCatching {
            channel.send(DataChannel.Buffer(ByteBuffer.wrap(text.toByteArray(Charsets.UTF_8)), false))
        }.getOrDefault(false)
    }

    val dataChannelReady: Boolean get() = dataChannel?.state() == DataChannel.State.OPEN

    /* -------------------------------- teardown ------------------------------ */

    fun closePeer() {
        runCatching { dataChannel?.close() }
        dataChannel = null
        runCatching { peerConnection?.close() }
        peerConnection = null
        videoSender = null
        audioSender = null
        runCatching { capturer?.stopCapture() }
        runCatching { capturer?.dispose() }
        capturer = null
    }

    fun dispose() {
        closePeer()
        runCatching { videoTrack?.dispose() }
        runCatching { videoSource?.dispose() }
        runCatching { audioTrack?.dispose() }
        runCatching { audioSource?.dispose() }
        runCatching { surfaceHelper?.dispose() }
        runCatching { factory.dispose() }
        runCatching { eglBase.release() }
        videoTrack = null
        audioTrack = null
        videoSource = null
        audioSource = null
        surfaceHelper = null
    }

    private fun createAudioModule(): JavaAudioDeviceModule {
        val attributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        // Plain MIC source, no hardware AEC/NS. libwebrtc's defaults are tuned
        // for a phone call: VOICE_COMMUNICATION puts the device into
        // MODE_IN_COMMUNICATION, enables echo cancellation + noise suppression
        // and routes playback to the earpiece. For "play the PC's audio" that
        // sounds muffled and narrowband, and the volume slider (STREAM_MUSIC)
        // has no effect. Music on a LAN needs none of that processing.
        val builder = JavaAudioDeviceModule.builder(context)
            .setAudioAttributes(attributes)
            .setAudioSource(MediaRecorder.AudioSource.MIC)
            .setUseHardwareAcousticEchoCanceler(false)
            .setUseHardwareNoiseSuppressor(false)
        return builder.createAudioDeviceModule()
    }

    private open class SimpleSdpObserver(private val tag: String) : SdpObserver {
        open override fun onCreateSuccess(desc: SessionDescription) = Unit
        open override fun onSetSuccess() = Unit
        open override fun onCreateFailure(error: String?) {
            Log.w(TAG, "$tag createFailure: $error")
        }

        open override fun onSetFailure(error: String?) {
            Log.w(TAG, "$tag setFailure: $error")
        }
    }
    companion object {
        private const val TAG = "PB-WebRTC"
        private const val STREAM_ID = "phonebridge"

        @Volatile
        private var factoryInitialized = false

        fun initializeFactory(context: Context) {
            if (factoryInitialized) return
            synchronized(this) {
                if (factoryInitialized) return
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                        .setEnableInternalTracer(false)
                        .createInitializationOptions(),
                )
                factoryInitialized = true
            }
        }
    }
}
