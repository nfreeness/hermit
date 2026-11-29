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

    fun init(context: Context) {
        prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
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
    }

    fun loadToken(origin: String): String? {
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

    fun saveToken(origin: String, token: String): Boolean {
        return try {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, secretKey())
            val body = cipher.doFinal(token.toByteArray(Charsets.UTF_8))
            val stored = Base64.encodeToString(cipher.iv, Base64.NO_WRAP) +
                ":" + Base64.encodeToString(body, Base64.NO_WRAP)
            prefs.edit().putString(tokenKey(origin), stored).apply()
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

    fun clearToken(origin: String) {
        prefs.edit().remove(tokenKey(origin)).apply()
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

    private fun tokenKey(origin: String) = "token:$origin"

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
