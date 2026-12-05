package com.phonebridge.app.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val PhoneBridgeColors = darkColorScheme(
    primary = Color(0xFFFFFFFF),
    onPrimary = Color(0xFF000000),
    primaryContainer = Color(0xFF1C1C1F),
    onPrimaryContainer = Color(0xFFF4F4F5),
    secondary = Color(0xFFCFCFD6),
    onSecondary = Color(0xFF000000),
    background = Color(0xFF0A0A0B),
    onBackground = Color(0xFFF4F4F5),
    surface = Color(0xFF151517),
    onSurface = Color(0xFFF4F4F5),
    surfaceVariant = Color(0xFF1C1C1F),
    onSurfaceVariant = Color(0xFF8A8A92),
    outline = Color(0xFF2A2A2E),
    error = Color(0xFFF4F4F5),
    onError = Color(0xFF000000),
)

@Composable
fun PhoneBridgeTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = PhoneBridgeColors,
        typography = Typography(),
        content = content,
    )
}
