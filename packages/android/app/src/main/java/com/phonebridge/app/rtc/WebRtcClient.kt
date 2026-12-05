package com.phonebridge.app.rtc

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioAttributes
import android.util.Log
import java.nio.ByteBuffer
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.Camera2Enumerator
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
    HD("720p", 1280, 720, 30, 1_500_000, 4_000_000),
    FHD("1080p", 1920, 1080, 30, 2_500_000, 10_000_000),
    QHD("2K", 2560, 1440, 30, 4_000_000, 16_000_000);

    companion object {
        fun fromName(name: String?): VideoQuality =
            entries.firstOrNull { it.name == name } ?: FHD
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
    var quality: VideoQuality = VideoQuality.FHD
        private set

    init {
        initializeFactory(context)
        val encoder = DefaultVideoEncoderFactory(eglBase.eglBaseContext, true, true)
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
        ensurePeerConnection()
        val pc = peerConnection ?: return
        ensureLocalMedia()

        val remote = SessionDescription(SessionDescription.Type.fromCanonicalForm(type), sdp)
        pc.setRemoteDescription(SimpleSdpObserver("setRemote"), remote)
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

    fun addIceCandidate(sdpMid: String?, sdpMLineIndex: Int, candidate: String) {
        runCatching {
            peerConnection?.addIceCandidate(IceCandidate(sdpMid, sdpMLineIndex, candidate))
        }.onFailure { Log.w(TAG, "addIceCandidate: ${it.message}") }
    }

    private fun ensurePeerConnection() {
        if (peerConnection != null) return
        val iceServers = listOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun1.l.google.com:19302").createIceServer(),
        )
        val config = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            // GATHER_ONCE instead of GATHER_CONTINUALLY: on a LAN the host
            // candidate is enough, and continual gathering keeps the socket
            // busy re-probing STUN long after the session is up.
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
        val enumerator = Camera2Enumerator(context)
        val deviceName = enumerator.deviceNames.firstOrNull { name ->
            if (facingName == "front") enumerator.isFrontFacing(name) else enumerator.isBackFacing(name)
        } ?: enumerator.deviceNames.firstOrNull()

        if (deviceName == null) {
            listener.onError("这台设备没有可用的摄像头")
            return
        }

        val helper = surfaceHelper ?: SurfaceTextureHelper.create("PB-CaptureThread", eglBase.eglBaseContext)
            .also { surfaceHelper = it }
        val source = videoSource ?: return

        val newCapturer = enumerator.createCapturer(deviceName, object : CameraVideoCapturer.CameraEventsHandler {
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
            listener.onError("无法打开摄像头 $deviceName")
            return
        }

        // libwebrtc's Camera2Session picks the closest supported size that does
        // not exceed the request, so asking for 1080p on a 720p-only camera
        // degrades gracefully instead of failing.
        newCapturer.initialize(helper, context, source.capturerObserver)
        newCapturer.startCapture(quality.width, quality.height, quality.fps)
        capturer = newCapturer
        this.facing = facingName
        Log.d(TAG, "capturing with $deviceName ($facingName) at ${quality.width}x${quality.height}@${quality.fps}")
        applyVideoBitrate()
    }

    /**
     * Pins the encoder to the current preset.
     *
     * Without this libwebrtc uses a "balanced" degradation strategy and starts
     * every session near 300 kbps, ramping up over several seconds and
     * downscaling whenever the CPU estimator twitches — which is exactly the
     * soft, laggy picture you get on a LAN that has bandwidth to spare.
     */
    private fun applyVideoBitrate() {
        val sender = videoSender ?: return
        runCatching {
            val params = sender.parameters
            if (params.encodings.isNullOrEmpty()) return
            params.encodings.forEach { encoding ->
                encoding.minBitrateBps = quality.minBitrateBps
                encoding.maxBitrateBps = quality.maxBitrateBps
                encoding.maxFramerate = quality.fps
            }
            // Resolution first: on a LAN there is bandwidth to spare, so under
            // momentary CPU pressure keep the picture sharp and drop fps
            // instead of going soft.
            params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
            val applied = sender.setParameters(params)
            Log.d(TAG, "bitrate ${quality.label} ${quality.minBitrateBps}..${quality.maxBitrateBps} applied=$applied")
        }.onFailure { Log.w(TAG, "applyVideoBitrate: ${it.message}") }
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
        val builder = JavaAudioDeviceModule.builder(context).setAudioAttributes(attributes)
        runCatching {
            if (JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported()) {
                builder.setUseHardwareAcousticEchoCanceler(true)
            }
        }
        runCatching {
            if (JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported()) {
                builder.setUseHardwareNoiseSuppressor(true)
            }
        }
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
