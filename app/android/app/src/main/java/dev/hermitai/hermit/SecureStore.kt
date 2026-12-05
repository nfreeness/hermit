package dev.hermitai.hermit

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** One server the app has been pointed at, keyed by its origin. */
data class ServerProfile(
    var origin: String,
    var label: String?,
    var paired: Boolean,
    var active: Boolean,
)

/**
 * Profiles live in plain SharedPreferences; device tokens never do. A token is
 * encrypted with an Android Keystore key that cannot be exported, and is
 * stored per origin so switching servers never sends one server's token to
 * another.
 */
object SecureStore {
    private const val TAG = "HermitStore"
    private const val PREFS = "hermit"
    private const val KEY_PROFILES = "servers"
    private const val KEY_ALIAS = "hermit.token.v1"
    private const val KEYSTORE = "AndroidKeyStore"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"

    private lateinit var prefs: SharedPreferences
    private var cache: MutableList<ServerProfile>? = null
    /**
     * A token issued while the Keystore was unavailable. It lives in this
     * process only: persisting it in plain preferences would defeat the point
     * of the Keystore, and the next launch simply asks for a new pairing.
     */
    private var pending: Pair<String, String>? = null
    private var migrated = false

    fun init(context: Context) {
        prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        migrateOrigins()
    }

    /**
     * Old builds stored whatever origin the QR carried, so the same server can
     * appear as `https://x:443`, `HTTPS://x` or with a trailing dot. Rewrite
     * each profile to the origin the page actually reports, moving its
     * encrypted token key along. This runs before `activeProfile()`: the page
     * looks a token up by the normalized origin, so a profile left behind
     * would look paired while the bridge sees no key.
     *
     * Token values are copied as ciphertext (`iv:body`); they are not bound to
     * the origin and do not need decryption. Migration never calls
     * `saveToken`/`upsert`, which would drop the other profiles. When two
     * profiles collapse into one origin, the key already present wins; the
     * first profile is kept and only its label/paired/active flags merge.
     */
    @Synchronized
    fun migrateOrigins() {
        if (migrated) return
        migrated = true
        val original = readProfiles()
        if (original.isEmpty()) return

        data class Group(val kept: ServerProfile, val normalized: String, val duplicates: MutableList<ServerProfile>)

        val groups = mutableListOf<Group>()
        val untouched = mutableListOf<ServerProfile>()
        for (profile in original) {
            val normalized = Origins.normalizeOrigin(profile.origin) ?: run {
                untouched.add(profile)
                continue
            }
            val existing = groups.firstOrNull { it.normalized == normalized }
            if (existing == null) {
                groups.add(Group(profile, normalized, mutableListOf()))
            } else {
                existing.duplicates.add(profile)
                existing.kept.paired = existing.kept.paired || profile.paired
                existing.kept.active = existing.kept.active || profile.active
                if (existing.kept.label.isNullOrBlank()) existing.kept.label = profile.label
            }
        }
        if (groups.isEmpty()) return

        val editor = prefs.edit()
        val written = mutableSetOf<String>()
        for (group in groups) {
            val kept = group.kept
            val newKey = tokenKey(group.normalized)
            val keptKey = tokenKey(kept.origin)
            if (kept.origin != group.normalized) {
                val stored = prefs.getString(keptKey, null)
                if (stored != null && !prefs.contains(newKey) && newKey !in written) {
                    editor.putString(newKey, stored)
                    written.add(newKey)
                }
                editor.remove(keptKey)
                kept.origin = group.normalized
            }
            for (duplicate in group.duplicates) {
                val dupKey = tokenKey(duplicate.origin)
                val dupToken = prefs.getString(dupKey, null)
                val represented = prefs.contains(newKey) || newKey in written
                if (dupToken == null || represented) {
                    if (dupKey != newKey) editor.remove(dupKey)
                } else {
                    // Android's editor does not fail; the conditional form
                    // mirrors the iOS Keychain path, which can.
                    editor.putString(newKey, dupToken)
                    written.add(newKey)
                    if (dupKey != newKey) editor.remove(dupKey)
                }
            }
        }
        editor.apply()
        // Write profiles last: if the process dies in between, the next launch
        // sees the old origin, an already-moved token key and the new key, and
        // simply finishes the rewrite.
        writeProfiles(untouched + groups.map { it.kept })
    }

    /** Keep a freshly issued key in memory until the WebView can store it. */
    @Synchronized
    fun stashToken(origin: String, token: String) {
        pending = origin to token
    }

    @Synchronized
    fun profiles(): List<ServerProfile> {
        val current = cache ?: readProfiles().also { cache = it }
        return current.toList()
    }

    @Synchronized
    fun activeProfile(): ServerProfile? {
        val list = profiles()
        return list.firstOrNull { it.active } ?: list.firstOrNull()
    }

    @Synchronized
    fun upsert(
        origin: String,
        label: String?,
        paired: Boolean,
        makeActive: Boolean,
    ): ServerProfile {
        val list = profiles().toMutableList()
        var profile = list.firstOrNull { it.origin == origin }
        if (profile == null) {
            profile = ServerProfile(origin, label, paired, makeActive)
            list.add(profile)
        } else {
            if (!label.isNullOrBlank()) profile.label = label
            profile.paired = profile.paired || paired
            if (makeActive) profile.active = true
        }
        if (makeActive) {
            for (item in list) item.active = item.origin == origin
        }
        writeProfiles(list)
        return profile
    }

    @Synchronized
    fun setActive(origin: String): Boolean {
        val list = profiles().toMutableList()
        if (list.none { it.origin == origin }) return false
        for (item in list) item.active = item.origin == origin
        writeProfiles(list)
        return true
    }

    @Synchronized
    fun remove(origin: String) {
        val list = profiles().toMutableList()
        list.removeAll { it.origin == origin }
        if (list.isNotEmpty() && list.none { it.active }) list[0].active = true
        writeProfiles(list)
        prefs.edit().remove(tokenKey(origin)).apply()
        if (pending?.first == origin) pending = null
    }

    @Synchronized
    fun loadToken(origin: String): String? {
        // A token handed over by native pairing in this process is newer than
        // anything the Keystore holds; the WebView must see it before the page
        // asks the server.
        pending?.let { (pendingOrigin, token) ->
            if (pendingOrigin == origin) return token
        }
        val stored = prefs.getString(tokenKey(origin), null) ?: return null
        return try {
            val separator = stored.indexOf(':')
            if (separator <= 0) return null
            val iv = Base64.decode(stored.substring(0, separator), Base64.NO_WRAP)
            val body = Base64.decode(stored.substring(separator + 1), Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(body), Charsets.UTF_8)
        } catch (error: Exception) {
            Log.e(TAG, "loadToken failed for $origin", error)
            prefs.edit().remove(tokenKey(origin)).apply()
            null
        }
    }

    @Synchronized
    fun saveToken(origin: String, token: String): Boolean {
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, secretKey())
            val body = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
            val stored = Base64.encodeToString(cipher.iv, Base64.NO_WRAP) +
                ":" + Base64.encodeToString(body, Base64.NO_WRAP)
            prefs.edit().putString(tokenKey(origin), stored).apply()
            if (pending?.first == origin) pending = null
            upsert(origin, label = null, paired = true, makeActive = true)
            // v0.1 keeps one server in the UI. Once the new origin is paired,
            // drop every other profile and token; otherwise they would keep
            // secrets that no screen can reach or revoke.
            val others = profiles().filter { it.origin != origin }
            if (others.isNotEmpty()) {
                val editor = prefs.edit()
                for (other in others) editor.remove(tokenKey(other.origin))
                editor.apply()
                writeProfiles(profiles().filter { it.origin == origin })
            }
            true
        } catch (error: Exception) {
            Log.e(TAG, "saveToken failed for $origin", error)
            false
        }
    }

    @Synchronized
    fun clearToken(origin: String) {
        prefs.edit().remove(tokenKey(origin)).apply()
        if (pending?.first == origin) pending = null
        val list = profiles().toMutableList()
        list.firstOrNull { it.origin == origin }?.paired = false
        writeProfiles(list)
    }

    fun serversJson(): String {
        val array = JSONArray()
        for (profile in profiles()) {
            array.put(
                JSONObject().apply {
                    put("origin", profile.origin)
                    put("label", profile.label ?: "")
                    put("paired", profile.paired)
                },
            )
        }
        return array.toString()
    }

    internal fun tokenKey(origin: String) = "token:$origin"

    /** Clears process state so a unit test can exercise another startup. */
    internal fun resetForTests() {
        cache = null
        pending = null
        migrated = false
    }

    private fun readProfiles(): MutableList<ServerProfile> {
        val raw = prefs.getString(KEY_PROFILES, null) ?: return mutableListOf()
        return try {
            val array = JSONArray(raw)
            MutableList(array.length()) { index ->
                val item = array.getJSONObject(index)
                ServerProfile(
                    origin = item.getString("origin"),
                    label = item.optString("label").takeIf { it.isNotBlank() },
                    paired = item.optBoolean("paired", false),
                    active = item.optBoolean("active", false),
                )
            }
        } catch (error: Exception) {
            Log.e(TAG, "readProfiles failed", error)
            mutableListOf()
        }
    }

    private fun writeProfiles(list: List<ServerProfile>) {
        val array = JSONArray()
        for (profile in list) {
            array.put(
                JSONObject().apply {
                    put("origin", profile.origin)
                    put("label", profile.label ?: "")
                    put("paired", profile.paired)
                    put("active", profile.active)
                },
            )
        }
        prefs.edit().putString(KEY_PROFILES, array.toString()).apply()
        cache = list.toMutableList()
    }

    private fun secretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let {
            return it.secretKey
        }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return generator.generateKey()
    }
}
