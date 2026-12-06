package dev.hermitai.hermit

import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class OriginsTest {
    @Test
    fun acceptsCanonicalHosts() {
        assertEquals("https://example.com", Origins.normalizeOrigin("https://example.com/", false))
        assertEquals("https://example.com", Origins.normalizeOrigin("HTTPS://Example.COM", false))
        assertEquals("https://example.com:8443", Origins.normalizeOrigin("https://example.com:8443", false))
        assertEquals("https://example.com.", Origins.normalizeOrigin("https://example.com.", false))
        assertEquals("https://127.0.0.1", Origins.normalizeOrigin("https://127.0.0.1", false))
        // A default port is absent from `location.origin`.
        assertEquals("https://example.com", Origins.normalizeOrigin("https://example.com:443", false))
        assertEquals("http://example.com", Origins.normalizeOrigin("http://example.com:80", true))
    }

    @Test
    fun rejectsNonCanonicalOrForeignHosts() {
        assertNull(Origins.normalizeOrigin("https://例え.jp", false))
        assertNull(Origins.normalizeOrigin("https://%C4%B0.example", false))
        assertNull(Origins.normalizeOrigin("https://ex%61mple.com", false))
        assertNull(Origins.normalizeOrigin("https://user@example.com", false))
        assertNull(Origins.normalizeOrigin("https://", false))
        assertNull(Origins.normalizeOrigin("example.com", false))
        assertNull(Origins.normalizeOrigin("ftp://example.com", false))
        // HTTP is dev-only.
        assertNull(Origins.normalizeOrigin("http://example.com", false))
        // WHATWG parses these as IPv4; accepting them as names would disagree
        // with the page's `location.origin`.
        assertNull(Origins.normalizeOrigin("https://127.1", false))
        assertNull(Origins.normalizeOrigin("https://a.1", false))
        assertNull(Origins.normalizeOrigin("https://0x7f.1", false))
        assertNull(Origins.normalizeOrigin("https://0x7f000001", false))
        assertNull(Origins.normalizeOrigin("https://127.0.0.1.", false))
        assertNull(Origins.normalizeOrigin("https://1.2.3.256", false))
        assertNull(Origins.normalizeOrigin("https://a..b", false))
    }

    @Test
    fun serializesCanonicalIpv6Only() {
        assertEquals("https://[fd7a::1]", Origins.normalizeOrigin("https://[fd7a::1]", false))
        assertEquals("https://[::1]", Origins.normalizeOrigin("https://[::1]", false))
        assertEquals(
            "https://[::ffff:c0a8:101]",
            Origins.normalizeOrigin("https://[::ffff:c0a8:101]", false),
        )
        assertEquals(
            "https://[fd7a::1]:8443",
            Origins.normalizeOrigin("https://[fd7a::1]:8443", false),
        )
        assertEquals("https://[fd7a::1]", Origins.normalizeOrigin("https://[fd7a::1]:443", false))

        assertNull(Origins.normalizeOrigin("https://[fd7a::01]", false))
        assertNull(Origins.normalizeOrigin("https://[0:0:0:0:0:0:0:1]", false))
        assertNull(Origins.normalizeOrigin("https://[::ffff:192.168.1.1]", false))
        // WHATWG lowercases the host before serializing; the page's origin is
        // lowercase too, so this is normalized rather than rejected.
        assertEquals("https://[fd7a::1]", Origins.normalizeOrigin("https://[FD7A::1]", false))
        assertNull(Origins.normalizeOrigin("https://[1:2:3:4:5:6:7:8:9]", false))
        assertNull(Origins.normalizeOrigin("https://[1::2:3:4:5:6:7:8]", false))
        assertNull(Origins.normalizeOrigin("https://[1:2:3:4:5:6:7::]", false))
        assertNull(Origins.normalizeOrigin("https://[abc]", false))
        assertNull(Origins.normalizeOrigin("https://[1.2.3.4]", false))
        // A single colon is host:port, exactly as WHATWG reads it; only a
        // multi-colon authority is an unbracketed IPv6 literal.
        assertNull(Origins.normalizeOrigin("https://fd7a::1", false))
        assertEquals("https://fd7a:1", Origins.normalizeOrigin("https://fd7a:1", false))
        // Ports are 1..65535.
        assertNull(Origins.normalizeOrigin("https://example.com:0", false))
        assertNull(Origins.normalizeOrigin("https://example.com:99999", false))
        assertNull(Origins.normalizeOrigin("https://example.com:abc", false))
    }

    @Test
    fun matchesTheActiveOriginOnly() {
        val origin = "https://[fd7a::1]:8443"
        assertTrue(Origins.matches(origin, Uri.parse("https://[fd7a::1]:8443/session/1")))
        assertFalse(Origins.matches(origin, Uri.parse("https://[fd7a::1]/session/1")))
        assertFalse(Origins.matches(origin, Uri.parse("https://[fd7a::2]:8443/")))
        assertFalse(Origins.matches(origin, Uri.parse("http://[fd7a::1]:8443/")))

        val plain = "https://example.com"
        assertTrue(Origins.matches(plain, Uri.parse("https://example.com:443/")))
        assertFalse(Origins.matches(plain, Uri.parse("https://example.com.evil/")))
        assertFalse(Origins.matches(plain, Uri.parse("javascript:alert(1)")))
        assertFalse(Origins.matches(plain, Uri.parse("https://example.com:8443/")))
    }

    @Test
    fun effectivePortUsesTheParsedOrigin() {
        assertEquals(443, Origins.effectivePort("https://example.com"))
        assertEquals(8443, Origins.effectivePort("https://[fd7a::1]:8443"))
        assertEquals(80, Origins.effectivePort("http://example.com"))
    }
}
