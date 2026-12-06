package dev.hermitai.hermit

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment

@RunWith(RobolectricTestRunner::class)
class SecureStoreMigrationTest {
    private lateinit var context: Context
    private val prefs
        get() = context.getSharedPreferences("hermit", Context.MODE_PRIVATE)

    @Before
    fun setUp() {
        context = RuntimeEnvironment.getApplication()
        prefs.edit().clear().commit()
        SecureStore.resetForTests()
    }

    @After
    fun tearDown() {
        SecureStore.resetForTests()
    }

    private fun seed(vararg profiles: ServerProfile, tokens: Map<String, String> = emptyMap()) {
        val array = JSONArray()
        for (profile in profiles) {
            array.put(
                JSONObject().apply {
                    put("origin", profile.origin)
                    put("label", profile.label ?: "")
                    put("paired", profile.paired)
                    put("active", profile.active)
                },
            )
        }
        val editor = prefs.edit().putString("servers", array.toString())
        for ((origin, token) in tokens) editor.putString(SecureStore.tokenKey(origin), token)
        editor.commit()
    }

    private fun profile(origin: String, paired: Boolean = true, active: Boolean = false) =
        ServerProfile(origin = origin, label = origin, paired = paired, active = active)

    private fun token(origin: String): String? =
        prefs.getString(SecureStore.tokenKey(origin), null)

    @Test
    fun canonicalProfileIsUntouchedAcrossTwoStarts() {
        seed(profile("https://example.com"), tokens = mapOf("https://example.com" to "iv:body"))
        SecureStore.init(context)
        SecureStore.init(context)
        SecureStore.resetForTests()
        SecureStore.init(context)

        assertEquals("iv:body", token("https://example.com"))
        assertEquals("https://example.com", SecureStore.activeProfile()?.origin)
    }

    @Test
    fun keepsTheCanonicalKeyTokenWhenBothProfilesHaveOne() {
        seed(
            profile("https://x:443", active = true),
            profile("https://x"),
            tokens = mapOf("https://x:443" to "iv:old", "https://x" to "iv:canonical"),
        )
        SecureStore.init(context)

        assertEquals("iv:canonical", token("https://x"))
        assertNull(token("https://x:443"))
        val origins = SecureStore.profiles().map { it.origin }
        assertEquals(listOf("https://x"), origins)
    }

    @Test
    fun firstProfileWinsWhenNeitherOriginIsCanonical() {
        seed(
            profile("https://y:443", active = true),
            profile("HTTPS://y"),
            tokens = mapOf("https://y:443" to "iv:first", "HTTPS://y" to "iv:second"),
        )
        SecureStore.init(context)

        assertEquals("iv:first", token("https://y"))
        assertNull(token("https://y:443"))
        assertNull(token("HTTPS://y"))
    }

    @Test
    fun copiesTheTokenFromANonCanonicalDuplicate() {
        seed(
            profile("https://z"),
            profile("https://z:443", active = true),
            tokens = mapOf("https://z:443" to "iv:dup"),
        )
        SecureStore.init(context)

        assertEquals("iv:dup", token("https://z"))
        assertNull(token("https://z:443"))
        assertTrue(SecureStore.activeProfile()?.active == true)
    }

    @Test
    fun keepsTheTokenThatIsAlreadyOnTheCanonicalDuplicate() {
        seed(
            profile("https://w:443"),
            profile("https://w", active = true),
            tokens = mapOf("https://w" to "iv:canonical"),
        )
        SecureStore.init(context)

        assertEquals("iv:canonical", token("https://w"))
        assertNull(token("https://w:443"))
    }

    @Test
    fun migrationIsIdempotentWithDuplicateOrigins() {
        seed(
            profile("https://q:443"),
            profile("https://q", active = true),
            tokens = mapOf("https://q:443" to "iv:first", "https://q" to "iv:canonical"),
        )
        SecureStore.init(context)
        SecureStore.resetForTests()
        SecureStore.init(context)

        assertEquals("iv:canonical", token("https://q"))
        assertEquals(listOf("https://q"), SecureStore.profiles().map { it.origin })
    }

    @Test
    fun keepsAProfileThatCannotBeNormalized() {
        seed(
            profile("not a server", paired = false),
            tokens = mapOf("not a server" to "iv:orphan"),
        )
        SecureStore.init(context)

        assertEquals("not a server", SecureStore.profiles().single().origin)
        assertEquals("iv:orphan", token("not a server"))
    }

    @Test
    fun httpProfileSurvivesMigration() {
        seed(profile("http://192.168.1.5:8080", active = true))
        SecureStore.init(context)

        // Migration never deletes a profile it cannot normalize; on a release
        // build MainActivity then refuses to load it and shows the connect
        // screen. prod-debug must keep it usable.
        assertTrue(SecureStore.profiles().any { it.origin == "http://192.168.1.5:8080" })
        if (!BuildConfig.DEBUG && !BuildConfig.HERMIT_DEV) {
            assertNull(Origins.normalizeOrigin("http://192.168.1.5:8080"))
        }
    }
}
