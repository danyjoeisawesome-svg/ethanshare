package app.ethanshare.engine

import org.json.JSONObject
import java.io.Closeable
import java.io.IOException
import java.net.HttpURLConnection
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicLong

/** Bytes to send, read by position so several chunks can be read at the same time. */
interface Source : Closeable {
  /** Reads up to dst.remaining() bytes at [position]; returns -1 at the end. */
  fun read(dst: ByteBuffer, position: Long): Int
}

/** Where a download is written, by position, so a resumed download continues in place. */
interface Sink {
  fun write(src: ByteBuffer, position: Long)

  /** Throws away what was written (the file changed on the PC; start over). */
  fun truncate()

  /** Called once: [ok] means the file is complete and verified; otherwise discard it. */
  fun finish(ok: Boolean)

  /** Where the finished file is, for opening it (a content:// URI on Android). */
  val location: String? get() = null
}

/** A file to send to the PC. [open] is called only when its turn comes. */
class UploadFile(
  val name: String,
  val size: Long,
  val lastModified: Long,
  val mime: String? = null,
  val relativePath: String? = null,
  val open: () -> Source,
)

/** Thrown inside a transfer when the user paused or cancelled it, or the PC cancelled it. */
internal class Stopped(val reason: Stop) : Exception(reason.name)

enum class Stop { NONE, PAUSE, CANCEL, PC_CANCELLED, UNPAIRED }

/** One transfer as the UI sees it. Thread-safe: transfer threads update it, the UI reads snapshots. */
class Transfer(val id: String, val direction: String, val name: String, size: Long) {
  @Volatile var size: Long = size
  @Volatile var status: String = "queued" // queued | active | retrying | paused | verifying | done | error | cancelled
  @Volatile var error: String? = null
  @Volatile var sha256: String? = null
  @Volatile var verified: Boolean = false
  @Volatile var savedAs: String? = null
  @Volatile var speed: Double = 0.0
  @Volatile var finishedAt: Long = 0
  val done = AtomicLong()

  @Volatile internal var stop: Stop = Stop.NONE
  internal val connections = CopyOnWriteArraySet<HttpURLConnection>()
  internal var serverId: String? = null
  internal var upload: UploadFile? = null
  internal var item: JSONObject? = null
  internal var download: DownloadState? = null
  internal var sinkFor: ((JSONObject) -> Sink)? = null

  // speed sampling (see Engine.tick)
  internal var sampleAt = 0L
  internal var sampleBytes = 0L

  val active get() = status == "queued" || status == "active" || status == "retrying" || status == "verifying"

  internal fun checkStop() {
    if (stop != Stop.NONE) throw Stopped(stop)
  }

  /** Stops in-flight requests at once (pause/cancel): their threads see an IOException, then [checkStop]. */
  internal fun abortConnections() {
    for (c in connections) {
      try {
        c.disconnect()
      } catch (e: Exception) {
        // already closed
      }
    }
  }

  fun toJson(): JSONObject = JSONObject().apply {
    put("id", id)
    put("direction", direction)
    put("name", name)
    put("size", size)
    put("done", done.get())
    put("speed", speed)
    put("status", status)
    put("error", error ?: JSONObject.NULL)
    put("sha256", sha256 ?: JSONObject.NULL)
    put("verified", verified)
    put("savedAs", savedAs ?: JSONObject.NULL)
  }
}

/** A download's progress kept across pause/resume and dropped connections. */
internal class DownloadState(val sink: Sink) {
  var received = 0L
  var etag: String? = null
  var expected: String? = null
  val digest: java.security.MessageDigest = java.security.MessageDigest.getInstance("SHA-256")
}

internal fun backoff(attempt: Int): Long = minOf(8_000L, 500L shl minOf(attempt, 4))

internal fun sleepOrStop(t: Transfer, ms: Long) {
  val until = System.currentTimeMillis() + ms
  while (System.currentTimeMillis() < until) {
    t.checkStop()
    Thread.sleep(minOf(100L, until - System.currentTimeMillis()).coerceAtLeast(1))
  }
}

/** Reads exactly [len] bytes at [position] into [buf]. */
internal fun readFully(src: Source, buf: ByteArray, len: Int, position: Long) {
  val bb = ByteBuffer.wrap(buf, 0, len)
  while (bb.hasRemaining()) {
    val n = src.read(bb, position + bb.position())
    if (n < 0) throw IOException("The file got shorter while it was being sent.")
  }
}
