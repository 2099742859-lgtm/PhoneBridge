package com.phonebridge.app.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val PhoneBridgeColors = darkColorScheme(
    primary = Color(0xFF3B82F6),
    onPrimary = Color(0xFFFFFFFF),
    primaryContainer = Color(0xFF1D4ED8),
    onPrimaryContainer = Color(0xFFE8F0FF),
    secondary = Color(0xFF60A5FA),
    onSecondary = Color(0xFF08111F),
    background = Color(0xFF0F1115),
    onBackground = Color(0xFFE8EAF0),
    surface = Color(0xFF171C26),
    onSurface = Color(0xFFE8EAF0),
    surfaceVariant = Color(0xFF1D2330),
    onSurfaceVariant = Color(0xFF9AA3B7),
    outline = Color(0xFF2A3242),
    error = Color(0xFFEF4444),
    onError = Color(0xFFFFFFFF),
)

@Composable
fun PhoneBridgeTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = PhoneBridgeColors,
        typography = Typography(),
        content = content,
    )
}
