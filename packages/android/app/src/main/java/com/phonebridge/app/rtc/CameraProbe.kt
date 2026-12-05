package com.phonebridge.app.rtc

import android.content.Context
import android.util.Log
import org.webrtc.Camera2Enumerator
import org.webrtc.CameraEnumerationAndroid
import org.webrtc.CameraEnumerationAndroid.CaptureFormat
import org.webrtc.CameraVideoCapturer
import org.webrtc.Size

/**
 * What a given lens can actually deliver.
 *
 * libwebrtc's Camera2Session silently picks "the closest supported size that
 * does not exceed the request". That is reasonable behaviour, but it means
 * asking a 720p-only front camera for 4K quietly gives you 720p — and the user
 * cannot tell whether a soft picture comes from the preset, the network or the
 * hardware. Probing the real limits up front lets us clamp the request to
 * something the sensor supports and report back what the phone can truly do.
 */
data class LensCapabilities(
    val name: String,
    val facing: String,
    val maxWidth: Int,
    val maxHeight: Int,
    val maxFps: Int,
    /** Supported resolutions, largest first. */
    val sizes: List<Size>,
) {
    val maxPixels: Int get() = maxWidth * maxHeight
}

object CameraProbe {

    private const val TAG = "PB-CameraProbe"

    @Volatile
    private var cache: List<LensCapabilities>? = null

    /** Hardware capabilities never change at runtime, so probe once. */
    fun lenses(context: Context): List<LensCapabilities> {
        cache?.let { return it }
        val probed = probe(context)
        cache = probed
        return probed
    }

    fun lens(context: Context, facing: String): LensCapabilities? =
        lenses(context).firstOrNull { it.facing == facing }

    private fun probe(context: Context): List<LensCapabilities> {
        if (!Camera2Enumerator.isSupported(context)) {
            Log.w(TAG, "Camera2 unsupported, cannot probe")
            return emptyList()
        }
        val enumerator = Camera2Enumerator(context)
        val out = mutableListOf<LensCapabilities>()

        for (deviceName in enumerator.deviceNames) {
            val facing = when {
                enumerator.isFrontFacing(deviceName) -> "front"
                enumerator.isBackFacing(deviceName) -> "back"
                // External / unknown lenses are not addressable by our UI.
                else -> continue
            }
            // Phones expose several back lenses (wide / ultrawide / telephoto)
            // but libwebrtc only ever opens the first one matching the facing,
            // so keep just one entry per side.
            if (out.any { it.facing == facing }) continue

            @Suppress("UNCHECKED_CAST")
            val formats = runCatching { enumerator.getSupportedFormats(deviceName) as List<CaptureFormat> }
                .getOrNull()
                .orEmpty()
            if (formats.isEmpty()) {
                Log.w(TAG, "$deviceName ($facing) reported no formats")
                continue
            }

            val sizes = formats
                .map { Size(it.width, it.height) }
                .distinct()
                .sortedWith(compareByDescending<Size> { it.width * it.height }.thenByDescending { it.width })
            val best = sizes.first()
            // Framerate bounds are in milli-frames-per-second.
            val maxFps = (formats.maxOf { it.framerate.max } / 1000).coerceAtLeast(15)

            out += LensCapabilities(deviceName, facing, best.width, best.height, maxFps, sizes)
            Log.d(TAG, "$facing/$deviceName max=${best.width}x${best.height} fps<=$maxFps sizes=${sizes.size}")
        }
        return out
    }

    /**
     * Snaps a preset to what the lens can really do, using libwebrtc's own
     * "closest size that does not exceed the request" rule, so the capture we
     * start and the number we report can never disagree.
     */
    fun clamp(lens: LensCapabilities?, width: Int, height: Int, fps: Int): Triple<Int, Int, Int> {
        if (lens == null || lens.sizes.isEmpty()) return Triple(width, height, fps)
        val closest = runCatching {
            CameraEnumerationAndroid.getClosestSupportedSize(lens.sizes, width, height)
        }.getOrNull()
        val w = closest?.width ?: width.coerceAtMost(lens.maxWidth)
        val h = closest?.height ?: height.coerceAtMost(lens.maxHeight)
        return Triple(w, h, fps.coerceAtMost(lens.maxFps))
    }

    /** True when the lens cannot reach the preset, so the desktop can say so. */
    fun isLimited(lens: LensCapabilities?, width: Int, height: Int): Boolean {
        if (lens == null) return false
        return lens.maxPixels < width * height
    }

    /**
     * Opens a capturer for the requested facing, preferring the probed device
     * name so the capability report and the actual capture always match.
     */
    fun createCapturer(
        context: Context,
        facing: String,
        handler: CameraVideoCapturer.CameraEventsHandler,
    ): CameraVideoCapturer? {
        if (!Camera2Enumerator.isSupported(context)) return null
        val enumerator = Camera2Enumerator(context)
        val deviceName = lens(context, facing)?.name
            ?: enumerator.deviceNames.firstOrNull { name ->
                if (facing == "front") enumerator.isFrontFacing(name) else enumerator.isBackFacing(name)
            }
            ?: enumerator.deviceNames.firstOrNull()
            ?: return null
        return enumerator.createCapturer(deviceName, handler)
    }
}
