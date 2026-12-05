package com.phonebridge.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.phonebridge.app.rtc.VideoQuality
import com.phonebridge.app.ui.PhoneBridgeTheme
import com.phonebridge.app.util.Protocol
import org.webrtc.EglBase
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoTrack

class MainActivity : ComponentActivity() {

    private val controller: BridgeController
        get() = (application as PhoneBridgeApp).controller

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handleIntent(intent)

        setContent {
            PhoneBridgeTheme {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    AppRoot(controller)
                }
            }
        }
        ensurePermissions()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntent(intent)
    }

    private fun handleIntent(intent: Intent?) {
        Protocol.parsePairLink(intent?.data)?.let { link ->
            controller.prefill(link.host, link.port, link.code)
        }
    }

    private fun ensurePermissions() {
        val needed = mutableListOf<String>()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            needed += Manifest.permission.CAMERA
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed += Manifest.permission.RECORD_AUDIO
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            needed += Manifest.permission.POST_NOTIFICATIONS
        }
        if (needed.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, needed.toTypedArray(), REQUEST_CODE)
        }
    }

    private companion object {
        const val REQUEST_CODE = 1001
    }
}

@Composable
private fun AppRoot(controller: BridgeController) {
    val state by controller.state.collectAsStateWithLifecycle()
    if (state.phase == Phase.READY) {
        LiveScreen(controller, state)
    } else {
        SetupScreen(controller, state)
    }
}

/* --------------------------------- setup screen ---------------------------- */

@Composable
private fun SetupScreen(controller: BridgeController, state: UiState) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 22.dp, vertical = 28.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("PhoneBridge", fontSize = 28.sp, fontWeight = FontWeight.Bold)
        Text(
            "把手机变成电脑的摄像头、扬声器和麦克风",
            fontSize = 13.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Card(
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
            shape = RoundedCornerShape(18.dp),
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("连接电脑", fontSize = 15.sp, fontWeight = FontWeight.SemiBold)

                OutlinedTextField(
                    value = state.hostInput,
                    onValueChange = controller::updateHost,
                    label = { Text("电脑 IP（如 192.168.1.20）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = state.portInput,
                        onValueChange = controller::updatePort,
                        label = { Text("端口") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedTextField(
                        value = state.codeInput,
                        onValueChange = controller::updateCode,
                        label = { Text("配对码") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        modifier = Modifier.weight(1.5f),
                    )
                }

                OutlinedTextField(
                    value = state.deviceName,
                    onValueChange = controller::updateDeviceName,
                    label = { Text("设备名称") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                Button(
                    onClick = controller::pair,
                    enabled = state.phase != Phase.CONNECTING,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(48.dp),
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Text(if (state.phase == Phase.CONNECTING) "连接中…" else "连接")
                }

                state.error?.let { message ->
                    Text(message, color = MaterialTheme.colorScheme.error, fontSize = 12.sp)
                }
            }
        }

        if (state.discovered.isNotEmpty()) {
            Text("同一网络下发现", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            state.discovered.forEach { hub ->
                OutlinedButton(
                    onClick = {
                        controller.updateHost(hub.host)
                        controller.updatePort(hub.port.toString())
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("${hub.name}   ${hub.host}:${hub.port}", fontSize = 12.sp)
                }
            }
        }

        Text(
            "电脑端打开 PhoneBridge → 复制 6 位配对码；也可以直接用手机扫电脑上的二维码。",
            fontSize = 12.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(8.dp))
    }
}

/* --------------------------------- live screen ----------------------------- */

@Composable
private fun LiveScreen(controller: BridgeController, state: UiState) {
    val track by controller.videoTrack.collectAsStateWithLifecycle()

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(
                Modifier
                    .size(8.dp)
                    .background(if (state.connected) Color(0xFF22C55E) else Color(0xFFF59E0B), CircleShape),
            )
            Text(
                state.status,
                fontSize = 12.sp,
                modifier = Modifier.weight(1f),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text("离线模式", fontSize = 11.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            TextButton(onClick = controller::unpair) { Text("解除配对", fontSize = 12.sp) }
        }

        Box(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .clip(RoundedCornerShape(18.dp))
                .background(Color.Black),
        ) {
            CameraPreview(
                track = track,
                eglContext = controller.eglContext,
                mirror = state.facing == "front",
                modifier = Modifier.fillMaxSize(),
            )

            Column(
                Modifier
                    .align(Alignment.TopStart)
                    .fillMaxWidth()
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                // Quality presets scroll horizontally: five labels do not fit a
                // narrow portrait screen, and an overflow would clip the last
                // one. Scrolling keeps every preset reachable without resizing.
                Row(
                    Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    VideoQuality.entries.forEach { preset ->
                        val active = state.quality == preset
                        FilledTonalButton(
                            onClick = { controller.setQuality(preset) },
                            contentPadding = tinyPadding(),
                            colors = ButtonDefaults.filledTonalButtonColors(
                                containerColor = if (active) MaterialTheme.colorScheme.primary
                                else Color.Black.copy(alpha = 0.45f),
                                contentColor = if (active) MaterialTheme.colorScheme.onPrimary else Color.White,
                            ),
                        ) { Text(preset.label, fontSize = 11.sp) }
                    }
                }

                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (state.captureLimited) {
                        Text(
                            "硬件上限 ${state.captureWidth}×${state.captureHeight}",
                            fontSize = 10.sp,
                            color = Color(0xFFFCA5A5),
                            modifier = Modifier.weight(1f),
                        )
                    } else {
                        Spacer(Modifier.weight(1f))
                    }
                    FilledTonalButton(onClick = { controller.switchCamera("front") }, contentPadding = tinyPadding()) {
                        Text("前摄", fontSize = 11.sp)
                    }
                    FilledTonalButton(onClick = { controller.switchCamera("back") }, contentPadding = tinyPadding()) {
                        Text("后摄", fontSize = 11.sp)
                    }
                    if (state.hasFlash) {
                        FilledTonalButton(
                            onClick = controller::toggleTorch,
                            contentPadding = tinyPadding(),
                            colors = ButtonDefaults.filledTonalButtonColors(
                                containerColor = if (state.torch) Color(0xFFF59E0B) else MaterialTheme.colorScheme.surfaceVariant,
                            ),
                        ) { Text(if (state.torch) "关灯" else "手电", fontSize = 11.sp) }
                    }
                }
            }

            Row(
                Modifier
                    .align(Alignment.BottomCenter)
                    .padding(10.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                FilledTonalButton(onClick = { controller.setMicMuted(!state.micMuted) }, contentPadding = tinyPadding()) {
                    Text(if (state.micMuted) "开麦" else "静音", fontSize = 11.sp)
                }
                Text("音量", fontSize = 11.sp, color = Color.White)
                Slider(
                    value = state.volume,
                    onValueChange = controller::setVolume,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        Button(
            onClick = { if (state.listening) controller.stopListening() else controller.startListening() },
            modifier = Modifier
                .fillMaxWidth()
                .height(52.dp),
            shape = RoundedCornerShape(14.dp),
            colors = ButtonDefaults.buttonColors(
                containerColor = if (state.listening) Color(0xFFEF4444) else MaterialTheme.colorScheme.primary,
            ),
        ) {
            Text(if (state.listening) "停止听写（电脑端会实时收到文字）" else "开始语音输入", fontSize = 14.sp)
        }

        if (state.partialText.isNotBlank()) {
            Text(
                state.partialText,
                fontSize = 13.sp,
                color = MaterialTheme.colorScheme.secondary,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        if (state.transcript.isNotBlank()) {
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                shape = RoundedCornerShape(14.dp),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("已发送", fontSize = 12.sp, modifier = Modifier.weight(1f))
                        TextButton(onClick = controller::clearTranscript) { Text("清空", fontSize = 11.sp) }
                    }
                    Text(
                        state.transcript.trim().takeLast(300),
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(onClick = { controller.setLanguage(if (state.language == "zh-CN") "en-US" else "zh-CN") }) {
                Text(if (state.language == "zh-CN") "识别语言：中文" else "识别语言：English", fontSize = 11.sp)
            }
            Spacer(Modifier.weight(1f))
            TextButton(onClick = controller::reconnectNow) { Text("重连", fontSize = 11.sp) }
        }

        state.error?.let { message ->
            Text(message, color = MaterialTheme.colorScheme.error, fontSize = 12.sp)
        }
    }
}

private fun tinyPadding() = androidx.compose.foundation.layout.PaddingValues(horizontal = 10.dp, vertical = 4.dp)

/* ------------------------------- camera preview ---------------------------- */

@Composable
private fun CameraPreview(
    track: VideoTrack?,
    eglContext: EglBase.Context,
    mirror: Boolean,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val renderer = remember {
        SurfaceViewRenderer(context).apply {
            init(eglContext, null)
            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FILL)
            setEnableHardwareScaler(true)
            setMirror(mirror)
        }
    }

    AndroidView(factory = { renderer }, update = { it.setMirror(mirror) }, modifier = modifier)

    LaunchedEffect(track, renderer) {
        if (track != null) track.addSink(renderer)
    }

    DisposableEffect(track, renderer) {
        onDispose {
            if (track != null) runCatching { track.removeSink(renderer) }
        }
    }

    DisposableEffect(renderer) {
        onDispose { runCatching { renderer.release() } }
    }
}
