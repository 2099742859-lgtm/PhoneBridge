package com.phonebridge.app.rtc

import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.util.Log

/**
 * What the hardware video encoders on this device can actually sustain.
 *
 * This matters just as much as the camera's own limits. libwebrtc negotiates
 * whichever codec the offer prefers (we ask for hardware H.264 first), but a
 * sensor that can deliver 4K says nothing about whether the SoC can *encode*
 * 4K in hardware. When it cannot, encoding silently falls back to software —
 * and software 4K costs 200 ms+ per frame, which turns a "higher quality"
 * setting into a much laggier one.
 *
 * So the effective ceiling is min(camera, hardware encoder). Probing that up
 * front is what lets us request the largest picture that is *also* fast.
 */
data class EncoderCapabilities(
    /** MIME of the preferred hardware encoder that was found, if any. */
    val mime: String,
    val name: String,
    val maxWidth: Int,
    val maxHeight: Int,
    val maxFpsAtMaxSize: Int,
) {
    val maxPixels: Int get() = maxWidth * maxHeight

    /** True when the encoder can hold the given frame rate at that size. */
    fun supports(width: Int, height: Int, fps: Int): Boolean =
        width <= maxWidth && height <= maxHeight && fps <= maxFpsAtMaxSize
}

object EncoderProbe {

    private const val TAG = "PB-EncoderProbe"

    /**
     * Codec preference order. H.264 first because the desktop offers it first
     * and it is the cheapest to encode in hardware; VP8 as the fallback since
     * that is what libwebrtc uses when no H.264 encoder is available.
     */
    private val MIME_ORDER = listOf("video/avc", "video/x-vnd.on2.vp8", "video/hevc")

    @Volatile
    private var cache: EncoderCapabilities? = null

    /**
     * Enumerating MediaCodecList can take a few hundred milliseconds, so warm
     * the cache off the main thread at startup and let later calls be instant.
     */
    fun warmUp() {
        if (cache != null) return
        Thread { runCatching { capabilities() } }.start()
    }

    fun capabilities(): EncoderCapabilities? {
        cache?.let { return it }
        val probed = probe()
        cache = probed
        return probed
    }

    private fun probe(): EncoderCapabilities? {
        val list = runCatching { MediaCodecList(MediaCodecList.REGULAR_CODECS) }.getOrNull() ?: return null
        val infos = runCatching { list.codecInfos }.getOrNull() ?: return null

        var best: EncoderCapabilities? = null
        var bestRank = Int.MAX_VALUE

        for (info in infos) {
            if (!info.isEncoder) continue
            if (isSoftwareEncoder(info.name)) continue
            val mime = MIME_ORDER.firstOrNull { type ->
                runCatching { info.getCapabilitiesForType(type) }.isSuccess
            } ?: continue
            val rank = MIME_ORDER.indexOf(mime)

            val caps = runCatching { info.getCapabilitiesForType(mime).videoCapabilities }.getOrNull() ?: continue
            val widths = runCatching { caps.supportedWidths }.getOrNull() ?: continue
            val heights = runCatching { caps.supportedHeights }.getOrNull() ?: continue

            val maxW = widths.upper
            val maxH = heights.upper
            if (maxW <= 0 || maxH <= 0) continue

            // The advertised max size and max frame rate are independent
            // bounds; at full resolution the real ceiling is usually lower.
            // getSupportedFrameRatesFor takes (width, height) and returns a
            // Range<Long> in fps, so the upper bound must be narrowed to Int.
            val fps = runCatching {
                caps.getSupportedFrameRatesFor(maxW, maxH).upper.toInt()
            }.getOrDefault(30)

            val candidate = EncoderCapabilities(mime, info.name, maxW, maxH, fps.coerceAtLeast(1))

            // Prefer the most favoured MIME; within that, the largest picture.
            val better = when {
                rank < bestRank -> true
                rank == bestRank && candidate.maxPixels > (best?.maxPixels ?: 0) -> true
                else -> false
            }
            if (better) {
                best = candidate
                bestRank = rank
            }
            Log.d(TAG, "hw encoder ${info.name} $mime max=${maxW}x${maxH} fps<=$fps")
        }

        if (best == null) Log.w(TAG, "no hardware video encoder found")
        return best
    }

    /**
     * Google's reference codecs are software and far too slow for HD+. The
     * `c2.android.*` names are the Codec2 equivalents of the same thing.
     */
    private fun isSoftwareEncoder(name: String): Boolean {
        val lower = name.lowercase()
        return lower.startsWith("omx.google.") ||
            lower.startsWith("c2.android.") ||
            lower.contains(".sw.") ||
            lower == "a2 software encoder"
    }

    /**
     * Clamps a requested size to what the hardware encoder can sustain at the
     * target frame rate, keeping the original aspect ratio.
     *
     * When no hardware encoder was found we cap at 1080p: software encoding
     * beyond that is unusably slow, and a smooth 1080p beats a stuttering 4K.
     */
    fun clamp(width: Int, height: Int, fps: Int): Triple<Int, Int, Int> {
        val caps = capabilities()
        val limitW: Int
        val limitH: Int
        if (caps == null) {
            limitW = SOFTWARE_FALLBACK_MAX_W
            limitH = SOFTWARE_FALLBACK_MAX_H
        } else {
            limitW = caps.maxWidth
            limitH = caps.maxHeight
        }
        if (width <= limitW && height <= limitH) return Triple(width, height, fps)

        // Scale down preserving aspect ratio so we never distort the picture.
        val scale = minOf(limitW.toDouble() / width, limitH.toDouble() / height)
        val w = ((width * scale).toInt() and INV1).coerceAtLeast(16)
        val h = ((height * scale).toInt() and INV1).coerceAtLeast(16)
        val targetFps = if (caps != null) fps.coerceAtMost(caps.maxFpsAtMaxSize) else fps
        return Triple(w, h, targetFps.coerceAtLeast(1))
    }

    /** Encoder, not camera, is the bottleneck for this request. */
    fun isLimited(width: Int, height: Int): Boolean {
        val caps = capabilities()
        return if (caps == null) {
            width * height > SOFTWARE_FALLBACK_MAX_W * SOFTWARE_FALLBACK_MAX_H
        } else {
            width * height > caps.maxPixels
        }
    }

    /** Even dimensions only — odd sizes make several encoders fail outright. */
    private const val INV1 = -2
    private const val SOFTWARE_FALLBACK_MAX_W = 1920
    private const val SOFTWARE_FALLBACK_MAX_H = 1080
}
