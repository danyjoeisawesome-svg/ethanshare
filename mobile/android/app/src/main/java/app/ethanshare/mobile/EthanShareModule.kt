package app.ethanshare.mobile

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.ext.SdkExtensions
import android.provider.MediaStore
import android.provider.Settings
import app.ethanshare.engine.ApiException
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import java.io.IOException
import javax.net.ssl.SSLException

/**
 * The bridge between the React Native screens and the engine (spec: src/native/NativeEthanShare.ts).
 * State goes to JavaScript as one JSON snapshot, both on request and as "EthanShareState" events.
 */
class EthanShareModule(private val ctx: ReactApplicationContext) : NativeEthanShareSpec(ctx), ActivityEventListener {
  private var pickPromise: Promise? = null
  private var scanPromise: Promise? = null
  private val onChange: () -> Unit = {
    try {
      ctx.emitDeviceEvent(EVENT, Core.state().toString())
    } catch (e: Exception) {
      // JavaScript isn't ready yet
    }
  }

  override fun getName() = NAME

  override fun initialize() {
    super.initialize()
    ctx.addActivityEventListener(this)
    Core.addListener(onChange)
  }

  override fun invalidate() {
    Core.removeListener(onChange)
    ctx.removeActivityEventListener(this)
    super.invalidate()
  }

  override fun getState(promise: Promise) = promise.resolve(Core.state().toString())

  override fun getDeviceName(promise: Promise) {
    val name = try {
      Settings.Global.getString(ctx.contentResolver, Settings.Global.DEVICE_NAME)
    } catch (e: Exception) {
      null
    }
    promise.resolve(name?.takeIf { it.isNotBlank() } ?: Build.MODEL)
  }

  /** Opens the in-app camera scanner (QrScanActivity). The camera permission is asked for in JavaScript first. */
  override fun scanQr(promise: Promise) {
    val activity = ctx.currentActivity ?: return promise.reject("no_activity", "Open EthanShare first.")
    scanPromise?.reject("superseded", "Another scan was started.")
    scanPromise = promise
    try {
      activity.startActivityForResult(Intent(activity, QrScanActivity::class.java), SCAN_REQUEST)
    } catch (e: ActivityNotFoundException) {
      scanPromise = null
      promise.reject("scan_failed", "The scanner couldn't open. Paste the link instead.")
    }
  }

  private fun onScanResult(resultCode: Int, data: Intent?) {
    val promise = scanPromise ?: return
    scanPromise = null
    val value = data?.getStringExtra(QrScanActivity.EXTRA_VALUE)
    val error = data?.getStringExtra(QrScanActivity.EXTRA_ERROR)
    when {
      resultCode == Activity.RESULT_OK && value != null -> promise.resolve(value)
      data?.getBooleanExtra(QrScanActivity.EXTRA_PASTE, false) == true -> promise.reject("paste", "Paste the link instead.")
      error == QrScanActivity.ERROR_PERMISSION -> promise.reject("camera_permission", "EthanShare needs the camera to scan the QR code.")
      error != null -> promise.reject("scan_failed", "$error Paste the link instead.")
      else -> promise.reject("cancelled", "Scanning was cancelled.")
    }
  }

  override fun startPairing(qr: String, deviceName: String, promise: Promise) = background(promise) {
    Core.engine.startPairing(qr, deviceName).toString()
  }

  override fun verifyPin(pin: String, promise: Promise) = background(promise) {
    Core.engine.verifyPin(pin)
    Core.sendPending()
    null
  }

  override fun disconnect() {
    Core.io.execute { Core.engine.disconnect() }
  }

  override fun pickFiles(media: Boolean, promise: Promise) {
    val activity = ctx.currentActivity ?: return promise.reject("no_activity", "Open EthanShare first.")
    pickPromise?.reject("superseded", "Another picker was opened.")
    pickPromise = promise
    val intent = if (media && photoPickerAvailable()) {
      Intent(MediaStore.ACTION_PICK_IMAGES).putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit())
    } else {
      Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
        if (media) putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "video/*"))
        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
      }
    }
    try {
      activity.startActivityForResult(intent, PICK_REQUEST)
    } catch (e: ActivityNotFoundException) {
      pickPromise = null
      promise.reject("no_picker", "This phone has no file picker.")
    }
  }

  override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
    if (requestCode == SCAN_REQUEST) return onScanResult(resultCode, data)
    if (requestCode != PICK_REQUEST) return
    val promise = pickPromise ?: return
    pickPromise = null
    if (resultCode != Activity.RESULT_OK || data == null) return promise.resolve(0)
    val uris = ArrayList<Uri>()
    data.clipData?.let { clip -> for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(uris::add) }
    if (uris.isEmpty()) data.data?.let(uris::add)
    background(promise) {
      val files = uris.mapNotNull { AndroidFiles.uploadFile(ctx, it) }
      if (files.isNotEmpty()) Core.engine.send(files)
      files.size
    }
  }

  override fun onNewIntent(intent: Intent) = Unit // Share-menu intents are handled by MainActivity

  override fun download(itemId: String, promise: Promise) = background(promise) {
    Core.engine.download(itemId) { item ->
      val kind = item.optString("kind")
      DownloadsSink(
        ctx,
        AndroidFiles.downloadName(item.getString("name"), kind),
        if (kind == "folder") "application/zip" else item.optString("mime", "application/octet-stream"),
      )
    }
  }

  override fun pause(id: String) = Core.engine.pause(id)

  override fun resume(id: String) = Core.engine.resume(id)

  override fun cancel(id: String) = Core.engine.cancel(id)

  override fun clearFinished() = Core.engine.clearFinished()

  override fun openFile(uri: String) {
    val u = Uri.parse(uri)
    val view = Intent(Intent.ACTION_VIEW)
      .setDataAndType(u, ctx.contentResolver.getType(u) ?: "*/*")
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
      ctx.startActivity(Intent.createChooser(view, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } catch (e: ActivityNotFoundException) {
      // nothing on the phone opens this type
    }
  }

  /** Runs [work] off the UI thread and turns its result or error into the promise. */
  private fun background(promise: Promise, work: () -> Any?) {
    Core.io.execute {
      try {
        promise.resolve(work())
      } catch (e: ApiException) {
        promise.reject(e.code, e.message)
      } catch (e: IllegalArgumentException) {
        promise.reject("bad_input", e.message)
      } catch (e: IllegalStateException) {
        promise.reject("bad_state", e.message)
      } catch (e: SSLException) {
        promise.reject(
          "certificate",
          "This PC's certificate doesn't match the QR code. Scan the code on the PC's screen again.",
        )
      } catch (e: IOException) {
        promise.reject(
          "network",
          "Can't reach the PC. Check that the phone is on the same Wi-Fi and that EthanShare is sharing.",
        )
      } catch (e: Exception) {
        promise.reject("error", e.message ?: e.toString())
      }
    }
  }

  private fun photoPickerAvailable() =
    Build.VERSION.SDK_INT >= 33 || (Build.VERSION.SDK_INT >= 30 && SdkExtensions.getExtensionVersion(Build.VERSION_CODES.R) >= 2)

  companion object {
    const val NAME = "EthanShare"
    const val EVENT = "EthanShareState"
    private const val PICK_REQUEST = 4747
    private const val SCAN_REQUEST = 4748
  }
}
