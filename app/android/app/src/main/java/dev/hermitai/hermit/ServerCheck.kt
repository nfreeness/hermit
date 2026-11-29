package dev.hermitai.hermit

import android.content.Context
import android.net.Uri
import android.webkit.WebSettings
import org.json.JSONObject
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import javax.net.ssl.SSLException

data class ServerCheckResult(
    val ok: Boolean,
    val status: Int?,
    val message: String?,
)

/** The one-time pairing exchange; the token is this device's new key. */
data class PairResult(
    val ok: Boolean,
    val token: String? = null,
    val label: String? = null,
    val message: String? = null,
    val retryable: Boolean = false,
    val status: Int? = null,
)

data class PairTarget(
    val origin: String,
    val code: String,
    /** The public-entry secret from a scanned link; never typed by hand. */
    val secret: String? = null,
)

object ServerCheck {
    private const val TIMEOUT_MS = 3000
    private const val PAIR_TIMEOUT_MS = 10_000

    /**
     * `GET /api/local` is the only endpoint that answers before a device has a
     * token. A fresh MagicDNS name may fail its first request while the proxy
     * seeds its host allow-list, so a 403 is retried once.
     */
    fun check(context: Context, origin: String): ServerCheckResult {
        val first = attempt(context, origin)
        if (first.status == 403) {
            Thread.sleep(350)
            return attempt(context, origin)
        }
        return first
    }

    /**
     * Exchange a scanned QR code for this device's token in native code, so the
     * app never has to render the web `/pair` page just to get connected.
     * A 403 is retried once for the same fresh-host reason as `check`.
     */
    fun pair(context: Context, origin: String, code: String, secret: String?): PairResult {
        val first = attemptPair(context, origin, code, secret)
        if (!first.ok && first.status == 403) {
            Thread.sleep(350)
            return attemptPair(context, origin, code, secret)
        }
        return first
    }

    private fun attemptPair(
        context: Context,
        origin: String,
        code: String,
        secret: String?,
    ): PairResult {
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL("$origin/api/pair").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = PAIR_TIMEOUT_MS
                readTimeout = PAIR_TIMEOUT_MS
                doOutput = true
                instanceFollowRedirects = false
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("Accept", "application/json")
                // The pairing record's label comes from this header. Use the
                // WebView's own UA plus the app marker so a native pairing gets
                // the same device name as the old `/pair` page did.
                setRequestProperty(
                    "User-Agent",
                    "${WebSettings.getDefaultUserAgent(context)} HermitApp/${BuildConfig.VERSION_NAME}",
                )
            }
            val payload = JSONObject().apply {
                put("code", code)
                if (!secret.isNullOrEmpty()) put("secret", secret)
            }
            connection.outputStream.bufferedWriter(Charsets.UTF_8).use {
                it.write(payload.toString())
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            val json = runCatching { JSONObject(text) }.getOrNull()
            if (status in 200..299) {
                val token = json?.optString("token")?.takeIf { it.isNotBlank() }
                if (token == null) {
                    PairResult(
                        ok = false,
                        message = context.getString(R.string.connect_pair_bad_response),
                        retryable = true,
                        status = status,
                    )
                } else {
                    PairResult(
                        ok = true,
                        token = token,
                        label = json.optJSONObject("device")
                            ?.optString("label")
                            ?.takeIf { it.isNotBlank() },
                        status = status,
                    )
                }
            } else {
                val errorCode = json?.optString("code")?.takeIf { it.isNotBlank() }
                val message = when (errorCode) {
                    "pair_code_invalid" -> context.getString(R.string.connect_pair_invalid)
                    "pair_secret_required" ->
                        context.getString(R.string.connect_pair_secret_required)
                    "device_limit" -> context.getString(R.string.connect_pair_device_limit)
                    "device_save_failed" ->
                        context.getString(R.string.connect_pair_save_failed)
                    "request_malformed" ->
                        context.getString(R.string.connect_pair_bad_request)
                    // Stable server codes are translated here, never by
                    // showing the server's own (Chinese) message.
                    else -> httpMessage(context, status)
                }
                PairResult(
                    ok = false,
                    message = message,
                    // A bad code or a full device list needs a new scan; a
                    // rejected host, timeout or server error may recover.
                    retryable = status == 403 || status == 408 || status == 429 || status >= 500,
                    status = status,
                )
            }
        } catch (error: UnknownHostException) {
            PairResult(
                ok = false,
                message = context.getString(R.string.server_host_not_found),
                retryable = true,
            )
        } catch (error: SocketTimeoutException) {
            PairResult(
                ok = false,
                message = context.getString(R.string.server_timeout),
                retryable = true,
            )
        } catch (error: ConnectException) {
            PairResult(
                ok = false,
                message = context.getString(R.string.server_unreachable),
                retryable = true,
            )
        } catch (error: SSLException) {
            PairResult(
                ok = false,
                message = context.getString(
                    R.string.server_tls_failed,
                    error.message ?: context.getString(R.string.server_tls_unavailable),
                ),
                retryable = false,
            )
        } catch (error: Exception) {
            PairResult(
                ok = false,
                message = error.message ?: context.getString(R.string.server_connection_failed),
                retryable = true,
            )
        } finally {
            connection?.disconnect()
        }
    }

    private fun attempt(context: Context, origin: String): ServerCheckResult {
        var connection: HttpURLConnection? = null
        return try {
            connection = (URL("$origin/api/local").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = TIMEOUT_MS
                readTimeout = TIMEOUT_MS
                setRequestProperty("Accept", "application/json")
                instanceFollowRedirects = false
            }
            val status = connection.responseCode
            if (status in 200..299) {
                // Any 2xx from `/api/local` means a Hermit server answered; the
                // body is informational and a proxy may strip it.
                ServerCheckResult(true, status, null)
            } else {
                ServerCheckResult(false, status, httpMessage(context, status))
            }
        } catch (error: UnknownHostException) {
            ServerCheckResult(false, null, context.getString(R.string.server_host_not_found))
        } catch (error: SocketTimeoutException) {
            ServerCheckResult(false, null, context.getString(R.string.server_timeout))
        } catch (error: ConnectException) {
            ServerCheckResult(false, null, context.getString(R.string.server_unreachable))
        } catch (error: SSLException) {
            ServerCheckResult(false, null, context.getString(
                R.string.server_tls_failed,
                error.message ?: context.getString(R.string.server_tls_unavailable),
            ))
        } catch (error: Exception) {
            ServerCheckResult(false, null, error.message ?: context.getString(R.string.server_connection_failed))
        } finally {
            connection?.disconnect()
        }
    }

    private fun httpMessage(context: Context, status: Int): String = when (status) {
        401, 403 -> context.getString(R.string.server_rejected, status)
        404 -> context.getString(R.string.server_not_hermit)
        in 500..599 -> context.getString(R.string.server_unavailable, status)
        else -> context.getString(R.string.server_status, status)
    }
}

object Origins {
    /** The port the browser would put in `location.origin` for this address. */
    fun effectivePort(origin: String): Int {
        val uri = Uri.parse(origin)
        if (uri.port != -1) return uri.port
        return if (uri.scheme?.lowercase() == "http") 80 else 443
    }

    /** Turns user input into `scheme://host[:port]`, or null when it is not a server address. */
    fun normalizeOrigin(input: String, allowHttp: Boolean): String? {
        var raw = input.trim()
        if (raw.isEmpty()) return null
        if (!raw.contains("://")) raw = "https://$raw"
        val uri = Uri.parse(raw)
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https" && !(allowHttp && scheme == "http")) return null
        if (uri.userInfo != null) return null
        val host = uri.host ?: return null
        if (host.isBlank()) return null
        val port = if (uri.port == -1) "" else ":${uri.port}"
        return "$scheme://$host$port"
    }

    /** Reads the existing `/pair?code=NNNNNN` QR/link; no second format. */
    fun parsePairTarget(input: String, allowHttp: Boolean): PairTarget? {
        val uri = Uri.parse(input.trim())
        if (uri.path?.trimEnd('/') != "/pair") return null
        // Exactly six ASCII digits, matching the web parser and the server: a
        // code with other characters is a bad QR, not a prefix to clean up.
        val code = uri.getQueryParameter("code")
            ?.takeIf { it.length == 6 && it.all { ch -> ch in '0'..'9' } }
            ?: return null
        val origin = normalizeOrigin(input, allowHttp) ?: return null
        // `k` is 128 bits of base64url. A malformed value is left out rather
        // than passed on: the server then answers `pair_secret_required`.
        val secret = uri.getQueryParameter("k")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_-]{16,64}$")) }
        return PairTarget(origin, code, secret)
    }
}
