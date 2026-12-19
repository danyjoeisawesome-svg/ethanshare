package app.ethanshare.engine

import java.io.IOException
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.util.Base64

/**
 * PC -> phone (docs/PROTOCOL.md section 4). One connection straight into the destination file:
 * no second copy. A dropped connection or a pause resumes with a Range request guarded by
 * If-Range, so a file that changed on the PC starts over instead of being spliced. The SHA-256 is
 * computed while writing (the bytes arrive in order, even across resumes) and compared with the
 * PC's digest when it has one.
 */
internal class Downloader(private val pc: () -> PcConnection) {
  fun run(t: Transfer, onChange: () -> Unit) {
    val item = t.item!!
    val st = t.download!!
    if (st.expected == null) st.expected = item.optString("sha256", "").ifEmpty { null }
    t.status = "active"
    t.error = null
    onChange()
    var attempt = 0
    while (true) {
      try {
        fetchRest(t, st, item.getString("id"))
        break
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
    val sha = hex(st.digest.digest())
    t.sha256 = sha
    val expected = st.expected
    if (expected != null && !expected.equals(sha, ignoreCase = true)) {
      st.sink.finish(false)
      throw ApiException(0, "checksum_mismatch", "The file arrived damaged (SHA-256 mismatch). Try again.", null)
    }
    t.verified = expected != null
    st.sink.finish(true)
    t.savedAs = st.sink.location
  }

  private fun fetchRest(t: Transfer, st: DownloadState, id: String) {
    t.checkStop()
    val headers = HashMap<String, String>()
    if (st.received > 0) {
      headers["Range"] = "bytes=${st.received}-"
      st.etag?.let { headers["If-Range"] = it }
    }
    val c = pc().open("GET", "/api/shared/${URLEncoder.encode(id, "UTF-8")}/download", headers)
    c.readTimeout = 30_000
    t.connections.add(c)
    try {
      val code = c.responseCode
      when {
        code == 401 -> throw Stopped(Stop.UNPAIRED)
        code == 404 || code == 410 -> throw ApiException(code, "file_missing", "This file is no longer shared by the PC.", null)
        code == 416 -> {
          restart(t, st)
          throw IOException("The file changed on the PC; starting over.")
        }
        code != 200 && code != 206 -> throw IOException("The PC answered $code.")
      }
      if (code == 200 && st.received > 0) restart(t, st) // the PC sent the whole file again
      if (code == 200) parseDigest(c.getHeaderField("Repr-Digest"))?.let { st.expected = it }
      st.etag = c.getHeaderField("ETag") ?: st.etag
      val total = Regex("/(\\d+)$").find(c.getHeaderField("Content-Range") ?: "")?.groupValues?.get(1)?.toLong()
        ?: if (code == 200) c.getHeaderField("Content-Length")?.toLongOrNull() else null
      if (total != null) t.size = total

      val buf = ByteArray(256 * 1024)
      c.inputStream.use { input ->
        while (true) {
          val n = input.read(buf)
          if (n < 0) break
          st.sink.write(ByteBuffer.wrap(buf, 0, n), st.received)
          st.digest.update(buf, 0, n)
          st.received += n
          t.done.set(st.received)
        }
      }
      if (total != null && st.received < total) throw IOException("Connection lost")
    } finally {
      t.connections.remove(c)
    }
  }

  private fun restart(t: Transfer, st: DownloadState) {
    st.sink.truncate()
    st.received = 0
    st.etag = null
    st.digest.reset()
    t.done.set(0)
  }

  /** `sha-256=:<base64>:` -> hex, or null. */
  private fun parseDigest(header: String?): String? {
    val m = Regex("sha-256=:([A-Za-z0-9+/=]+):", RegexOption.IGNORE_CASE).find(header ?: return null) ?: return null
    return try {
      hex(Base64.getDecoder().decode(m.groupValues[1]))
    } catch (e: IllegalArgumentException) {
      null
    }
  }
}
