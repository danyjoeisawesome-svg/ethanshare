package app.ethanshare.engine

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Small persistent key/value store: SharedPreferences on Android, a map in tests. */
interface Store {
  fun get(key: String): String?
  fun put(key: String, value: String?)
}

/**
 * Everything the app does with the PC, independent of Android: pairing, the PC's live events,
 * and the transfer queue. The UI renders [snapshot]; [onChange] says when to read it again
 * (throttled to a few times a second while transfers run).
 */
class Engine(private val store: Store, private val onChange: () -> Unit) {
  @Volatile private var pc: PcConnection? = null
  @Volatile var paired = false
    private set
  @Volatile var pcName: String? = null
    private set
  @Volatile private var pendingPairing: JSONObject? = null
  @Volatile private var shared = JSONArray()
  @Volatile private var lastRevoked: String? = null
  @Volatile private var chunkPool: ExecutorService = Executors.newFixedThreadPool(4, named("es-chunk"))

  private val transfers = CopyOnWriteArrayList<Transfer>()
  private val fileQueue: ExecutorService = Executors.newFixedThreadPool(3, named("es-file"))
  private val downloadQueue: ExecutorService = Executors.newFixedThreadPool(2, named("es-download"))
  private val misc: ExecutorService = Executors.newCachedThreadPool(named("es-misc"))
  private val ticker: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor(named("es-tick"))
  private val dirty = AtomicBoolean(false)
  @Volatile private var events: Thread? = null
  @Volatile private var eventsConn: HttpURLConnection? = null

  init {
    ticker.scheduleWithFixedDelay({ tick() }, 250, 250, TimeUnit.MILLISECONDS)
  }

  // ---------------------------------------------------------------- pairing

  /** Step 1: the QR code was scanned. Returns { pcName, expiresAt, maxAttempts }; the PC now shows a PIN. */
  fun startPairing(qrText: String, deviceName: String): JSONObject {
    val qr = QrCode.parse(qrText)
    val samePc = store.get("baseUrl") == qr.baseUrl && store.get("fp") == qr.fingerprint
    // Keep the device cookie for the same PC, so its partial uploads still resume.
    val jar = if (samePc) CookieJar(loadCookies()) else CookieJar()
    stopEvents()
    paired = false
    val conn = PcConnection(qr.baseUrl, qr.fingerprint, jar) { saveCookies(jar) }
    val r = conn.json("POST", "/api/pair/start", JSONObject().put("token", qr.token).put("deviceName", deviceName))
    pc = conn
    store.put("baseUrl", qr.baseUrl)
    store.put("fp", qr.fingerprint)
    saveCookies(jar)
    pendingPairing = r
    pcName = r.optString("pcName", "").ifEmpty { null }
    changed(now = true)
    return r
  }

  /** Step 2: the PIN shown on the PC. Throws [ApiException] (wrong_pin with attemptsLeft, expired, ...). */
  fun verifyPin(pin: String) {
    val conn = pc ?: throw IllegalStateException("Scan the PC's QR code first.")
    val pairing = pendingPairing ?: throw IllegalStateException("Scan the PC's QR code first.")
    val r = conn.json("POST", "/api/pair/verify", JSONObject().put("pairingId", pairing.getString("pairingId")).put("pin", pin))
    pendingPairing = null
    becamePaired(r)
  }

  /** On app start: reconnects to the last PC if its session is still valid. */
  fun restore(): Boolean {
    val base = store.get("baseUrl") ?: return false
    val fp = store.get("fp") ?: return false
    val jar = CookieJar(loadCookies())
    val conn = PcConnection(base, fp, jar) { saveCookies(jar) }
    pc = conn
    return try {
      val info = conn.json("GET", "/api/info")
      if (info.optBoolean("paired")) {
        becamePaired(info)
        true
      } else {
        false
      }
    } catch (e: Exception) {
      false
    }
  }

  private fun becamePaired(info: JSONObject) {
    paired = true
    lastRevoked = null
    pcName = info.optString("pcName", "").ifEmpty { pcName }
    store.put("pcName", pcName)
    val streams = info.optJSONObject("config")?.optInt("parallelStreams", 4) ?: 4
    chunkPool.shutdownNow()
    chunkPool = Executors.newFixedThreadPool(streams.coerceIn(1, 8), named("es-chunk"))
    startEvents()
    changed(now = true)
  }

  /** Ends the session on both sides (the PC is told, transfers stop). */
  fun disconnect() {
    val conn = pc
    for (t in transfers) if (t.active || t.status == "paused") stopTransfer(t, Stop.CANCEL)
    stopEvents()
    paired = false
    pendingPairing = null
    shared = JSONArray()
    changed(now = true)
    if (conn != null) {
      misc.execute {
        try {
          conn.json("POST", "/api/session/disconnect")
        } catch (e: Exception) {
          // the PC may already be gone
        }
      }
    }
  }

  // ---------------------------------------------------------------- events from the PC

  private fun startEvents() {
    stopEvents()
    val conn = pc ?: return
    val th = Thread({ eventLoop(conn) }, "es-events")
    th.isDaemon = true
    events = th
    th.start()
  }

  private fun stopEvents() {
    val th = events
    events = null
    eventsConn?.disconnect()
    th?.interrupt()
  }

  private fun eventLoop(conn: PcConnection) {
    val me = Thread.currentThread()
    while (events === me && paired) {
      try {
        val c = conn.open("GET", "/api/events", mapOf("Accept" to "text/event-stream"))
        c.readTimeout = 60_000 // the PC pings every 20 s
        eventsConn = c
        val code = c.responseCode
        conn.keepCookies(c)
        if (code == 401) {
          revoked("not_paired")
          return
        }
        if (code != 200) throw IOException("events: $code")
        BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { r ->
          var event = "message"
          val data = StringBuilder()
          while (events === me) {
            val line = r.readLine() ?: break
            when {
              line.isEmpty() -> {
                if (data.isNotEmpty()) onEvent(event, data.toString())
                event = "message"
                data.setLength(0)
              }
              line.startsWith("event:") -> event = line.substring(6).trim()
              line.startsWith("data:") -> data.append(line.substring(5).trim())
            }
          }
        }
      } catch (e: Exception) {
        // dropped: try again shortly
      }
      if (events !== me) return
      try {
        Thread.sleep(3_000)
      } catch (e: InterruptedException) {
        return
      }
    }
  }

  private fun onEvent(event: String, data: String) {
    val obj = try {
      JSONObject(data)
    } catch (e: Exception) {
      return
    }
    when (event) {
      "hello" -> pcName = obj.optString("pcName", "").ifEmpty { pcName }
      "shared" -> shared = obj.optJSONArray("items") ?: JSONArray()
      "revoked" -> revoked(obj.optString("reason", "pc"))
      else -> return
    }
    changed(now = true)
  }

  private fun revoked(reason: String) {
    paired = false
    lastRevoked = reason
    shared = JSONArray()
    events = null
    for (t in transfers) if (t.active) stopTransfer(t, Stop.UNPAIRED)
    changed(now = true)
  }

  // ---------------------------------------------------------------- transfers

  /** Queues files to send. Returns their transfer ids. */
  fun send(files: List<UploadFile>): List<String> = files.map { f ->
    val t = Transfer("up-" + UUID.randomUUID(), "up", f.name, f.size)
    t.upload = f
    transfers.add(t)
    startUpload(t)
    t.id
  }

  /** Downloads a shared item (by its id in the PC's share list) into [sink]. */
  fun download(itemId: String, sinkFor: (JSONObject) -> Sink): String {
    val item = (0 until shared.length()).map { shared.getJSONObject(it) }.firstOrNull { it.optString("id") == itemId }
      ?: throw IllegalArgumentException("The PC no longer shares this item.")
    val name = if (item.optString("kind") == "folder") item.getString("name") + ".zip" else item.getString("name")
    val t = Transfer("down-" + UUID.randomUUID(), "down", name, item.optLong("size"))
    t.item = item
    t.sinkFor = sinkFor
    transfers.add(t)
    startDownload(t)
    return t.id
  }

  fun pause(id: String) {
    val t = find(id) ?: return
    if (t.active && t.status != "verifying") stopTransfer(t, Stop.PAUSE)
  }

  fun resume(id: String) {
    val t = find(id) ?: return
    if (t.status != "paused" && t.status != "error") return
    if (t.direction == "up") startUpload(t) else startDownload(t)
  }

  fun cancel(id: String) {
    val t = find(id) ?: return
    if (t.active || t.status == "paused") stopTransfer(t, Stop.CANCEL)
    if (t.status == "paused" || t.status == "error") finishCancelled(t)
  }

  /** Removes finished transfers from the list. */
  fun clearFinished() {
    transfers.removeAll { it.status == "done" || it.status == "cancelled" || it.status == "error" }
    changed(now = true)
  }

  val busy: Boolean get() = transfers.any { it.active }

  private fun find(id: String) = transfers.firstOrNull { it.id == id }

  private fun startUpload(t: Transfer) {
    t.stop = Stop.NONE
    t.status = "queued"
    changed(now = true)
    fileQueue.execute {
      run(t) { Uploader({ pc ?: throw IOException("Not connected") }, chunkPool).run(t, t.upload!!) { changed() } }
    }
  }

  private fun startDownload(t: Transfer) {
    t.stop = Stop.NONE
    t.status = "queued"
    changed(now = true)
    downloadQueue.execute {
      run(t) {
        // A new download, or a retry after a failure: start a fresh file. After a pause, continue.
        if (t.download == null) t.download = DownloadState(t.sinkFor!!(t.item!!))
        Downloader { pc ?: throw IOException("Not connected") }.run(t) { changed() }
      }
    }
  }

  /** Runs one transfer and turns its outcome into a status. */
  private fun run(t: Transfer, body: () -> Unit) {
    if (t.stop != Stop.NONE) {
      // Paused or cancelled while still waiting for its turn.
      if (t.stop == Stop.CANCEL) finishCancelled(t) else t.status = "paused"
      changed(now = true)
      return
    }
    try {
      if (!paired) throw Stopped(Stop.UNPAIRED)
      body()
      t.status = "done"
      t.speed = 0.0
      t.finishedAt = System.currentTimeMillis()
    } catch (e: Throwable) {
      val stop = (e as? Stopped)?.reason ?: t.stop
      t.speed = 0.0
      when (stop) {
        Stop.PAUSE -> t.status = "paused"
        Stop.CANCEL -> finishCancelled(t)
        Stop.PC_CANCELLED -> {
          t.status = "cancelled"
          t.error = "Cancelled on the PC."
          t.download?.sink?.finish(false)
          t.download = null
        }
        Stop.UNPAIRED -> {
          t.status = "error"
          t.error = "Disconnected from the PC."
        }
        Stop.NONE -> {
          t.status = "error"
          t.error = when (e) {
            is ApiException -> e.message
            is IOException -> "Connection to the PC was lost."
            else -> e.message ?: e.toString()
          }
        }
      }
      if (t.status == "error" && t.direction == "down") {
        t.download?.sink?.finish(false)
        t.download = null
        t.done.set(0)
      }
    }
    changed(now = true)
  }

  private fun stopTransfer(t: Transfer, why: Stop) {
    t.stop = why
    t.abortConnections()
    if (why == Stop.PAUSE && t.direction == "up") {
      val conn = pc
      val sid = t.serverId
      if (conn != null && sid != null) {
        misc.execute {
          try {
            conn.json("POST", "/api/uploads/$sid/pause", JSONObject().put("paused", true))
          } catch (e: Exception) {
            // informational only
          }
        }
      }
    }
  }

  private fun finishCancelled(t: Transfer) {
    if (t.status == "cancelled") return
    t.status = "cancelled"
    t.speed = 0.0
    t.download?.sink?.finish(false)
    t.download = null
    val conn = pc
    val sid = t.serverId
    if (t.direction == "up" && conn != null && sid != null) {
      misc.execute {
        try {
          conn.json("DELETE", "/api/uploads/$sid")
        } catch (e: Exception) {
          // already gone
        }
      }
    }
    changed(now = true)
  }

  // ---------------------------------------------------------------- state for the UI

  fun snapshot(): JSONObject = JSONObject().apply {
    put("paired", paired)
    put("pairing", pendingPairing != null)
    put("pcName", pcName ?: store.get("pcName") ?: JSONObject.NULL)
    put("knownPc", store.get("baseUrl") != null)
    put("revoked", lastRevoked ?: JSONObject.NULL)
    put("shared", shared)
    put("transfers", JSONArray().apply { transfers.forEach { put(it.toJson()) } })
  }

  private fun changed(now: Boolean = false) {
    dirty.set(true)
    if (now) tick()
  }

  /** Speeds over the last ~2 s, and a throttled change notification while anything moves. */
  @Synchronized private fun tick() {
    val now = System.currentTimeMillis()
    var moving = false
    for (t in transfers) {
      if (t.status != "active" && t.status != "retrying") continue
      moving = true
      val bytes = t.done.get()
      if (t.sampleAt == 0L) {
        t.sampleAt = now
        t.sampleBytes = bytes
      } else if (now - t.sampleAt >= 1_000) {
        val inst = (bytes - t.sampleBytes) * 1000.0 / (now - t.sampleAt)
        t.speed = if (t.speed == 0.0) inst else t.speed * 0.5 + inst * 0.5
        t.sampleAt = now
        t.sampleBytes = bytes
      }
    }
    if (moving || dirty.getAndSet(false)) {
      try {
        onChange()
      } catch (e: Exception) {
        // the UI went away
      }
    }
  }

  private fun loadCookies(): Map<String, String> {
    val json = store.get("cookies") ?: return emptyMap()
    return try {
      val o = JSONObject(json)
      o.keys().asSequence().associateWith { o.getString(it) }
    } catch (e: Exception) {
      emptyMap()
    }
  }

  private fun saveCookies(jar: CookieJar) {
    val o = JSONObject()
    for ((k, v) in jar.snapshot()) o.put(k, v)
    store.put("cookies", o.toString())
  }

  fun shutdown() {
    stopEvents()
    for (pool in listOf(fileQueue, downloadQueue, chunkPool, misc, ticker)) pool.shutdownNow()
  }

  private fun named(prefix: String) = java.util.concurrent.ThreadFactory { r ->
    Thread(r, "$prefix-${UUID.randomUUID().toString().take(4)}").apply { isDaemon = true }
  }
}
