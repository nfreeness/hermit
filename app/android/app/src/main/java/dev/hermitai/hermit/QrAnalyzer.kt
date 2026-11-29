package dev.hermitai.hermit

import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.Arrays

/** CameraX analyzer that scans only QR codes, without Google Play services. */
class QrAnalyzer(private val onFound: (String) -> Unit) : ImageAnalysis.Analyzer {
    private val reader = MultiFormatReader().apply {
        setHints(
            mapOf(
                DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                DecodeHintType.TRY_HARDER to true,
            ),
        )
    }
    private var lastValue = ""
    private var lastAt = 0L

    override fun analyze(image: ImageProxy) {
        try {
            val text = decode(image) ?: return
            val now = System.currentTimeMillis()
            if (text == lastValue && now - lastAt < 1500) return
            lastValue = text
            lastAt = now
            onFound(text)
        } finally {
            reader.reset()
            image.close()
        }
    }

    private fun decode(image: ImageProxy): String? {
        val plane = image.planes[0]
        val width = image.width
        val height = image.height
        val rowStride = plane.rowStride
        val pixelStride = plane.pixelStride
        val buffer = plane.buffer
        buffer.rewind()

        val data = ByteArray(width * height)
        val row = ByteArray(rowStride)
        for (y in 0 until height) {
            val length = minOf(rowStride, buffer.remaining())
            if (length <= 0) break
            buffer.get(row, 0, length)
            if (length < rowStride) Arrays.fill(row, length, rowStride, 0)
            for (x in 0 until width) {
                data[y * width + x] = row[x * pixelStride]
            }
        }

        return try {
            val source = PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false)
            reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
        } catch (_: NotFoundException) {
            null
        } catch (_: Exception) {
            null
        }
    }
}
