package com.phonebridge.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/**
 * Keeps the process in the foreground while the phone is acting as a camera.
 *
 * Two Android behaviours make this mandatory:
 *  - Since Android 9 a background app loses camera access, so the preview and
 *    the captured frames die the moment the screen turns off or the user
 *    switches apps.
 *  - With targetSdk 34 a foreground service must declare *what* it uses, and
 *    the camera/microphone types are only granted to a service that asks for
 *    them (plus the matching FOREGROUND_SERVICE_* permissions).
 *
 * Started from MainActivity once camera/mic permission is granted — calling
 * startForeground with the camera type before that throws a SecurityException.
 * The service owns no state: BridgeController is created by the Application, so
 * this is purely "keep the process alive and the camera permitted".
 */
class BridgeService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            startForegroundCompat()
        } catch (err: Throwable) {
            // Permission revoked between the check and here, or the platform
            // refused the type. Don't crash: just drop the service.
            Log.w(TAG, "startForeground failed: ${err.message}")
            stopSelf()
            return START_NOT_STICKY
        }
        return START_NOT_STICKY
    }

    private fun startForegroundCompat() {
        val notification = buildNotification()
        // The camera/microphone service types only exist from API 30; passing an
        // unknown type value to the API 29 overload throws at runtime.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val type = ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA or
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            startForeground(NOTIFICATION_ID, notification, type)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "画面传输", NotificationManager.IMPORTANCE_LOW).apply {
            description = "保持摄像头与麦克风在后台可用"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    @Suppress("DEPRECATION")
    private fun buildNotification(): Notification {
        val launch = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingFlags =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
        val contentIntent = PendingIntent.getActivity(this, 0, launch, pendingFlags)

        val builder: Notification.Builder =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(this, CHANNEL_ID)
            } else {
                Notification.Builder(this)
            }
        return builder
            .setContentTitle("PhoneBridge 运行中")
            .setContentText("摄像头与麦克风保持可用，锁屏不会中断画面")
            .setSmallIcon(android.R.drawable.ic_menu_camera)
            .setOngoing(true)
            .setContentIntent(contentIntent)
            .build()
    }

    companion object {
        private const val TAG = "PB-Service"
        private const val CHANNEL_ID = "phonebridge_bridge"
        private const val NOTIFICATION_ID = 1001

        /** Safe to call repeatedly; ignored on platforms without FGS. */
        fun start(context: Context) {
            val intent = Intent(context, BridgeService::class.java)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (err: Throwable) {
                Log.w(TAG, "startForegroundService failed: ${err.message}")
            }
        }
    }
}
