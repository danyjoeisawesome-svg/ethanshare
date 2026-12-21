package app.ethanshare.engine

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager

/** What the PC's QR code says: `https://<ip>:<port>/#t=<token>&fp=<sha256 of its certificate>`. */
data class QrCode(val baseUrl: String, val token: String, val fingerprint: String) {
  companion object {
    /** Parses a scanned or pasted QR link. Throws [IllegalArgumentException] if it isn't an EthanShare code. */
    fun parse(text: String): QrCode {
      val uri = try {
        URI(text.trim())
      } catch (e: Exception) {
        throw IllegalArgumentException("That isn't an EthanShare QR code.")
      }
      require(uri.scheme.equals("https", ignoreCase = true) && uri.host != null && uri.port > 0) {
        "That isn't an EthanShare QR code."
      }
      val params = (uri.rawFragment ?: "").split('&').mapNotNull {
        val i = it.indexOf('=')
        if (i <= 0) null else it.substring(0, i) to it.substring(i + 1)
      }.toMap()
      val token = params["t"]
      val fp = params["fp"]
      require(!token.isNullOrEmpty()) { "That isn't an EthanShare QR code." }
      require(!fp.isNullOrEmpty() && decodeFingerprint(fp).size == 32) {
        "This QR code has no certificate fingerprint. Update EthanShare on the PC."
      }
      val host = if (uri.host.contains(':') && !uri.host.startsWith("[")) "[${uri.host}]" else uri.host
      return QrCode("https://$host:${uri.port}", token, fp)
    }

    fun decodeFingerprint(fp: String): ByteArray = try {
      Base64.getUrlDecoder().decode(fp)
    } catch (e: IllegalArgumentException) {
      ByteArray(0)
    }
  }
}

/** An error answer from the PC: `{ error: <code>, message, ...extra }`. */
class ApiException(val status: Int, val code: String, message: String, val body: JSONObject?) : Exception(message)

/** Cookies the PC set (session + device id). Kept by name; the PC is the only host we talk to. */
class CookieJar(initial: Map<String, String> = emptyMap()) {
  private val map = LinkedHashMap(initial)

  @Synchronized fun header(): String? = if (map.isEmpty()) null else map.entries.joinToString("; ") { "${it.key}=${it.value}" }

  @Synchronized fun snapshot(): Map<String, String> = LinkedHashMap(map)

  @Synchronized fun clear() = map.clear()

  /** Applies Set-Cookie lines. Returns true if anything changed. */
  @Synchronized fun store(lines: List<String>): Boolean {
    var changed = false
    for (line in lines) {
      val parts = line.split(';')
      val eq = parts[0].indexOf('=')
      if (eq <= 0) continue
      val name = parts[0].substring(0, eq).trim()
      val value = parts[0].substring(eq + 1).trim()
      val expired = parts.drop(1).any { it.trim().equals("max-age=0", ignoreCase = true) }
      if (expired || value.isEmpty()) {
        if (map.remove(name) != null) changed = true
      } else if (map[name] != value) {
        map[name] = value
        changed = true
      }
    }
    return changed
  }
}

/**
 * HTTPS to one PC, trusting exactly the certificate whose SHA-256 is in its QR code (certificate
 * pinning): no browser warning to click through, and an attacker on the Wi-Fi can't stand in for
 * the PC. Uses the platform's HttpsURLConnection, so the same code runs on Android and in JVM tests.
 */
class PcConnection(val baseUrl: String, fingerprint: String, val cookies: CookieJar, private val onCookies: () -> Unit = {}) {
  private val pin = QrCode.decodeFingerprint(fingerprint).also { require(it.size == 32) { "Bad certificate fingerprint." } }

  private fun matches(cert: java.security.cert.Certificate): Boolean =
    MessageDigest.isEqual(MessageDigest.getInstance("SHA-256").digest(cert.encoded), pin)

  private val trustManager = object : X509TrustManager {
    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) =
      throw CertificateException("Client certificates are not used.")

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
      if (chain.isNullOrEmpty() || !matches(chain[0])) {
        throw CertificateException("The PC's certificate doesn't match its QR code.")
      }
    }

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
  }

  private val socketFactory: SSLSocketFactory =
    SSLContext.getInstance("TLS").apply { init(null, arrayOf(trustManager), SecureRandom()) }.socketFactory

  // The PC is addressed by IP and its certificate is self-signed, so the usual name check can't
  // apply; instead the connection is accepted only if it presents the pinned certificate.
  private val hostnameVerifier = HostnameVerifier { _, session ->
    try {
      matches(session.peerCertificates[0])
    } catch (e: Exception) {
      false
    }
  }

  fun open(method: String, path: String, headers: Map<String, String> = emptyMap()): HttpsURLConnection {
    val c = URL(baseUrl + path).openConnection() as HttpsURLConnection
    c.sslSocketFactory = socketFactory
    c.hostnameVerifier = hostnameVerifier
    c.requestMethod = method
    c.instanceFollowRedirects = false
    c.useCaches = false
    c.connectTimeout = 8_000
    c.readTimeout = 30_000
    c.setRequestProperty("User-Agent", "EthanShare-Android")
    c.setRequestProperty("Accept-Encoding", "identity")
    cookies.header()?.let { c.setRequestProperty("Cookie", it) }
    if (method != "GET" && method != "HEAD") c.setRequestProperty("X-EthanShare", "1")
    for ((k, v) in headers) c.setRequestProperty(k, v)
    return c
  }

  /** Records cookies from a response. Call once the response code has been read. */
  fun keepCookies(c: HttpURLConnection) {
    val lines = c.headerFields.entries.filter { it.key.equals("Set-Cookie", ignoreCase = true) }.flatMap { it.value }
    if (lines.isNotEmpty() && cookies.store(lines)) onCookies()
  }

  /** A JSON request. Throws [ApiException] for an error answer and [IOException] if the network failed. */
  fun json(method: String, path: String, body: JSONObject? = null): JSONObject {
    val c = open(method, path, if (body != null) mapOf("Content-Type" to "application/json") else emptyMap())
    if (body != null) {
      // Small bodies are sent buffered, not in streaming mode: in streaming mode the platform
      // client throws away a 401 answer's body, and the PIN screen needs it (attemptsLeft).
      c.doOutput = true
      c.outputStream.use { it.write(body.toString().toByteArray()) }
    }
    val code = c.responseCode
    keepCookies(c)
    val text = (if (code >= 400) c.errorStream else c.inputStream)?.use { it.readBytes().decodeToString() } ?: ""
    val obj = if (text.isBlank()) null else try {
      JSONObject(text)
    } catch (e: Exception) {
      null
    }
    if (code !in 200..299) {
      val err = obj?.optString("error", "")?.ifBlank { null } ?: "http_$code"
      val message = obj?.optString("message", "")?.ifBlank { null } ?: "The PC answered $code."
      throw ApiException(code, err, message, obj)
    }
    return obj ?: JSONObject()
  }
}

internal fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }
