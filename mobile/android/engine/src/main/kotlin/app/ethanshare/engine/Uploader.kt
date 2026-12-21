package app.ethanshare.engine

import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Future

/**
 * Phone -> PC, the same protocol as the phone web page (docs/PROTOCOL.md section 3):
 * POST /api/uploads, then chunks PUT in parallel, each with its SHA-256, then the manifest root.
 * Calling init again for the same file returns the chunks the PC already has, so a paused or
 * interrupted upload resumes, even after the app or the PC restarted.
 */
internal class Uploader(private val pc: () -> PcConnection, private val chunkPool: ExecutorService) {

  fun run(t: Transfer, f: UploadFile, onChange: () -> Unit) {
    t.status = "active"
    t.error = null
    onChange()
    f.open().use { src ->
      var attempt = 0
      while (true) {
        try {
          upload(t, f, src, onChange)
          return
        } catch (e: IOException) {
          t.checkStop()
          if (++attempt > 8) throw e
          t.status = "retrying"
          onChange()
          sleepOrStop(t, backoff(attempt))
          t.status = "active"
          onChange()
        }
      }
    }
  }

  private fun upload(t: Transfer, f: UploadFile, src: Source, onChange: () -> Unit) {
    t.checkStop()
    val meta = JSONObject().put("name", f.name).put("size", f.size).put("lastModified", f.lastModified)
    f.mime?.let { meta.put("mime", it) }
    f.relativePath?.let { meta.put("relativePath", it) }
    val init = pc().json("POST", "/api/uploads", meta)
    val id = init.getString("id")
    t.serverId = id
    if (init.optString("status") == "done" || init.optString("status") == "verifying") {
      t.done.set(f.size)
      waitVerified(t, id, onChange)
      return
    }
    val chunkSize = init.getLong("chunkSize")
    val count = init.getInt("chunkCount")
    val received = init.optJSONObject("received") ?: JSONObject()
    val digests = arrayOfNulls<ByteArray>(count)
    val todo = ArrayList<Int>()

    // Chunks the PC already has count only if they still match this file.
    t.done.set(0)
    for (i in 0 until count) {
      val have = received.optString(i.toString(), "")
      if (have.isEmpty()) {
        todo.add(i)
        continue
      }
      t.checkStop()
      val len = chunkLen(i, chunkSize, f.size)
      val buf = buffer(len)
      readFully(src, buf, len, i * chunkSize)
      val d = sha256(buf, len)
      if (hex(d) == have) {
        digests[i] = d
        t.done.addAndGet(len.toLong())
      } else {
        todo.add(i)
      }
    }
    onChange()

    sendAll(t, id, src, todo, chunkSize, f.size, digests)

    val root = MessageDigest.getInstance("SHA-256")
    for (d in digests) root.update(d!!)
    val rootHex = hex(root.digest())
    var tries = 0
    while (true) {
      t.checkStop()
      try {
        val r = pc().json("POST", "/api/uploads/$id/complete", JSONObject().put("root", rootHex))
        t.savedAs = r.optString("savedAs", "").ifEmpty { null }
        break
      } catch (e: ApiException) {
        val missing = e.body?.optJSONArray("missing")
        if (e.code == "chunks_missing" && missing != null && ++tries <= 3) {
          sendAll(t, id, src, (0 until missing.length()).map { missing.getInt(it) }, chunkSize, f.size, digests)
        } else if (e.code == "chunks_in_flight" && ++tries <= 20) {
          sleepOrStop(t, 300)
        } else {
          throw stopFor(e) ?: e
        }
      }
    }
    waitVerified(t, id, onChange)
  }

  /** Sends [indices] with up to chunkPool's size in flight; stops all of them on the first failure. */
  private fun sendAll(t: Transfer, id: String, src: Source, indices: List<Int>, chunkSize: Long, size: Long, digests: Array<ByteArray?>) {
    val futures = ArrayList<Future<*>>()
    try {
      for (i in indices) {
        futures.add(chunkPool.submit { digests[i] = sendChunk(t, id, src, i, chunkSize, size) })
      }
      for (f in futures) {
        try {
          f.get()
        } catch (e: ExecutionException) {
          throw e.cause ?: e
        }
      }
    } finally {
      futures.forEach { it.cancel(true) }
    }
  }

  private fun sendChunk(t: Transfer, id: String, src: Source, i: Int, chunkSize: Long, size: Long): ByteArray {
    val len = chunkLen(i, chunkSize, size)
    val buf = buffer(len)
    t.checkStop()
    readFully(src, buf, len, i * chunkSize)
    val digest = sha256(buf, len)
    val hexDigest = hex(digest)
    var attempt = 0
    while (true) {
      t.checkStop()
      // Another chunk of this batch failed and sendAll cancelled the rest.
      if (Thread.currentThread().isInterrupted) throw java.util.concurrent.CancellationException()
      var sent = 0L
      val c = pc().open(
        "PUT",
        "/api/uploads/$id/chunks/$i",
        mapOf("X-Chunk-Sha256" to hexDigest, "Content-Type" to "application/octet-stream"),
      )
      t.connections.add(c)
      try {
        c.doOutput = true
        c.setFixedLengthStreamingMode(len)
        c.outputStream.use { out ->
          var off = 0
          while (off < len) {
            val n = minOf(256 * 1024, len - off)
            out.write(buf, off, n)
            off += n
            sent += n
            t.done.addAndGet(n.toLong())
          }
        }
        val code = c.responseCode
        val body = (if (code >= 400) c.errorStream else c.inputStream)?.use { it.readBytes().decodeToString() } ?: ""
        if (code in 200..299) return digest
        t.done.addAndGet(-sent)
        sent = 0
        val err = try {
          JSONObject(body).optString("error", "")
        } catch (e: Exception) {
          ""
        }
        when {
          code == 422 || code == 409 -> sleepOrStop(t, 300) // damaged in transit / still being received: send again
          code == 410 -> throw Stopped(Stop.PC_CANCELLED)
          code == 401 -> throw Stopped(Stop.UNPAIRED)
          else -> throw ApiException(code, err.ifEmpty { "http_$code" }, "The PC refused part of the file ($code).", null)
        }
      } catch (e: IOException) {
        t.done.addAndGet(-sent)
        t.checkStop()
        if (++attempt > 8) throw e
        sleepOrStop(t, backoff(attempt))
      } finally {
        t.connections.remove(c)
      }
    }
  }

  /** The PC checks the whole file after the last chunk; wait for its SHA-256 receipt. */
  private fun waitVerified(t: Transfer, id: String, onChange: () -> Unit) {
    t.status = "verifying"
    onChange()
    while (true) {
      t.checkStop()
      val s = pc().json("GET", "/api/uploads/$id")
      when (s.optString("status")) {
        "done" -> {
          t.sha256 = s.optString("sha256", "").ifEmpty { null }
          t.savedAs = s.optString("savedAs", "").ifEmpty { t.savedAs }
          t.verified = t.sha256 != null
          return
        }
        "cancelled" -> throw Stopped(Stop.PC_CANCELLED)
        "error" -> throw ApiException(500, "verify_failed", s.optString("error", "").ifEmpty { "The PC couldn't save the file." }, s)
      }
      sleepOrStop(t, 250)
    }
  }

  private fun buffer(len: Int): ByteArray {
    val b = buffers.get()
    if (b != null && b.size >= len) return b
    return ByteArray(len).also { buffers.set(it) }
  }

  private fun chunkLen(i: Int, chunkSize: Long, size: Long): Int = minOf(chunkSize, size - i * chunkSize).toInt()

  private fun sha256(buf: ByteArray, len: Int): ByteArray =
    MessageDigest.getInstance("SHA-256").apply { update(buf, 0, len) }.digest()

  companion object {
    /** One chunk buffer per thread, reused across chunks and files. */
    private val buffers = ThreadLocal<ByteArray>()

    fun stopFor(e: ApiException): Stopped? = when {
      e.status == 401 -> Stopped(Stop.UNPAIRED)
      e.status == 410 || e.code == "upload_cancelled" -> Stopped(Stop.PC_CANCELLED)
      else -> null
    }
  }
}
