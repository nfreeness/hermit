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
    /** Dev builds may reach a LAN server over HTTP; prod release stays HTTPS-only. */
    val allowHttp: Boolean
        get() = BuildConfig.DEBUG || BuildConfig.HERMIT_DEV

    private data class ParsedOrigin(val scheme: String, val host: String, val port: Int?)

    /**
     * The port the browser would put in `location.origin` for this address.
     * Shares [parse] with [normalizeOrigin] so an IPv6 target cannot be read
     * with a different port than the one pairing and the WebView use.
     */
    fun effectivePort(origin: String): Int {
        val parsed = parse(origin) ?: return 443
        return parsed.port ?: defaultPort(parsed.scheme)
    }

    /**
     * Turns user input into `scheme://host[:port]`, or null when it is not a
     * server address. The host is re-serialized and must equal its canonical
     * form: a page origin that only "looks" equivalent would never match
     * `location.origin`, and a token must not be sent to a different host.
     */
    fun normalizeOrigin(input: String, allowHttp: Boolean = Origins.allowHttp): String? {
        val parsed = parse(input, allowHttp) ?: return null
        val host = if (parsed.host.contains(':')) "[${parsed.host}]" else parsed.host
        val port = parsed.port?.let { ":$it" } ?: ""
        return "${parsed.scheme}://$host$port"
    }

    /** Whether [uri] is the same origin as the normalized [origin] string. */
    fun matches(origin: String, uri: Uri): Boolean {
        val parsed = parse(origin) ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != parsed.scheme) return false
        val canonical = canonicalHost(uri.host ?: return false) ?: return false
        if (canonical != parsed.host) return false
        val port = uri.port.takeIf { it != -1 } ?: defaultPort(scheme)
        return port == (parsed.port ?: defaultPort(parsed.scheme))
    }

    /**
     * Parses the authority ourselves instead of asking `Uri`: the platform
     * parser is lenient and can turn a bare IPv6 literal such as `fd7a::1`
     * into host `fd7a`, which would silently send the pair request to another
     * host. A bare IPv6 literal or a malformed authority is rejected.
     */
    private fun parse(input: String, allowHttp: Boolean = Origins.allowHttp): ParsedOrigin? {
        val raw = input.trim()
        val separator = raw.indexOf("://")
        if (separator <= 0) return null
        val scheme = raw.substring(0, separator).lowercase()
        if (scheme != "https" && !(allowHttp && scheme == "http")) return null
        val rest = raw.substring(separator + 3)
        val authorityEnd = rest.indexOfFirst { it == '/' || it == '?' || it == '#' }
        val authority = if (authorityEnd < 0) rest else rest.substring(0, authorityEnd)
        if (authority.isEmpty()) return null
        // Userinfo and percent-encoded hosts are not server addresses. The
        // check runs on the raw authority, before any decoding.
        if (authority.contains('@') || authority.contains('%')) return null

        val host: String
        val port: Int?
        if (authority.startsWith("[")) {
            val close = authority.indexOf(']')
            if (close <= 1) return null
            val suffix = authority.substring(close + 1)
            if (suffix.isNotEmpty() && !suffix.startsWith(":")) return null
            val inner = authority.substring(1, close)
            if (!inner.contains(':')) return null
            host = canonicalHost(inner) ?: return null
            port = if (suffix.isEmpty()) null else parsePort(suffix.substring(1)) ?: return null
        } else {
            val colon = authority.lastIndexOf(':')
            if (colon >= 0) {
                // Two or more colons without brackets is a bare IPv6 literal.
                if (authority.indexOf(':') != colon) return null
                host = canonicalHost(authority.substring(0, colon)) ?: return null
                port = parsePort(authority.substring(colon + 1)) ?: return null
            } else {
                host = canonicalHost(authority) ?: return null
                port = null
            }
        }
        return ParsedOrigin(scheme, host, port?.takeIf { it != defaultPort(scheme) })
    }

    private fun parsePort(raw: String): Int? {
        if (raw.isEmpty() || raw.length > 5 || raw.any { it !in '0'..'9' }) return null
        return raw.toIntOrNull()?.takeIf { it in 1..65535 }
    }

    /**
     * WHATWG host serialization, strict form: the result must equal the input,
     * so only canonical IPv6 literals and plain ASCII hostnames are accepted.
     */
    fun canonicalHost(raw: String): String? {
        val value = raw.trim()
        if (value.isEmpty()) return null
        if (value.any { it.code > 0x7f } || value.contains('%')) return null
        val host = value.lowercase()
        if (host.contains(':')) {
            val inner = if (host.startsWith("[") && host.endsWith("]")) {
                host.substring(1, host.length - 1)
            } else {
                host
            }
            if (inner.startsWith("[") || inner.endsWith("]")) return null
            val groups = parseIpv6(inner) ?: return null
            return serializeIpv6(groups).takeIf { it == inner }
        }
        if (host.startsWith("[") || host.endsWith("]")) return null
        if (parseIpv4Strict(host) != null) return host
        // WHATWG's "ends in a number": a host whose last label is numeric (or
        // hexadecimal) is parsed as IPv4, so accepting it as a name would
        // disagree with `location.origin`.
        val numeric = if (host.endsWith(".")) host.dropLast(1) else host
        val last = numeric.substringAfterLast('.')
        if (last.isNotEmpty() &&
            (last.all { it in '0'..'9' } || last.startsWith("0x"))
        ) {
            return null
        }
        if (!HOSTNAME.matches(host)) return null
        return host
    }

    private val HOSTNAME = Regex(
        "^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\\.?$",
    )

    private fun parseIpv4Strict(host: String): Int? {
        if (host.endsWith(".")) return null
        val parts = host.split('.')
        if (parts.size != 4) return null
        var value = 0
        for (part in parts) {
            if (part.isEmpty() || part.length > 3) return null
            if (part.length > 1 && part.startsWith("0")) return null
            if (part.any { it !in '0'..'9' }) return null
            val octet = part.toInt()
            if (octet !in 0..255) return null
            value = (value shl 8) or octet
        }
        return value
    }

    private fun parseIpv6(input: String): IntArray? {
        val doubleColon = input.indexOf("::")
        if (doubleColon >= 0 && input.indexOf("::", doubleColon + 1) >= 0) return null
        val head: List<String>
        val tail: List<String>
        if (doubleColon >= 0) {
            head = splitIpv6(input.substring(0, doubleColon))
            tail = splitIpv6(input.substring(doubleColon + 2))
        } else {
            head = splitIpv6(input)
            tail = emptyList()
        }
        val headGroups = ipv6Groups(head, allowIpv4 = doubleColon < 0) ?: return null
        val tailGroups = ipv6Groups(tail, allowIpv4 = true) ?: return null
        if (doubleColon < 0) {
            return headGroups.takeIf { it.size == 8 }?.toIntArray()
        }
        val zeros = 8 - headGroups.size - tailGroups.size
        if (zeros < 1) return null
        return (headGroups + List(zeros) { 0 } + tailGroups).toIntArray()
    }

    private fun splitIpv6(part: String): List<String> =
        if (part.isEmpty()) emptyList() else part.split(':')

    private fun ipv6Groups(parts: List<String>, allowIpv4: Boolean): List<Int>? {
        if (parts.isEmpty()) return emptyList()
        val groups = mutableListOf<Int>()
        for ((index, part) in parts.withIndex()) {
            if (allowIpv4 && index == parts.lastIndex && part.contains('.')) {
                val value = parseIpv4Strict(part) ?: return null
                groups.add((value ushr 16) and 0xffff)
                groups.add(value and 0xffff)
            } else {
                if (part.isEmpty() || part.length > 4) return null
                if (part.any { it !in "0123456789abcdef" }) return null
                groups.add(part.toInt(16))
            }
        }
        return groups
    }

    private fun serializeIpv6(groups: IntArray): String {
        var bestStart = -1
        var bestLength = 0
        var index = 0
        while (index < groups.size) {
            if (groups[index] != 0) {
                index++
                continue
            }
            val start = index
            while (index < groups.size && groups[index] == 0) index++
            val length = index - start
            if (length >= 2 && length > bestLength) {
                bestStart = start
                bestLength = length
            }
        }
        val hex = { value: Int -> Integer.toHexString(value) }
        if (bestStart < 0) return groups.joinToString(":") { hex(it) }
        val before = (0 until bestStart).joinToString(":") { hex(groups[it]) }
        val after = (bestStart + bestLength until groups.size).joinToString(":") { hex(groups[it]) }
        return "$before::$after"
    }

    private fun defaultPort(scheme: String) = if (scheme == "http") 80 else 443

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
