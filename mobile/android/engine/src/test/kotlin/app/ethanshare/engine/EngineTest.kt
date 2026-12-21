package app.ethanshare.engine

import org.json.JSONArray
import org.json.JSONObject
import org.junit.AfterClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.BeforeClass
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Random
import java.util.concurrent.ConcurrentLinkedQueue

/** The engine against EthanShare's real PC server (started by src/test/server/harness.mjs). */
class EngineTest {
  companion object {
    private const val SHARED_MIB = 256
    private lateinit var proc: Process
    private var control = 0
    private val work: File = Files.createTempDirectory("es-engine-test").toFile()

    @BeforeClass @JvmStatic fun startPc() {
      val harnessWork = File(work, "pc")
      proc = ProcessBuilder("node", System.getProperty("ethanshare.harness"), System.getProperty("ethanshare.repo"), harnessWork.path, "$SHARED_MIB")
        .redirectError(ProcessBuilder.Redirect.INHERIT)
        .start()
      val line = BufferedReader(InputStreamReader(proc.inputStream)).readLine() ?: error("harness didn't start")
      control = JSONObject(line).getInt("control")
    }

    @AfterClass @JvmStatic fun stopPc() {
      proc.outputStream.close()
      proc.waitFor()
      work.deleteRecursively()
    }

    private fun ctl(path: String): String {
      val c = URL("http://127.0.0.1:$control$path").openConnection(java.net.Proxy.NO_PROXY) as HttpURLConnection
      return c.inputStream.use { it.readBytes().decodeToString() }
    }
  }

  private class MemStore : Store {
    val map = HashMap<String, String>()
    override fun get(key: String) = map[key]
    override fun put(key: String, value: String?) {
      if (value == null) map.remove(key) else map[key] = value
    }
  }

  private class FileSource(file: File) : Source {
    private val ch: FileChannel = RandomAccessFile(file, "r").channel
    override fun read(dst: ByteBuffer, position: Long) = ch.read(dst, position)
    override fun close() = ch.close()
  }

  private class FileSink(val file: File) : Sink {
    private val raf = RandomAccessFile(file, "rw")
    @Volatile var result: Boolean? = null
    override fun write(src: ByteBuffer, position: Long) {
      var pos = position
      while (src.hasRemaining()) pos += raf.channel.write(src, pos)
    }
    override fun truncate() = raf.setLength(0)
    override fun finish(ok: Boolean) {
      raf.close()
      result = ok
      if (!ok) file.delete()
    }
  }

  private val statuses = ConcurrentLinkedQueue<String>()

  private fun engine(): Pair<Engine, MemStore> {
    val store = MemStore()
    lateinit var e: Engine
    e = Engine(store) {
      val ts = e.snapshot().getJSONArray("transfers")
      for (i in 0 until ts.length()) statuses.add(ts.getJSONObject(i).getString("status"))
    }
    return e to store
  }

  private fun paired(): Engine {
    val (e, _) = engine()
    val qr = JSONObject(ctl("/qr")).getString("url")
    e.startPairing(qr, "JVM test")
    e.verifyPin(JSONObject(ctl("/pin")).getString("pin"))
    assertTrue(e.paired)
    return e
  }

  private fun randomFile(mib: Int): File {
    val f = File(work, "phone-${System.nanoTime()}.bin")
    val rnd = Random()
    val buf = ByteArray(1 shl 20)
    f.outputStream().use { out -> repeat(mib) { rnd.nextBytes(buf); out.write(buf) } }
    return f
  }

  private fun sha(f: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    f.inputStream().use { input ->
      val buf = ByteArray(1 shl 20)
      while (true) {
        val n = input.read(buf)
        if (n < 0) break
        md.update(buf, 0, n)
      }
    }
    return hex(md.digest())
  }

  private fun transfer(e: Engine, id: String): JSONObject {
    val ts = e.snapshot().getJSONArray("transfers")
    for (i in 0 until ts.length()) if (ts.getJSONObject(i).getString("id") == id) return ts.getJSONObject(i)
    error("no transfer $id")
  }

  private fun waitFor(e: Engine, id: String, timeoutMs: Long = 120_000, until: (JSONObject) -> Boolean): JSONObject {
    val end = System.currentTimeMillis() + timeoutMs
    while (System.currentTimeMillis() < end) {
      val t = transfer(e, id)
      if (until(t)) return t
      if (t.getString("status") == "error") fail("transfer failed: ${t.opt("error")}")
      Thread.sleep(5)
    }
    fail("timed out; last state ${transfer(e, id)}")
    error("unreachable")
  }

  private fun upload(f: File): UploadFile = UploadFile(f.name, f.length(), f.lastModified(), "application/octet-stream") { FileSource(f) }

  private fun receivedSha(name: String): String? {
    val list = JSONArray(ctl("/received"))
    for (i in 0 until list.length()) if (list.getJSONObject(i).getString("name") == name) return list.getJSONObject(i).getString("sha256")
    return null
  }

  private fun sharedItemId(e: Engine): String {
    val end = System.currentTimeMillis() + 10_000
    while (System.currentTimeMillis() < end) {
      val items = e.snapshot().getJSONArray("shared")
      if (items.length() > 0) return items.getJSONObject(0).getString("id")
      Thread.sleep(20)
    }
    error("the PC's share list never arrived over its event stream")
  }

  @Test fun qrCodesAreParsedAndCheckedForAFingerprint() {
    val q = QrCode.parse("https://192.168.1.5:47474/#t=abc&fp=" + "A".repeat(43))
    assertEquals("https://192.168.1.5:47474", q.baseUrl)
    assertEquals("abc", q.token)
    try {
      QrCode.parse("https://192.168.1.5:47474/#t=abc")
      fail("a QR code without a fingerprint must be refused")
    } catch (e: IllegalArgumentException) {
      // expected
    }
  }

  @Test fun aPcWithADifferentCertificateIsRefused() {
    val (e, _) = engine()
    val qr = JSONObject(ctl("/qr")).getString("url")
    val wrong = qr.replace(Regex("fp=[^&]+"), "fp=" + "A".repeat(43))
    try {
      e.startPairing(wrong, "JVM test")
      fail("must not talk to a PC whose certificate doesn't match the QR code")
    } catch (ex: IOException) {
      println("refused as expected: ${ex.javaClass.simpleName}: ${ex.message}")
    }
    e.shutdown()
  }

  @Test fun aWrongPinIsRejected() {
    val (e, _) = engine()
    e.startPairing(JSONObject(ctl("/qr")).getString("url"), "JVM test")
    val pin = JSONObject(ctl("/pin")).getString("pin")
    val wrong = ((pin.toInt() + 1) % 1_000_000).toString().padStart(6, '0')
    try {
      e.verifyPin(wrong)
      fail("a wrong PIN must be rejected")
    } catch (ex: ApiException) {
      assertEquals("wrong_pin", ex.code)
    }
    assertTrue(!e.paired)
    e.shutdown()
  }

  @Test fun aSessionIsRestoredAfterTheAppRestarts() {
    val (e, store) = engine()
    e.startPairing(JSONObject(ctl("/qr")).getString("url"), "JVM test")
    e.verifyPin(JSONObject(ctl("/pin")).getString("pin"))
    e.shutdown()
    val again = Engine(store) {}
    assertTrue("the saved session should still be valid", again.restore())
    again.shutdown()
  }

  @Test fun uploadsArriveVerified() {
    val e = paired()
    val f = randomFile(256)
    val t0 = System.nanoTime()
    val id = e.send(listOf(upload(f))).single()
    val t = waitFor(e, id) { it.getString("status") == "done" }
    val secs = (System.nanoTime() - t0) / 1e9
    println("UPLOAD 256 MiB phone -> PC: %.2f s = %.0f MiB/s (incl. the PC's whole-file check)".format(secs, 256 / secs))
    assertTrue(t.getBoolean("verified"))
    assertEquals(sha(f), t.getString("sha256"))
    assertEquals(sha(f), receivedSha(f.name))
    e.shutdown()
  }

  @Test fun aPausedUploadResumesWithoutResendingWhatThePcHas() {
    val e = paired()
    val f = randomFile(96)
    val id = e.send(listOf(upload(f))).single()
    waitFor(e, id) { it.getLong("done") > f.length() / 2 }
    e.pause(id)
    waitFor(e, id) { it.getString("status") == "paused" }
    e.resume(id)
    // On resume the engine asks the PC what it already has: progress restarts well above zero.
    val resumedAt = waitFor(e, id) { it.getString("status") == "active" && it.getLong("done") > 0 }.getLong("done")
    println("resumed at ${resumedAt * 100 / f.length()}% without resending it")
    assertTrue(resumedAt >= f.length() / 4)
    val t = waitFor(e, id) { it.getString("status") == "done" }
    assertEquals(sha(f), t.getString("sha256"))
    assertEquals(sha(f), receivedSha(f.name))
    e.shutdown()
  }

  @Test fun downloadsArriveVerified() {
    val e = paired()
    val itemId = sharedItemId(e)
    val dest = File(work, "dl-${System.nanoTime()}.bin")
    val sink = FileSink(dest)
    val t0 = System.nanoTime()
    val id = e.download(itemId) { sink }
    val t = waitFor(e, id) { it.getString("status") == "done" }
    val secs = (System.nanoTime() - t0) / 1e9
    println("DOWNLOAD $SHARED_MIB MiB PC -> phone: %.2f s = %.0f MiB/s (written to the final file, SHA-256 checked)".format(secs, SHARED_MIB / secs))
    val expected = JSONObject(ctl("/shared")).getString("sha256")
    assertTrue(t.getBoolean("verified"))
    assertEquals(true, sink.result)
    assertEquals(expected, sha(dest))
    e.shutdown()
  }

  @Test fun aDownloadSurvivesADroppedConnection() {
    val e = paired()
    val itemId = sharedItemId(e)
    val dest = File(work, "dl-${System.nanoTime()}.bin")
    val sink = FileSink(dest)
    statuses.clear()
    val id = e.download(itemId) { sink }
    waitFor(e, id) { it.getLong("done") > it.getLong("size") * 4 / 10 }
    val dropped = JSONObject(ctl("/drop")).getInt("dropped")
    assertEquals(1, dropped)
    val t = waitFor(e, id) { it.getString("status") == "done" }
    assertTrue("should have shown the retrying state", statuses.contains("retrying"))
    assertTrue(t.getBoolean("verified"))
    assertEquals(JSONObject(ctl("/shared")).getString("sha256"), sha(dest))
    e.shutdown()
  }

  @Test fun aPausedDownloadResumesInPlace() {
    val e = paired()
    val itemId = sharedItemId(e)
    val dest = File(work, "dl-${System.nanoTime()}.bin")
    val sink = FileSink(dest)
    val id = e.download(itemId) { sink }
    waitFor(e, id) { it.getLong("done") > it.getLong("size") / 3 }
    e.pause(id)
    val pausedAt = waitFor(e, id) { it.getString("status") == "paused" }.getLong("done")
    e.resume(id)
    val t = waitFor(e, id) { it.getString("status") == "done" }
    println("paused at ${pausedAt * 100 / t.getLong("size")}%, resumed in place")
    assertTrue(t.getBoolean("verified"))
    assertEquals(JSONObject(ctl("/shared")).getString("sha256"), sha(dest))
    e.shutdown()
  }
}
