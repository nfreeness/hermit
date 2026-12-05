package dev.hermitai.hermit

import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import java.util.concurrent.Executors

/**
 * The unconnected screen: one scan button, no address or six-digit form.
 *
 * Pairing itself is native: the scanned code is exchanged for a device token
 * before the WebView starts, so the app never waits for the web `/pair` page.
 * The browser keeps `/pair` as its own fallback.
 */
class ConnectActivity : ComponentActivity() {
    private lateinit var status: TextView
    private lateinit var scanButton: Button
    private lateinit var retryButton: Button
    private val worker = Executors.newSingleThreadExecutor()
    private val probeWorker = Executors.newSingleThreadExecutor()
    private var checking = false
    private var currentProfile: ServerProfile? = null
    /** The last scan, so a network failure can retry without another scan. */
    private var lastTarget: PairTarget? = null

    private val scanner = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (result.resultCode != RESULT_OK) return@registerForActivityResult
        val text = result.data?.getStringExtra(ScannerActivity.EXTRA_TEXT) ?: return@registerForActivityResult
        // Dev can reach the LAN server over HTTP; prod release stays HTTPS-only
        // and, like the desktop app, is tied to the 443 entry point.
        val allowHttp = Origins.allowHttp
        val target = Origins.parsePairTarget(text, allowHttp)
        if (target == null) {
            showStatus(getString(R.string.connect_invalid_qr), error = true)
            return@registerForActivityResult
        }
        if (!BuildConfig.DEBUG && !BuildConfig.HERMIT_DEV &&
            Origins.effectivePort(target.origin) != BuildConfig.HERMIT_SERVER_PORT
        ) {
            showStatus(getString(R.string.connect_wrong_server), error = true)
            return@registerForActivityResult
        }
        connectTo(target)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        setTheme(R.style.Theme_Hermit)
        super.onCreate(savedInstanceState)
        SecureStore.init(this)
        currentProfile = SecureStore.activeProfile()
        Ui.edgeToEdge(window, lightSystemBars = true)
        setContentView(buildContent())
        currentProfile?.let { probeCurrent(it.origin) }
    }

    override fun onDestroy() {
        worker.shutdownNow()
        probeWorker.shutdownNow()
        super.onDestroy()
    }

    private fun buildContent(): View {
        val scroll = ScrollView(this).apply {
            setBackgroundColor(getColor(R.color.hermit_bg))
            isFillViewport = true
        }
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(
                Ui.dp(this@ConnectActivity, 24),
                Ui.dp(this@ConnectActivity, 32),
                Ui.dp(this@ConnectActivity, 24),
                Ui.dp(this@ConnectActivity, 32),
            )
        }
        scroll.addView(column, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        Ui.padForSystemBars(scroll, includeIme = false)

        column.addView(
            ImageView(this).apply { setImageResource(R.drawable.ic_brand_mark) },
            LinearLayout.LayoutParams(
                Ui.dp(this@ConnectActivity, 64),
                Ui.dp(this@ConnectActivity, 64),
            ).apply { bottomMargin = Ui.dp(this@ConnectActivity, 18) },
        )
        column.addView(TextView(this).apply {
            text = getString(R.string.connect_title)
            textSize = 30f
            setTextColor(getColor(R.color.hermit_text))
            setTypeface(typeface, android.graphics.Typeface.BOLD)
        })
        column.addView(TextView(this).apply {
            text = currentProfile?.let {
                getString(R.string.connect_active_server, serverLabel(it.origin))
            } ?: getString(R.string.connect_scan_hint)
            textSize = 15f
            setTextColor(getColor(R.color.hermit_muted))
            setPadding(0, Ui.dp(this@ConnectActivity, 8), 0, Ui.dp(this@ConnectActivity, 28))
        })

        scanButton = primaryButton(
            if (currentProfile == null) {
                getString(R.string.connect_scan_action)
            } else {
                getString(R.string.connect_change_server_action)
            },
        ).apply {
            setOnClickListener {
                scanner.launch(Intent(this@ConnectActivity, ScannerActivity::class.java))
            }
        }
        column.addView(scanButton, LinearLayout.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)

        retryButton = secondaryButton(getString(R.string.connect_retry)).apply {
            visibility = View.GONE
            setOnClickListener {
                lastTarget?.let { connectTo(it) }
            }
        }
        column.addView(
            retryButton,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = Ui.dp(this@ConnectActivity, 10) },
        )

        status = TextView(this).apply {
            textSize = 14f
            setTextColor(getColor(R.color.hermit_muted))
            setPadding(0, Ui.dp(this@ConnectActivity, 18), 0, 0)
            gravity = Gravity.START
        }
        column.addView(status, LinearLayout.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)

        column.addView(TextView(this).apply {
            text = getString(R.string.connect_footnote)
            textSize = 13f
            setTextColor(getColor(R.color.hermit_muted))
            setPadding(0, Ui.dp(this@ConnectActivity, 28), 0, 0)
            setLineSpacing(0f, 1.25f)
        })
        return scroll
    }

    private fun probeCurrent(origin: String) {
        if (status.text.isNotEmpty()) return
        status.text = getString(R.string.connect_checking_current)
        status.setTextColor(getColor(R.color.hermit_muted))
        probeWorker.execute {
            val result = ServerCheck.check(this, origin)
            runOnUiThread {
                // A scan or pairing attempt owns the status line while it runs;
                // the background probe must not overwrite its result.
                if (checking || status.text.toString() != getString(R.string.connect_checking_current)) {
                    return@runOnUiThread
                }
                if (result.ok) {
                    showStatus(getString(R.string.connect_current_ok))
                } else {
                    showStatus(
                        getString(
                            R.string.connect_current_failed,
                            result.message ?: getString(R.string.connect_failed),
                        ),
                        error = true,
                    )
                }
            }
        }
    }

    private fun connectTo(target: PairTarget) {
        if (checking) return
        checking = true
        lastTarget = target
        setBusy(true)
        retryButton.visibility = View.GONE
        showStatus(getString(R.string.connect_pairing))
        worker.execute {
            val result = ServerCheck.pair(this, target.origin, target.code, target.secret)
            runOnUiThread {
                checking = false
                if (!result.ok) {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    setBusy(false)
                    showStatus(result.message ?: getString(R.string.connect_failed), error = true)
                    retryButton.visibility = if (result.retryable) View.VISIBLE else View.GONE
                    return@runOnUiThread
                }
                val token = result.token
                if (token.isNullOrEmpty()) {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    setBusy(false)
                    showStatus(getString(R.string.connect_pair_bad_response), error = true)
                    retryButton.visibility = View.VISIBLE
                    return@runOnUiThread
                }
                // The server has already created this device and spent the
                // code, so the key must be kept even when the screen is going
                // away. Only the navigation is skipped.
                saveDevice(target.origin, token, result.label)
                if (isFinishing || isDestroyed) return@runOnUiThread
                setBusy(false)
                openServer(target.origin)
            }
        }
    }

    /** Persist the newly issued key and make this server the active profile. */
    private fun saveDevice(origin: String, token: String, label: String?): Boolean {
        val saved = SecureStore.saveToken(origin, token)
        if (!saved) {
            // The Keystore refused this key. Keep it in process memory so the
            // WebView can still store it once it is running; a token in the
            // URL would survive in WebView history and logs.
            SecureStore.stashToken(origin, token)
        }
        SecureStore.upsert(
            origin = origin,
            label = label ?: Uri.parse(origin).host,
            paired = saved,
            makeActive = true,
        )
        return saved
    }

    private fun openServer(origin: String) {
        val intent = Intent(this, MainActivity::class.java)
        // MainActivity is singleTask, so a re-pair or a server switch re-enters
        // it through onNewIntent. The boolean is the only intent input: it
        // tells the running shell to re-read the active profile and reload the
        // new origin, without accepting a URL from another app.
        intent.putExtra(MainActivity.EXTRA_RELOAD, true)
        startActivity(intent)
        finish()
    }

    private fun setBusy(busy: Boolean) {
        checking = busy
        scanButton.isEnabled = !busy
        retryButton.isEnabled = !busy
    }

    private fun serverLabel(origin: String): String =
        Uri.parse(origin).host ?: origin

    private fun primaryButton(text: String): Button = Button(this).apply {
        this.text = text
        isAllCaps = false
        textSize = 16f
        setTextColor(Color.BLACK)
        background = Ui.rounded(getColor(R.color.hermit_text), 12, this@ConnectActivity)
        minHeight = 0
        minimumHeight = 0
        stateListAnimator = null
        setPadding(0, Ui.dp(this@ConnectActivity, 14), 0, Ui.dp(this@ConnectActivity, 14))
    }

    private fun secondaryButton(text: String): Button = Button(this).apply {
        this.text = text
        isAllCaps = false
        textSize = 16f
        setTextColor(getColor(R.color.hermit_text))
        background = Ui.outlined(getColor(R.color.hermit_line), 12, this@ConnectActivity)
        minHeight = 0
        minimumHeight = 0
        stateListAnimator = null
        setPadding(0, Ui.dp(this@ConnectActivity, 14), 0, Ui.dp(this@ConnectActivity, 14))
    }

    private fun showStatus(message: String, error: Boolean = false) {
        status.text = message
        status.setTextColor(
            getColor(if (error) android.R.color.holo_red_light else R.color.hermit_muted),
        )
    }
}
