package app.ethanshare.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * Runs while any transfer is active, so it continues with the screen off or the app in the
 * background. "Connected device" type: Android's recommended type for transfers to a nearby
 * device, without the time limit of the data-sync type. Holds a wake lock and a Wi-Fi lock so the
 * phone doesn't throttle Wi-Fi mid-transfer, and shows progress in its notification.
 */
class TransferService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null
  private var lastUpdate = 0L

  override fun onCreate() {
    super.onCreate()
    instance = this
    val nm = getSystemService(NotificationManager::class.java)
    nm.createNotificationChannel(
      NotificationChannel(CHANNEL, "Transfers", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Progress of files being sent or received"
        setShowBadge(false)
      },
    )
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE)
    } catch (e: Exception) {
      // Not allowed right now (e.g. started from the background): transfers still run while the app is open.
      stopSelf()
      return
    }
    wakeLock = getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "EthanShare:transfer")
      .apply { acquire(6 * 60 * 60 * 1000L) }
    wifiLock = getSystemService(WifiManager::class.java)
      .createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "EthanShare:transfer")
      .apply { setReferenceCounted(false); acquire() }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    update(force = true)
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    instance = null
    wifiLock?.takeIf { it.isHeld }?.release()
    wakeLock?.takeIf { it.isHeld }?.release()
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun update(force: Boolean = false) {
    if (!Core.engine.busy) {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
      stopSelf()
      return
    }
    val now = System.currentTimeMillis()
    if (!force && now - lastUpdate < 1_000) return
    lastUpdate = now
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, build())
  }

  private fun build(): Notification {
    val ts = Core.engine.snapshot().getJSONArray("transfers")
    var size = 0L
    var done = 0L
    var speed = 0.0
    var count = 0
    var ups = 0
    for (i in 0 until ts.length()) {
      val t = ts.getJSONObject(i)
      if (t.getString("status") !in setOf("queued", "active", "retrying", "verifying")) continue
      count++
      if (t.getString("direction") == "up") ups++
      size += t.getLong("size")
      done += t.getLong("done")
      speed += t.getDouble("speed")
    }
    val pct = if (size > 0) (done * 100 / size).toInt().coerceIn(0, 100) else 0
    val title = when {
      count == 0 -> "EthanShare"
      ups == count -> "Sending $count file${if (count == 1) "" else "s"} to your PC"
      ups == 0 -> "Receiving $count file${if (count == 1) "" else "s"} from your PC"
      else -> "Transferring $count files"
    }
    val open = PendingIntent.getActivity(
      this,
      0,
      Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_sys_upload)
      .setContentTitle(title)
      .setContentText("$pct% · ${formatSpeed(speed)}")
      .setProgress(100, pct, size == 0L)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setContentIntent(open)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  private fun formatSpeed(bps: Double): String = when {
    bps >= 1e6 -> "%.1f MB/s".format(bps / 1e6)
    bps >= 1e3 -> "%.0f kB/s".format(bps / 1e3)
    else -> "starting…"
  }

  companion object {
    private const val CHANNEL = "transfers"
    private const val NOTIFICATION_ID = 1
    @Volatile private var instance: TransferService? = null
    @Volatile private var starting = 0L

    fun ensureRunning(ctx: Context) {
      val s = instance
      if (s != null) {
        s.update()
        return
      }
      val now = System.currentTimeMillis()
      if (now - starting < 2_000) return // already asked
      starting = now
      try {
        Core.startService(ctx)
      } catch (e: Exception) {
        // The app is in the background and Android won't start the service; the transfer still runs.
      }
    }

    fun refresh() {
      instance?.update()
    }
  }
}
