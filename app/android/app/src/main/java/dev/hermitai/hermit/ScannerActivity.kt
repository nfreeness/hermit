package dev.hermitai.hermit

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Matrix
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors

/** Full-screen QR scanner for the existing `${origin}/pair?code=` QR code. */
class ScannerActivity : ComponentActivity() {
    private lateinit var previewView: PreviewView
    private lateinit var hint: TextView
    private val cameraExecutor = Executors.newSingleThreadExecutor()
    private val galleryExecutor = Executors.newSingleThreadExecutor()
    private var handled = false
    private var cameraProvider: ProcessCameraProvider? = null

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startCamera() else showPermissionDenied()
    }

    /** Album fallback: decode a QR from a screenshot or photo of the code. */
    private val gallery = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null || handled) return@registerForActivityResult
        hint.text = getString(R.string.scanner_decoding)
        galleryExecutor.execute {
            val text = decodeQrFromUri(uri)
            runOnUiThread {
                if (handled) return@runOnUiThread
                if (text != null) {
                    finishWith(text)
                } else {
                    hint.text = getString(R.string.scanner_no_qr_in_image)
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(buildContent())
    }

    override fun onResume() {
        super.onResume()
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        ) {
            startCamera()
        } else {
            permission.launch(Manifest.permission.CAMERA)
        }
    }

    override fun onDestroy() {
        cameraProvider?.unbindAll()
        cameraExecutor.shutdownNow()
        galleryExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun buildContent(): View {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        previewView = PreviewView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            scaleType = PreviewView.ScaleType.FILL_CENTER
        }
        root.addView(previewView)

        val top = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(Ui.dp(this@ScannerActivity, 20), Ui.dp(this@ScannerActivity, 24), Ui.dp(this@ScannerActivity, 20), 0)
        }
        Ui.padForSystemBars(top)
        top.addView(TextView(this).apply {
            text = getString(R.string.scanner_title)
            textSize = 18f
            setTextColor(Color.WHITE)
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        })
        hint = TextView(this).apply {
            text = getString(R.string.scanner_hint)
            textSize = 13f
            setTextColor(Color.parseColor("#c6c9ce"))
            setPadding(0, Ui.dp(this@ScannerActivity, 6), 0, 0)
        }
        top.addView(hint)
        root.addView(top, FrameLayout.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)

        val actions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }
        val library = Button(this).apply {
            text = getString(R.string.scanner_library)
            isAllCaps = false
            setTextColor(Color.WHITE)
            background = Ui.rounded(Color.parseColor("#66000000"), 12, this@ScannerActivity)
            stateListAnimator = null
            setPadding(
                Ui.dp(this@ScannerActivity, 20),
                0,
                Ui.dp(this@ScannerActivity, 20),
                0,
            )
            setOnClickListener { gallery.launch("image/*") }
        }
        actions.addView(
            library,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Ui.dp(this@ScannerActivity, 48),
            ).apply { rightMargin = Ui.dp(this@ScannerActivity, 12) },
        )
        val cancel = Button(this).apply {
            text = getString(R.string.scanner_cancel)
            isAllCaps = false
            setTextColor(Color.WHITE)
            background = Ui.rounded(Color.parseColor("#66000000"), 12, this@ScannerActivity)
            stateListAnimator = null
            setOnClickListener { finish() }
        }
        actions.addView(
            cancel,
            LinearLayout.LayoutParams(
                Ui.dp(this@ScannerActivity, 104),
                Ui.dp(this@ScannerActivity, 48),
            ),
        )
        root.addView(
            actions,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
            ).apply { bottomMargin = Ui.dp(this@ScannerActivity, 40) },
        )
        return root
    }

    private fun startCamera() {
        if (handled) return
        hint.text = getString(R.string.scanner_hint)
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            val provider = future.get()
            cameraProvider = provider
            val preview = Preview.Builder().build().also {
                it.setSurfaceProvider(previewView.surfaceProvider)
            }
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
            analysis.setAnalyzer(cameraExecutor, QrAnalyzer { text ->
                runOnUiThread { finishWith(text) }
            })
            try {
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
            } catch (error: Exception) {
                hint.text = getString(
                    R.string.scanner_camera_failed,
                    error.message ?: getString(R.string.scanner_camera_unknown),
                )
            }
        }, ContextCompat.getMainExecutor(this))
    }

    /**
     * Decode a picked image the same way the camera frames are decoded. Photos
     * carry an EXIF orientation the bitmap may not reflect and can be rotated
     * in any direction, so the four right-angle turns are all tried.
     */
    private fun decodeQrFromUri(uri: Uri): String? {
        // Read the size first, then decode at a sample rate: a modern phone
        // camera photo is far larger than the decoder needs, and decoding it
        // whole is the difference between a slow scan and an OOM kill.
        val scaled = runCatching {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            contentResolver.openInputStream(uri)?.use {
                BitmapFactory.decodeStream(it, null, bounds)
            }
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null
            var sample = 1
            while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1600) sample *= 2
            val options = BitmapFactory.Options().apply { inSampleSize = sample }
            val bitmap = contentResolver.openInputStream(uri)?.use {
                BitmapFactory.decodeStream(it, null, options)
            } ?: return@runCatching null
            scaleDown(bitmap)
        }.getOrNull() ?: return null
        return try {
            for (rotation in intArrayOf(0, 90, 180, 270)) {
                val candidate = if (rotation == 0) {
                    scaled
                } else {
                    runCatching {
                        Bitmap.createBitmap(
                            scaled,
                            0,
                            0,
                            scaled.width,
                            scaled.height,
                            Matrix().apply { postRotate(rotation.toFloat()) },
                            true,
                        )
                    }.getOrNull() ?: continue
                }
                val text = decodeBitmap(candidate)
                if (candidate !== scaled) candidate.recycle()
                if (text != null) return text
            }
            null
        } finally {
            scaled.recycle()
        }
    }

    private fun scaleDown(bitmap: Bitmap): Bitmap {
        val max = 1600
        val longest = maxOf(bitmap.width, bitmap.height)
        if (longest <= max) return bitmap
        val ratio = max.toFloat() / longest
        val width = (bitmap.width * ratio).toInt().coerceAtLeast(1)
        val height = (bitmap.height * ratio).toInt().coerceAtLeast(1)
        return Bitmap.createScaledBitmap(bitmap, width, height, true)
    }

    private fun decodeBitmap(bitmap: Bitmap): String? {
        val pixels = IntArray(bitmap.width * bitmap.height)
        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        val source = RGBLuminanceSource(bitmap.width, bitmap.height, pixels)
        val reader = MultiFormatReader().apply {
            setHints(
                mapOf(
                    DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                    DecodeHintType.TRY_HARDER to true,
                ),
            )
        }
        return try {
            reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
        } catch (_: Exception) {
            null
        } finally {
            reader.reset()
        }
    }

    private fun finishWith(text: String) {
        if (handled) return
        handled = true
        setResult(RESULT_OK, Intent().putExtra(EXTRA_TEXT, text))
        finish()
    }

    private fun showPermissionDenied() {
        hint.text = getString(R.string.scanner_permission_required)
        hint.setOnClickListener {
            startActivity(
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")),
            )
        }
    }

    companion object {
        const val EXTRA_TEXT = "text"
    }
}
