package app.ethanshare.mobile

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.content.ContextCompat
import app.ethanshare.engine.Engine
import app.ethanshare.engine.Store
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors

/**
 * One engine for the whole app process: the React Native screen, the share-menu entry and the
 * background service all use it. While a transfer runs, [TransferService] keeps the process alive
 * (screen off, app in the background) and shows progress in a notification.
 */
object Core {
  lateinit var engine: Engine
    private set
  private lateinit var app: Application
  private val listeners = CopyOnWriteArraySet<() -> Unit>()
  private val pendingShare = ArrayList<Uri>()
  val io = Executors.newCachedThreadPool()

  @Volatile var restoring = true
    private set

  fun init(application: Application) {
    if (::engine.isInitialized) return
    app = application
    val prefs = application.getSharedPreferences("ethanshare", Context.MODE_PRIVATE)
    val store = object : Store {
      override fun get(key: String): String? = prefs.getString(key, null)
      override fun put(key: String, value: String?) {
        prefs.edit().apply { if (value == null) remove(key) else putString(key, value) }.apply()
      }
    }
    engine = Engine(store) { changed() }
    io.execute {
      try {
        engine.restore()
      } finally {
        restoring = false
        sendPending()
        changed()
      }
    }
  }

  fun addListener(l: () -> Unit) = listeners.add(l)

  fun removeListener(l: () -> Unit) = listeners.remove(l)

  /** The engine's snapshot plus what only the app knows. */
  fun state(): JSONObject = engine.snapshot().apply {
    put("restoring", restoring)
    put("pendingShare", synchronized(pendingShare) { pendingShare.size })
  }

  private fun changed() {
    for (l in listeners) {
      try {
        l()
      } catch (e: Exception) {
        // a listener that went away
      }
    }
    if (engine.busy) TransferService.ensureRunning(app) else TransferService.refresh()
  }

  /** Files from the Share menu: sent now if paired, otherwise as soon as pairing completes. */
  fun share(uris: List<Uri>) {
    if (uris.isEmpty()) return
    synchronized(pendingShare) { pendingShare.addAll(uris) }
    io.execute { sendPending() }
    changed()
  }

  fun sendPending() {
    if (!::engine.isInitialized || !engine.paired) return
    val uris = synchronized(pendingShare) { ArrayList(pendingShare).also { pendingShare.clear() } }
    if (uris.isEmpty()) return
    val files = uris.mapNotNull { AndroidFiles.uploadFile(app, it) }
    if (files.isNotEmpty()) engine.send(files)
    changed()
  }

  /** Uris carried by a Share-menu intent (one file or several). */
  fun urisFrom(intent: Intent?): List<Uri> {
    if (intent == null) return emptyList()
    return when (intent.action) {
      Intent.ACTION_SEND -> listOfNotNull(
        if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        else @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM),
      )
      Intent.ACTION_SEND_MULTIPLE ->
        (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
        else @Suppress("DEPRECATION") intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)) ?: emptyList()
      else -> emptyList()
    }
  }

  fun startService(ctx: Context) {
    ContextCompat.startForegroundService(ctx, Intent(ctx, TransferService::class.java))
  }
}
