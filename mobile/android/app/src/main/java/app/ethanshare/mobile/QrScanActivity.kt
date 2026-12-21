package app.ethanshare.mobile

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.os.Build
import android.os.Bundle
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.ethanshare.engine.QrCode
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Scans the PC's QR code with the camera, entirely inside the app: CameraX for the preview and
 * frames, and ML Kit's *bundled* barcode model (com.google.mlkit:barcode-scanning), which ships in
 * the APK. Nothing is downloaded from Google Play services, so it also works on phones where that
 * download is stuck or unavailable.
 *
 * Result: RESULT_OK with [EXTRA_VALUE] (an EthanShare pairing link), or RESULT_CANCELED with
 * [EXTRA_PASTE] (the person chose to paste the link) or [EXTRA_ERROR].
 */
class QrScanActivity : ComponentActivity() {
  private lateinit var preview: PreviewView
  private lateinit var hint: TextView
  private val analysisThread: ExecutorService = Executors.newSingleThreadExecutor()
  private val scanner: BarcodeScanner =
    BarcodeScanning.getClient(BarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build())
  @Volatile private var finished = false

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
      finishWith(Activity.RESULT_CANCELED) { putExtra(EXTRA_ERROR, ERROR_PERMISSION) }
      return
    }
    setContentView(layout())
    startCamera()
  }

  override fun onDestroy() {
    super.onDestroy()
    scanner.close()
    analysisThread.shutdown()
  }

  private fun startCamera() {
    val future = ProcessCameraProvider.getInstance(this)
    future.addListener({
      try {
        val provider = future.get()
        val previewUseCase = Preview.Builder().build().also { it.setSurfaceProvider(preview.surfaceProvider) }
        // 720p is plenty for a QR code on a monitor, and keeps every frame fast to decode.
        val resolution = ResolutionSelector.Builder()
          .setResolutionStrategy(ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER))
          .build()
        val analysis = ImageAnalysis.Builder()
          .setResolutionSelector(resolution)
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
        analysis.setAnalyzer(analysisThread, ::analyze)
        provider.unbindAll()
        provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, previewUseCase, analysis)
      } catch (e: Exception) {
        finishWith(Activity.RESULT_CANCELED) { putExtra(EXTRA_ERROR, "The camera couldn't start (${e.message}).") }
      }
    }, ContextCompat.getMainExecutor(this))
  }

  /** One frame at a time: the next frame is analysed only after this one is closed. */
  @androidx.annotation.OptIn(ExperimentalGetImage::class)
  private fun analyze(frame: ImageProxy) {
    val media = frame.image
    if (media == null || finished) {
      frame.close()
      return
    }
    scanner.process(InputImage.fromMediaImage(media, frame.imageInfo.rotationDegrees))
      .addOnSuccessListener { codes -> onCodes(codes.mapNotNull { it.rawValue?.trim() }.filter { it.isNotEmpty() }) }
      .addOnCompleteListener { frame.close() }
  }

  private fun onCodes(values: List<String>) {
    if (finished || values.isEmpty()) return
    val link = values.firstOrNull { isPairingLink(it) }
    if (link == null) {
      hint.text = "That's a different QR code. Scan the one in EthanShare on your PC."
      return
    }
    finished = true
    preview.performHapticFeedback(
      if (Build.VERSION.SDK_INT >= 30) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.KEYBOARD_TAP,
    )
    finishWith(Activity.RESULT_OK) { putExtra(EXTRA_VALUE, link) }
  }

  private fun finishWith(result: Int, extras: Intent.() -> Unit) {
    finished = true
    setResult(result, Intent().apply(extras))
    finish()
  }

  // ------------------------------------------------------------------ layout (no XML needed)

  private fun layout(): View {
    val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
    preview = PreviewView(this).apply { scaleType = PreviewView.ScaleType.FILL_CENTER }
    root.addView(preview, FrameLayout.LayoutParams(MATCH, MATCH))
    root.addView(Viewfinder(this), FrameLayout.LayoutParams(MATCH, MATCH))

    hint = TextView(this).apply {
      text = "Point the camera at the QR code in EthanShare on your PC."
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
      gravity = Gravity.CENTER
      setShadowLayer(dp(4).toFloat(), 0f, 0f, Color.BLACK)
      setPadding(dp(24), 0, dp(24), 0)
    }
    root.addView(hint, FrameLayout.LayoutParams(MATCH, WRAP, Gravity.TOP))

    val buttons = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      addView(button("Paste the link instead") { finishWith(Activity.RESULT_CANCELED) { putExtra(EXTRA_PASTE, true) } })
      addView(button("Cancel") { finishWith(Activity.RESULT_CANCELED) {} })
    }
    root.addView(buttons, FrameLayout.LayoutParams(MATCH, WRAP, Gravity.BOTTOM))

    // Keep the text and buttons clear of the status and navigation bars (edge-to-edge).
    ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
      (hint.layoutParams as FrameLayout.LayoutParams).topMargin = bars.top + dp(32)
      (buttons.layoutParams as FrameLayout.LayoutParams).bottomMargin = bars.bottom + dp(24)
      hint.requestLayout()
      buttons.requestLayout()
      insets
    }
    return root
  }

  private fun button(label: String, onClick: () -> Unit) = Button(this).apply {
    text = label
    isAllCaps = false
    setTextColor(Color.WHITE)
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
    background = null
    minHeight = dp(48)
    setOnClickListener { onClick() }
  }

  private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

  /** Dims everything except a rounded square in the middle, where the code should go. */
  private class Viewfinder(context: Context) : View(context) {
    private val dim = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(140, 0, 0, 0) }
    private val frame = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      style = Paint.Style.STROKE
      strokeWidth = 3 * context.resources.displayMetrics.density
    }
    private val path = Path()
    private val box = RectF()

    override fun onDraw(canvas: Canvas) {
      val side = minOf(width, height) * 0.7f
      val radius = 24 * resources.displayMetrics.density
      box.set((width - side) / 2, (height - side) / 2, (width + side) / 2, (height + side) / 2)
      path.reset()
      path.fillType = Path.FillType.EVEN_ODD
      path.addRect(0f, 0f, width.toFloat(), height.toFloat(), Path.Direction.CW)
      path.addRoundRect(box, radius, radius, Path.Direction.CW)
      canvas.drawPath(path, dim)
      canvas.drawRoundRect(box, radius, radius, frame)
    }
  }

  companion object {
    const val EXTRA_VALUE = "value"
    const val EXTRA_PASTE = "paste"
    const val EXTRA_ERROR = "error"
    const val ERROR_PERMISSION = "camera_permission"
    private const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
    private const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT

    /** Only EthanShare's pairing link counts (same check the engine applies when pairing). */
    fun isPairingLink(text: String): Boolean = try {
      QrCode.parse(text)
      true
    } catch (e: IllegalArgumentException) {
      false
    }
  }
}
