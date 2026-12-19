package app.ethanshare.mobile

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import app.ethanshare.engine.Sink
import app.ethanshare.engine.Source
import app.ethanshare.engine.UploadFile
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel

/** Files picked or shared on the phone (content:// URIs), as the engine's sources. */
object AndroidFiles {
  /** Name, size and date of [uri], ready to send. Null if it can't be read. */
  fun uploadFile(ctx: Context, uri: Uri): UploadFile? {
    val cr = ctx.contentResolver
    var name: String? = null
    var size = -1L
    var modified = 0L
    try {
      cr.query(uri, null, null, null, null)?.use { c ->
        if (c.moveToFirst()) {
          fun col(n: String) = c.getColumnIndex(n).takeIf { it >= 0 && !c.isNull(it) }
          col(OpenableColumns.DISPLAY_NAME)?.let { name = c.getString(it) }
          col(OpenableColumns.SIZE)?.let { size = c.getLong(it) }
          col(DocumentsContract.Document.COLUMN_LAST_MODIFIED)?.let { modified = c.getLong(it) }
          if (modified <= 0) col(MediaStore.MediaColumns.DATE_MODIFIED)?.let { modified = c.getLong(it) * 1000 }
        }
      }
    } catch (e: Exception) {
      // some providers only answer openFileDescriptor
    }
    val fileName = name?.takeIf { it.isNotBlank() } ?: uri.lastPathSegment?.substringAfterLast('/') ?: "file"
    val mime = cr.getType(uri)
    val lastModified = if (modified > 0) modified else System.currentTimeMillis()

    // Most providers give a real file that can be read at any position (parallel chunks).
    // A few hand out a pipe: copy those to the app's cache first.
    val seekable = try {
      cr.openFileDescriptor(uri, "r")?.use { pfd -> if (size < 0) size = pfd.statSize; pfd.statSize >= 0 } ?: false
    } catch (e: Exception) {
      return null
    }
    if (seekable && size >= 0) {
      return UploadFile(fileName, size, lastModified, mime) { UriSource(ctx, uri) }
    }
    val copy = File.createTempFile("share-", ".tmp", ctx.cacheDir)
    try {
      cr.openInputStream(uri)?.use { input -> copy.outputStream().use { input.copyTo(it, 1 shl 20) } } ?: return null
    } catch (e: IOException) {
      copy.delete()
      return null
    }
    return UploadFile(fileName, copy.length(), lastModified, mime) { CacheSource(copy) }
  }

  /** The name a download is saved under: folders arrive as a ZIP. */
  fun downloadName(name: String, kind: String) = if (kind == "folder") "$name.zip" else name
}

/** Reads a content:// file by position, so several chunks can be read at once. */
class UriSource(ctx: Context, uri: Uri) : Source {
  private val pfd: ParcelFileDescriptor =
    ctx.contentResolver.openFileDescriptor(uri, "r") ?: throw IOException("The file can't be opened.")
  private val ch: FileChannel = FileInputStream(pfd.fileDescriptor).channel

  override fun read(dst: ByteBuffer, position: Long): Int = ch.read(dst, position)

  override fun close() {
    ch.close()
    pfd.close()
  }
}

/** A copy in the app's cache (for providers that only give a stream). Deleted when done. */
class CacheSource(private val file: File) : Source {
  private val ch: FileChannel = FileInputStream(file).channel

  override fun read(dst: ByteBuffer, position: Long): Int = ch.read(dst, position)

  override fun close() {
    ch.close()
    file.delete()
  }
}

/**
 * A download written straight into Download/EthanShare through MediaStore: hidden from other apps
 * (IS_PENDING) until it's complete and verified, deleted if it fails. No temporary copy.
 */
class DownloadsSink(ctx: Context, name: String, mime: String?) : Sink {
  private val cr = ctx.contentResolver
  private val uri: Uri
  private val pfd: ParcelFileDescriptor
  private val ch: FileChannel
  private var finished = false

  init {
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, name)
      put(MediaStore.MediaColumns.MIME_TYPE, mime?.takeIf { it.contains('/') } ?: "application/octet-stream")
      put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/EthanShare")
      put(MediaStore.MediaColumns.IS_PENDING, 1)
    }
    uri = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
      ?: throw IOException("Couldn't create the file in Downloads.")
    pfd = cr.openFileDescriptor(uri, "rw") ?: throw IOException("Couldn't open the file in Downloads.")
    ch = FileOutputStream(pfd.fileDescriptor).channel
  }

  override fun write(src: ByteBuffer, position: Long) {
    var pos = position
    while (src.hasRemaining()) pos += ch.write(src, pos)
  }

  override fun truncate() {
    ch.truncate(0)
  }

  @Synchronized override fun finish(ok: Boolean) {
    if (finished) return
    finished = true
    try {
      ch.close()
      pfd.close()
    } catch (e: IOException) {
      // closing a broken file
    }
    if (ok) {
      cr.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
    } else {
      try {
        cr.delete(uri, null, null)
      } catch (e: Exception) {
        // already gone
      }
    }
  }

  override val location: String get() = uri.toString()
}
