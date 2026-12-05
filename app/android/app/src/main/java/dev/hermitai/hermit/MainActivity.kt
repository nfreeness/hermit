package dev.hermitai.hermit

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.ActionMode
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.util.Collections
import java.util.Locale
import java.util.UUID

/**
 * The remote UI lives on the server. This activity adds the few things a
 * browser cannot do — Keystore-backed token restore, camera pairing, native
 * back, resume, file picking and system-bar insets — and stays out of the rest.
 */
class MainActivity : ComponentActivity() {
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var errorLayer: LinearLayout
    private lateinit var errorText: TextView
    private lateinit var errorRetry: Button
    private lateinit var errorConnect: Button

    private var activeOrigin: String = ""
    private var lastUrl: String = ""
    /** Bumped by every accepted `load`; recovery is limited to one per load. */
    private var loadGeneration = 0
    private var recoveryGeneration = -1
    private var recoveries = 0
    /**
     * Set when a reload switched the active origin. The old origin's entries
     * stay in the back-forward list until a page of the new origin commits,
     * because `clearHistory` can only prune everything but the current entry.
     */
    private var clearHistoryAfterOriginSwitch = false
    /**
     * Times of recent renderer restarts. A renderer that keeps dying in the
     * same minute is not fixed by reloading; the shell stops looping and lets
     * the user retry from the error layer instead.
     */
    private val rendererRestarts = mutableListOf<Long>()
    private var lastInsets: Insets = Insets.NONE
    /**
     * The IME is animated on Android 11+, but an edge-to-edge WebView is not
     * resized with it and (before WebView 139) never hears about it. The shell
     * therefore forwards the keyboard height to the page.
     *
     * `imeBottom` is the *committed* height: the layout the page is currently
     * showing at rest. Two page layers ride the keyboard: a transcript that is
     * pinned to its end, and the bottom dock (`.chat-bottom` and the phone tab
     * bar). Moving both keeps the keyboard, the composer and the conversation
     * in one piece. The draft page adds a third group whose travel is not the
     * keyboard height: the brand row rides a share of the visible height, so
     * the page measures that layout delta itself and moves the row and its
     * composer together (see the injected script).
     *
     * Opening keeps the committed layout and translates the layers up; `onEnd`
     * commits the final height once. Closing cannot do that: the phone shell
     * clips its children to `--app-view-height`, so translating down inside the
     * still-short layout cuts the composer off and exposes the page background.
     * The close therefore commits the target layout on its first frame and
     * starts the layers at a compensating offset, which the frames release.
     *
     * The end-state dispatch that arrives as the animation starts is stored as
     * `imeTarget`; the recovery run below commits it if the system cancels
     * without an `onEnd`.
     */
    private var imeBottom = 0
    private var imeTarget = 0
    private var imeAnimating = false
    private var imeBegan = false
    private var imeClosing = false
    /** Close interpolation, in CSS px: keyboard travel and the padding delta. */
    private var imeLift = 0f
    private var imeNavTerm = 0f
    /** Open interpolation endpoints, in CSS px. */
    private var imeStartOffset = 0f
    private var imeEndOffset = 0f
    private val imeRecovery = Runnable {
        if (!imeAnimating) return@Runnable
        imeAnimating = false
        imeBegan = false
        imeClosing = false
        val settled = ViewCompat.getRootWindowInsets(root)
            ?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: imeTarget
        // A cancelled animation may leave a frame transform behind, so clear
        // it even when the committed height did not change.
        applySettledIme(settled, force = true)
    }
    /** Last values written to CSS; keeps duplicated native updates off the bridge. */
    private var lastWebInsets = ""
    private var webIme = -1f
    /** Offset the page layers are translated by; the resting value is 0. */
    private var webImeOffset = 0f
    /**
     * The last frame sent to the page, keyed by both the shared offset and the
     * animation fraction. The draft group interpolates by the fraction, so a
     * frame that only moves the fraction must still go out.
     */
    private var webImeFrameKey = ""
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingScanId: String? = null
    private var lastBackAt = 0L
    private lateinit var splashLayer: View
    private var splashTitle: TextView? = null
    private var splashTitleAnimated = false
    private var splashDismissed = false
    /**
     * The system text-selection toolbar (copy / share / select all / translate)
     * is an ActionMode owned by the WebView. Chromium ends it when a touch
     * clears the selection, but not when the selected node is re-rendered
     * away, slides out with the phone shell's stacked pages, or auto-scrolls
     * out of view — the toolbar then floats over whatever page is showing.
     * Remember the mode and finish it once the selection is no longer visible.
     */
    private var textSelectionMode: ActionMode? = null
    /** The mode showed a page selection, so a later input toolbar must not excuse it. */
    private var selectionSawPage = false
    private var selectionMisses = 0

    private val handler = Handler(Looper.getMainLooper())
    private val appVersion: String by lazy {
        runCatching { packageManager.getPackageInfo(packageName, 0).versionName }
            .getOrNull() ?: "0.1.0"
    }
    /** Cross-frame guard: only the injected main-frame script knows this value. */
    private val bridgeSecret = UUID.randomUUID().toString()
    private val registeredOrigins = mutableSetOf<String>()

    private val selectionWatch = object : Runnable {
        override fun run() {
            val mode = textSelectionMode ?: return
            if (!::webView.isInitialized) return
            webView.evaluateJavascript(SELECTION_STATE_JS) { raw ->
                if (textSelectionMode !== mode) return@evaluateJavascript
                if (isFinishing || isDestroyed) {
                    textSelectionMode = null
                    return@evaluateJavascript
                }
                when (raw) {
                    // 1: the page's own selection is on screen.
                    "1" -> {
                        selectionSawPage = true
                        selectionMisses = 0
                        scheduleSelectionProbe()
                    }
                    // 0: an input owns the toolbar. Leave it alone unless this
                    // mode already belonged to the page, in which case the page
                    // selection was cleared and only the composer's focus is
                    // keeping getSelection() empty.
                    "0" -> if (selectionSawPage) missSelection(mode) else scheduleSelectionProbe()
                    // 2: the page selection is gone (collapsed, detached, or
                    // scrolled out). A JS error also lands here as null; that is
                    // not evidence of a stale toolbar, so wait for the next probe.
                    "2" -> missSelection(mode)
                    else -> scheduleSelectionProbe()
                }
            }
        }
    }

    private val fileLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        val data = result.data
        val uris: Array<Uri>? = when {
            data?.clipData != null -> {
                val clip = data.clipData!!
                Array(clip.itemCount) { index -> clip.getItemAt(index).uri }
            }
            data?.data != null -> arrayOf(data.data!!)
            else -> null
        }
        callback.onReceiveValue(uris)
    }

    private val scannerLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val id = pendingScanId ?: return@registerForActivityResult
        pendingScanId = null
        if (result.resultCode == RESULT_OK) {
            val text = result.data?.getStringExtra(ScannerActivity.EXTRA_TEXT)
            if (text != null) {
                resolve(id, true, JSONObject().put("text", text).toString())
            } else {
                resolve(id, true, "null")
            }
        } else {
            resolve(id, true, "null")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        // The manifest theme is the launch/splash theme; switch to the real app
        // theme before the window content is created.
        setTheme(R.style.Theme_Hermit)
        super.onCreate(savedInstanceState)
        SecureStore.init(this)
        val profile = SecureStore.activeProfile()
        if (profile == null) {
            openConnectAndFinish()
            return
        }
        // Normalize before looking up the token: migration and the WebView both
        // use this origin, and a profile that cannot be normalized has no key
        // the bridge could ever match.
        val normalized = Origins.normalizeOrigin(profile.origin)
        if (normalized == null) {
            openConnectAndFinish()
            return
        }
        // No token yet (first run, cleared, or revoked): native pairing is the
        // only way back in. The web `/pair` page is for browsers now.
        if (SecureStore.loadToken(normalized) == null) {
            openConnectAndFinish()
            return
        }
        activeOrigin = normalized
        // Start light: the splash and the WebView backdrop are paper. The page
        // flips the icons once it knows whether the active theme is dark.
        Ui.edgeToEdge(window, lightSystemBars = true)
        buildContent()
        setupBack()
        installBridgeFor(activeOrigin)
        if (!load("$activeOrigin/")) showBlocked()
        // A page that never finishes must not leave the splash up forever.
        handler.postDelayed({ dismissSplash() }, 6000)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!::webView.isInitialized) return
        // The only accepted intent input is a reload request from our own
        // connect screen. No URL is taken from the Intent: an exported
        // launcher activity must not let another app choose what this WebView
        // loads, and `javascript:` URLs would run in the trusted page.
        if (!intent.getBooleanExtra(EXTRA_RELOAD, false)) return
        val profile = SecureStore.activeProfile()
        val normalized = profile?.let { Origins.normalizeOrigin(it.origin) }
        if (normalized == null || SecureStore.loadToken(normalized) == null) {
            openConnectAndFinish()
            return
        }
        val previousOrigin = activeOrigin
        activeOrigin = normalized
        installBridgeFor(activeOrigin)
        // Do not leave the retry button pointing at the previous origin's page.
        lastUrl = ""
        if (normalized != previousOrigin) {
            // The WebView survives a server switch, so its back-forward list
            // still holds pages of the previous origin. Going back would load
            // one of them, and the recovery path would turn every back press
            // into a reload of the new origin until the error layer appears.
            // `clearHistory` keeps the current entry, so it only helps once a
            // page of the new origin has committed; see `onPageFinished`.
            clearHistoryAfterOriginSwitch = true
            // A fresh origin starts with a fresh recovery budget.
            recoveries = 0
        }
        if (!load("$activeOrigin/")) showBlocked()
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        dispatchResume()
        animateSplashTitle()
        // The system hides a floating toolbar while paused; on the way back the
        // selection may have gone stale, so probe before letting it show again.
        if (textSelectionMode != null) scheduleSelectionProbe()
    }

    override fun onPause() {
        handler.removeCallbacks(selectionWatch)
        webView.onPause()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) dispatchResume()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        // The manifest handles uiMode itself, so the Activity is not recreated
        // when the phone flips light/dark. Re-apply the base theme first: the
        // theme object caches the style it was created with, and WebView reads
        // isLightTheme from it to update `prefers-color-scheme`. Dispatching
        // the configuration below then reaches the WebView and refreshes the
        // page without a reload.
        setTheme(R.style.Theme_Hermit)
        super.onConfigurationChanged(newConfig)
        // A configuration change is the one moment the WebView can recompute
        // its page scale behind our back; note it if it still does.
        if (::webView.isInitialized) logPageScale(webView)
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        discardWebView()
        super.onDestroy()
    }

    private fun buildContent() {
        root = FrameLayout(this)
        // The page reports its --bg through setTheme. Until then match the
        // splash; either way a resize must never expose the dark window
        // background through the gap the keyboard animation creates.
        root.setBackgroundColor(getColor(R.color.hermit_splash_bg))
        setContentView(root)

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            // Edge-to-edge disables the window's own adjustResize. The WebView
            // keeps its full height and the page follows the keyboard itself.
            val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            lastInsets = bars
            if (imeAnimating) {
                // The dispatch that starts an insets animation already carries
                // its end state. Keep the page's layout where it is, remember
                // where the animation is heading, and let the frames translate
                // the dock; `onEnd` commits this height in one layout pass.
                imeTarget = keyboard
                handler.removeCallbacks(imeRecovery)
                handler.postDelayed(imeRecovery, IME_RECOVERY_MS)
            } else {
                applySettledIme(keyboard)
            }
            insets
        }
        ViewCompat.setWindowInsetsAnimationCallback(
            root,
            object : WindowInsetsAnimationCompat.Callback(
                WindowInsetsAnimationCompat.Callback.DISPATCH_MODE_STOP,
            ) {
                override fun onPrepare(animation: WindowInsetsAnimationCompat) {
                    if (animation.typeMask and WindowInsetsCompat.Type.ime() == 0) return
                    imeAnimating = true
                    imeBegan = false
                    imeClosing = false
                    imeTarget = imeBottom
                }

                override fun onStart(
                    animation: WindowInsetsAnimationCompat,
                    bounds: WindowInsetsAnimationCompat.BoundsCompat,
                ): WindowInsetsAnimationCompat.BoundsCompat {
                    // The direction is only known once the end-state dispatch
                    // has arrived, so the page is prepared on the first frame.
                    return bounds
                }

                override fun onProgress(
                    insets: WindowInsetsCompat,
                    runningAnimations: MutableList<WindowInsetsAnimationCompat>,
                ): WindowInsetsCompat {
                    val animation = runningAnimations.firstOrNull {
                        it.typeMask and WindowInsetsCompat.Type.ime() != 0
                    } ?: return insets
                    val fraction = animation.interpolatedFraction
                    if (!imeBegan) beginImeOnWeb(fraction)
                    applyImeFrame(fraction)
                    return insets
                }

                override fun onEnd(animation: WindowInsetsAnimationCompat) {
                    if (animation.typeMask and WindowInsetsCompat.Type.ime() == 0) return
                    handler.removeCallbacks(imeRecovery)
                    imeAnimating = false
                    imeBegan = false
                    imeClosing = false
                    // `imeTarget` is the end state dispatched at the start. The
                    // last progress frame can miss it by a few pixels, and the
                    // root insets may still report the old state here. Force:
                    // a cancelled animation can leave a transform behind even
                    // when the committed height matches the previous one.
                    applySettledIme(imeTarget, force = true)
                }
            },
        )
        createWebView()
        ViewCompat.requestApplyInsets(root)
        buildErrorLayer()
        buildSplash()
    }

    /**
     * Builds the WebView and wires its clients. The renderer is a separate
     * process that can die on its own (out of memory, usually on a long
     * transcript); when that happens the view itself is unusable, so the
     * recovery path replaces it with a fresh instance built here.
     */
    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView() {
        webView = HermitWebView(this)
        // Index 0 keeps the page under the splash and error layers that are
        // added later, and under the new ones after a renderer restart.
        root.addView(
            webView,
            0,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.mediaPlaybackRequiresUserGesture = true
        settings.setSupportMultipleWindows(false)
        // The page is the whole phone UI and its shell is pinned to the
        // viewport. A scaled page pushes the header and the bottom dock off
        // screen with no way back, so the WebView must not zoom at all.
        // `setSupportZoom` is the switch that owns the pinch gesture;
        // the built-in controls only add on-screen buttons on top of it.
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.userAgentString = settings.userAgentString + " HermitApp/$appVersion"

        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        // Match the splash paper while the remote page paints; black here is
        // what made the first launch look like a broken screen.
        webView.setBackgroundColor(getColor(R.color.hermit_splash_bg))
        webView.addJavascriptInterface(NativeBridge(), "HermitNative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean = navigate(request.url)

            @Deprecated("Kept for WebViews before API 24")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
                navigate(Uri.parse(url))

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (url == null || url == "about:blank") return
                // The error layer owns the screen until the user chooses retry
                // or another server; an automatic reload would fight it.
                if (errorLayer.visibility == View.VISIBLE) {
                    view.stopLoading()
                    return
                }
                if (!isTrusted(Uri.parse(url))) {
                    view.stopLoading()
                    recoverFromUntrusted()
                    return
                }
                rememberPage(url)
                endSelectionMode()
                errorLayer.visibility = View.GONE
                // The new document gets its own CSS variables from the bridge;
                // start its dedupe keys and animation state from scratch.
                lastWebInsets = ""
                webIme = -1f
                webImeOffset = 0f
                imeBegan = false
                view.evaluateJavascript(bridgeScript(), null)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                val committed = view.url ?: url
                if (committed == null || committed == "about:blank") {
                    applyInsetsToWeb()
                    applyImeToWeb()
                    return
                }
                if (!isTrusted(Uri.parse(committed))) return
                rememberPage(committed)
                if (clearHistoryAfterOriginSwitch) {
                    clearHistoryAfterOriginSwitch = false
                    view.clearHistory()
                }
                view.evaluateJavascript(bridgeScript(), null)
                applyInsetsToWeb()
                applyImeToWeb()
                // `pageReady` from the app's first paint dismisses this earlier;
                // this is the fallback for pages that never call the bridge.
                handler.postDelayed({ dismissSplash() }, 600)
                Log.i(TAG, "loaded ${redactUrl(committed)}")
                logPageScale(view)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                super.onReceivedError(view, request, error)
                if (!request.isForMainFrame) return
                if (error.errorCode == WebViewClient.ERROR_UNKNOWN) return
                dismissSplash()
                showError(error.description?.toString() ?: getString(R.string.web_load_failed))
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse,
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                if (!request.isForMainFrame) return
                // A 5xx means the server itself failed. Its body is usually a
                // stack trace rather than the app shell, so the web UI cannot
                // show a retry; keep one reachable from the native layer.
                if (errorResponse.statusCode < 500) return
                dismissSplash()
                showError(getString(R.string.web_load_failed))
            }

            /**
             * The page switches between sessions with `history.pushState`,
             * which does not start a navigation but does land here. Without
             * this, a renderer restart would reload the entry URL and drop
             * the user back to the session list.
             */
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                rememberPage(url)
            }

            /**
             * The renderer is a separate process. When it dies, Android kills
             * the whole app unless a client claims the crash by returning
             * true — which is exactly what turned a renderer OOM into a
             * silent app exit. The view that owned the dead renderer cannot
             * be reused, so the shell replaces it and reloads the last URL.
             */
            override fun onRenderProcessGone(
                view: WebView,
                detail: RenderProcessGoneDetail,
            ): Boolean {
                if (view !== webView) {
                    runCatching {
                        (view.parent as? ViewGroup)?.removeView(view)
                        view.destroy()
                    }
                    return true
                }
                // The browser process still knows the last committed URL even
                // though the renderer is gone; prefer it over `lastUrl`.
                rememberPage(view.url)
                Log.w(TAG, "renderer gone (crash=${detail.didCrash()})")
                handleRendererGone()
                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                if (BuildConfig.DEBUG) {
                    Log.i(TAG, "console: ${message.message()} @${message.sourceId()}:${message.lineNumber()}")
                }
                return true
            }

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: android.os.Message,
            ): Boolean = false

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: WebChromeClient.FileChooserParams,
            ): Boolean {
                // A document that is not the active origin must not reach the
                // device's files through this window.
                if (!isTrustedCurrentPage()) {
                    callback.onReceiveValue(null)
                    fileCallback = null
                    return false
                }
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val intent = params.createIntent()
                if (params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                }
                return try {
                    fileLauncher.launch(intent)
                    true
                } catch (error: Exception) {
                    Log.e(TAG, "file chooser failed", error)
                    fileCallback = null
                    false
                }
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String,
                callback: android.webkit.GeolocationPermissions.Callback,
            ) {
                callback.invoke(origin, false, false)
            }
        }

        // A download is never an in-app navigation, even when it lives on the
        // trusted origin; hand it to the system. A document outside the active
        // origin gets nothing.
        webView.setDownloadListener { url, _, _, _, _ ->
            if (!isTrustedCurrentPage()) {
                Log.w(TAG, "blocked download from untrusted page")
                return@setDownloadListener
            }
            val uri = Uri.parse(url)
            val scheme = uri.scheme?.lowercase()
            if (scheme == "http" || scheme == "https") openExternal(uri)
        }
    }

    /**
     * The system splash already shows the rounded tile at the screen center.
     * This layer takes over while the page loads and deliberately has no logo:
     * as the system splash fades out, only the name fades in, centered, so the
     * two screens never show the same logo twice.
     */
    private fun buildSplash() {
        val layer = FrameLayout(this).apply {
            setBackgroundColor(getColor(R.color.hermit_splash_bg))
        }
        val title = TextView(this).apply {
            text = getString(R.string.app_name)
            textSize = 22f
            setTextColor(Color.parseColor("#1d1d1b"))
            gravity = Gravity.CENTER
            alpha = 0f
            translationY = Ui.dp(this@MainActivity, 6).toFloat()
        }
        layer.addView(
            title,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER,
            ),
        )
        splashTitle = title
        splashLayer = layer
        root.addView(
            splashLayer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
    }

    /** Runs once, as soon as this window takes over from the system splash. */
    private fun animateSplashTitle() {
        if (splashTitleAnimated || splashDismissed) return
        val title = splashTitle ?: return
        splashTitleAnimated = true
        title.animate()
            .alpha(1f)
            .translationY(0f)
            .setDuration(200)
            .setInterpolator(DecelerateInterpolator())
            .start()
    }

    private fun dismissSplash() {
        if (splashDismissed || !::splashLayer.isInitialized) return
        splashDismissed = true
        splashLayer.animate()
            .alpha(0f)
            .setDuration(220)
            .withEndAction { splashLayer.visibility = View.GONE }
            .start()
    }

    private fun buildErrorLayer() {
        errorLayer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(getColor(R.color.hermit_bg))
            setPadding(Ui.dp(this@MainActivity, 32), Ui.dp(this@MainActivity, 32), Ui.dp(this@MainActivity, 32), Ui.dp(this@MainActivity, 32))
            visibility = View.GONE
        }
        errorText = TextView(this).apply {
            textSize = 15f
            setTextColor(getColor(R.color.hermit_text))
            gravity = Gravity.CENTER
        }
        errorLayer.addView(errorText)
        errorRetry = Button(this).apply {
            text = getString(R.string.web_retry)
            isAllCaps = false
            setTextColor(Color.BLACK)
            background = Ui.rounded(getColor(R.color.hermit_text), 12, this@MainActivity)
            stateListAnimator = null
            setOnClickListener {
                errorLayer.visibility = View.GONE
                if (lastUrl.isNotEmpty() && !load(lastUrl)) showBlocked()
            }
        }
        errorLayer.addView(
            errorRetry,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                Ui.dp(this@MainActivity, 48),
            ).apply { topMargin = Ui.dp(this@MainActivity, 24) },
        )
        errorConnect = Button(this).apply {
            text = getString(R.string.web_change_server)
            isAllCaps = false
            setTextColor(getColor(R.color.hermit_text))
            background = Ui.outlined(getColor(R.color.hermit_line), 12, this@MainActivity)
            stateListAnimator = null
            setOnClickListener {
                startActivity(Intent(this@MainActivity, ConnectActivity::class.java))
                finish()
            }
        }
        errorLayer.addView(
            errorConnect,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                Ui.dp(this@MainActivity, 48),
            ).apply { topMargin = Ui.dp(this@MainActivity, 10) },
        )
        root.addView(
            errorLayer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
    }

    private fun setupBack() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (errorLayer.visibility == View.VISIBLE) {
                        finish()
                        return
                    }
                    if (webView.canGoBack()) {
                        webView.goBack()
                        return
                    }
                    val now = System.currentTimeMillis()
                    if (now - lastBackAt < 2000) {
                        finish()
                    } else {
                        lastBackAt = now
                        Toast.makeText(
                            this@MainActivity,
                            getString(R.string.web_back_to_exit),
                            Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            },
        )
    }

    /**
     * Chromium starts the selection toolbar through the WebView itself, so the
     * hook has to live on the view; this activity only supervises it. The
     * one-argument startActionMode routes here through View's default path.
     */
    private inner class HermitWebView(context: Context) : WebView(context) {
        override fun startActionMode(callback: ActionMode.Callback, type: Int): ActionMode? {
            val mode = super.startActionMode(callback, type) ?: return null
            watchSelection(mode)
            return mode
        }
    }

    private fun watchSelection(mode: ActionMode) {
        handler.removeCallbacks(selectionWatch)
        textSelectionMode = mode
        selectionSawPage = false
        selectionMisses = 0
        scheduleSelectionProbe()
        Log.i(TAG, "text selection toolbar shown")
    }

    private fun scheduleSelectionProbe() {
        handler.removeCallbacks(selectionWatch)
        handler.postDelayed(selectionWatch, SELECTION_CHECK_MS)
    }

    /** Two probes in a row, so a handle drag or IME blink cannot end a live menu. */
    private fun missSelection(mode: ActionMode) {
        if (++selectionMisses < 2) {
            scheduleSelectionProbe()
            return
        }
        textSelectionMode = null
        selectionMisses = 0
        Log.i(TAG, "text selection toolbar finished with its selection")
        runCatching { mode.finish() }
    }

    /** A new document has its own selection; the old toolbar cannot apply. */
    private fun endSelectionMode() {
        handler.removeCallbacks(selectionWatch)
        val mode = textSelectionMode ?: return
        textSelectionMode = null
        selectionMisses = 0
        runCatching { mode.finish() }
    }

    /**
     * Loads only an origin this shell trusts. `lastUrl` is both the retry and
     * the renderer-recovery target, so it must never hold an address that a
     * redirect or an external Intent smuggled in.
     */
    private fun load(url: String): Boolean {
        if (!isTrusted(Uri.parse(url))) {
            Log.w(TAG, "blocked load: ${redactUrl(url)}")
            return false
        }
        lastUrl = url
        loadGeneration++
        webView.loadUrl(url)
        return true
    }

    /**
     * A navigation reached a page outside the active origin (a stale history
     * entry, a redirect, or an injected `javascript:` URL). Stop it and put the
     * last trusted page back once per load; after [MAX_RECOVERIES] failures the
     * error layer takes over instead of looping.
     */
    private fun recoverFromUntrusted() {
        if (isFinishing || isDestroyed) return
        if (recoveryGeneration == loadGeneration) return
        recoveryGeneration = loadGeneration
        recoveries++
        if (recoveries > MAX_RECOVERIES) {
            showBlocked()
            return
        }
        val target = lastUrl.ifEmpty { "$activeOrigin/" }
        handler.post {
            if (isFinishing || isDestroyed) return@post
            if (!load(target)) showBlocked()
        }
    }

    /** A page this shell refuses to load: say so instead of showing a blank view. */
    private fun showBlocked() {
        dismissSplash()
        showError(getString(R.string.web_load_blocked))
    }

    /**
     * Zoom is turned off in `createWebView`, but the page is a fixed shell: if
     * it is ever scaled anyway, the header and the bottom dock leave the
     * screen and the user has no gesture to bring them back. Record the value
     * and the moment so a report of it comes with evidence instead of a
     * screenshot to guess from.
     */
    private fun logPageScale(view: WebView) {
        view.evaluateJavascript("window.visualViewport ? window.visualViewport.scale : 1") { raw ->
            val scale = raw?.trim()?.toFloatOrNull() ?: return@evaluateJavascript
            if (scale < 0.99f || scale > 1.01f) {
                Log.w(TAG, "page scale $scale at ${redactUrl(lastUrl)}")
            }
        }
    }

    /**
     * Remembers the page the user is actually on. Session switches use
     * `history.pushState`, so `load()` alone would leave `lastUrl` at the
     * entry URL and a renderer restart would drop the phone back to the
     * session list. Untrusted and blank URLs are not recovery targets.
     */
    private fun rememberPage(url: String?) {
        if (url.isNullOrEmpty() || url == "about:blank") return
        if (!isTrusted(Uri.parse(url))) return
        lastUrl = url
    }

    private fun navigate(uri: Uri): Boolean {
        if (isTrusted(uri)) return false
        val scheme = uri.scheme?.lowercase()
        if (scheme == "http" || scheme == "https" || scheme == "mailto" || scheme == "tel") {
            openExternal(uri)
            return true
        }
        Log.w(TAG, "blocked navigation: ${redactUrl(uri.toString())}")
        return true
    }

    private fun isTrusted(uri: Uri): Boolean {
        if (activeOrigin.isEmpty()) return false
        return Origins.matches(activeOrigin, uri)
    }

    private fun openExternal(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (error: Exception) {
            Log.e(TAG, "openExternal failed: ${redactUrl(uri.toString())}", error)
        }
    }

    private fun openConnectAndFinish() {
        startActivity(Intent(this, ConnectActivity::class.java))
        finish()
    }

    private fun dispatchResume() {
        if (!::webView.isInitialized) return
        handler.postDelayed({
            webView.evaluateJavascript(
                "window.dispatchEvent(new Event('hermit:resume'))",
                null,
            )
        }, 220)
    }

    private fun showError(message: String) {
        errorText.text = message
        errorLayer.visibility = View.VISIBLE
    }

    /**
     * Rebuilds the page after its renderer died. The old WebView cannot host a
     * new renderer, so it is dropped first. A page whose renderer keeps dying
     * would just loop through reloads; once [RENDERER_RESTART_LIMIT] restarts
     * land inside [RENDERER_RESTART_WINDOW_MS], the error layer stays up and
     * the retry button drives the next attempt.
     */
    private fun handleRendererGone() {
        endSelectionMode()
        discardWebView()
        if (isFinishing || isDestroyed || !::root.isInitialized) return
        val now = SystemClock.elapsedRealtime()
        rendererRestarts.removeAll { now - it > RENDERER_RESTART_WINDOW_MS }
        val reload = rendererRestarts.size < RENDERER_RESTART_LIMIT
        rendererRestarts.add(now)
        createWebView()
        installBridgeFor(activeOrigin)
        if (reload && lastUrl.isNotEmpty()) {
            if (!load(lastUrl)) showBlocked()
        } else {
            // The splash sits above the error layer; a crash during the first
            // load must not leave the message hidden behind it.
            dismissSplash()
            showError(getString(R.string.web_renderer_crashed))
        }
    }

    /** Detaches and destroys the current WebView; a dead renderer leaves nothing to reuse. */
    private fun discardWebView() {
        handler.removeCallbacks(selectionWatch)
        textSelectionMode = null
        selectionSawPage = false
        selectionMisses = 0
        // Document-start scripts belong to one WebView instance; a fresh one
        // has to register them again.
        registeredOrigins.clear()
        if (!::webView.isInitialized) return
        runCatching {
            webView.removeJavascriptInterface("HermitNative")
            (webView.parent as? ViewGroup)?.removeView(webView)
            webView.stopLoading()
            webView.destroy()
        }
    }

    /**
     * Prepares the page for an IME animation on its first frame, when the
     * end-state dispatch has told us the direction.
     *
     * Opening keeps the committed layout and translates the layers up; the
     * commit at `onEnd` is the only reflow. Closing is the mirror image: the
     * smaller app-view height clips its children, so the target layout is
     * applied up front with a compensating offset that leaves both layers
     * exactly where they were, and the frames release that offset. The header
     * and the dock stay put through the switch because both writes land in the
     * same JS turn.
     *
     * The start offset is the *current* one rather than zero: an animation can
     * begin while the opposite one is still running, and the layers must pick
     * up from where they are.
     */
    private fun beginImeOnWeb(fraction: Float) {
        if (imeBegan) return
        imeBegan = true
        if (!::webView.isInitialized) return
        val density = resources.displayMetrics.density
        val lift = (imeTarget - imeBottom) / density
        val nav = lastInsets.bottom
        val safeStart = if (imeBottom > 0) 0 else nav
        val safeEnd = if (imeTarget > 0) 0 else nav
        val navTerm = (safeStart - safeEnd) / density
        val top = lastInsets.top / density
        val right = lastInsets.right / density
        val bottom = (if (imeTarget > 0) 0 else lastInsets.bottom) / density
        val left = lastInsets.left / density
        val imeCss = imeTarget / density
        if (imeTarget < imeBottom) {
            beginCloseOnWeb(lift, navTerm, fraction, imeCss, top, right, bottom, left)
        } else {
            // An interrupted open that is now closing still lands here: the
            // committed height is unchanged, and the measured target is the
            // current layout, so the frames release the draft offset to zero.
            beginOpenOnWeb(-lift + navTerm, fraction, imeCss, bottom)
        }
    }

    /** Close: apply the target layout now; frames release the compensation. */
    private fun beginCloseOnWeb(
        lift: Float,
        navTerm: Float,
        fraction: Float,
        imeCss: Float,
        top: Float,
        right: Float,
        bottom: Float,
        left: Float,
    ) {
        imeClosing = true
        imeLift = lift
        imeNavTerm = navTerm
        val offset = (lift - navTerm) * (1f - fraction)
        // The page is already at the target layout, so the commit bookkeeping
        // and the frame dedupe both reflect that state from here on.
        imeBottom = imeTarget
        webIme = imeCss
        lastWebInsets = formatPx(top) + "," + formatPx(right) + "," +
            formatPx(bottom) + "," + formatPx(left)
        webImeOffset = offset
        // The begin already paints the target layout at this offset.
        webImeFrameKey = imeFrameKey(offset, fraction)
        webView.evaluateJavascript(
            "window.__hermitImeBeginClose && window.__hermitImeBeginClose(" +
                formatPx(imeCss) + "," + formatPx(top) + "," + formatPx(right) + "," +
                formatPx(bottom) + "," + formatPx(left) + "," +
                formatPx(offset) + "," + formatPx(fraction) + ")",
            null,
        )
    }

    /** Open: capture the layers; frames interpolate from the current offset. */
    private fun beginOpenOnWeb(
        endOffset: Float,
        fraction: Float,
        imeCss: Float,
        bottom: Float,
    ) {
        imeStartOffset = webImeOffset
        imeEndOffset = endOffset
        // The page has not moved to the target yet; the first frame must reach
        // the bridge even when the shared offset happens to be unchanged.
        webImeFrameKey = ""
        webView.evaluateJavascript(
            "window.__hermitImeBegin && window.__hermitImeBegin(" +
                formatPx(imeCss) + "," + formatPx(bottom) + "," + formatPx(fraction) + ")",
            null,
        )
    }

    /**
     * Animation frame. Opening interpolates from the current offset to the
     * lifted end state; closing interpolates the compensation back to zero as
     * the keyboard leaves. The transcript and the standard docks move by this
     * one offset: the transcript's bottom padding is the dock's own height, so
     * the padding the commit removes is already accounted for here. The draft
     * page's own group uses the same fraction with its measured layout delta.
     */
    private fun applyImeFrame(fraction: Float) {
        if (!::webView.isInitialized || !imeBegan) return
        val offset = if (imeClosing) {
            (imeLift - imeNavTerm) * (1f - fraction)
        } else {
            imeStartOffset + (imeEndOffset - imeStartOffset) * fraction
        }
        val key = imeFrameKey(offset, fraction)
        if (key == webImeFrameKey) return
        webImeFrameKey = key
        webImeOffset = offset
        webView.evaluateJavascript(
            "window.__hermitImeFrame && window.__hermitImeFrame(" +
                formatPx(offset) + "," + formatPx(fraction) + ")",
            null,
        )
    }

    /**
     * Final state. The height and the safe-area inset are committed in one JS
     * turn, and the frame offsets are cleared in that same turn: splitting them
     * into two bridge calls can paint one frame where the viewport already
     * shrank but the composer is still translated.
     */
    private fun applySettledIme(px: Int, force: Boolean = false) {
        imeBottom = px
        imeTarget = px
        if (!::webView.isInitialized) return
        val density = resources.displayMetrics.density
        val imeCss = px / density
        val top = lastInsets.top / density
        val right = lastInsets.right / density
        val bottom = bottomInsetPx() / density
        val left = lastInsets.left / density
        val key = formatPx(top) + "," + formatPx(right) + "," + formatPx(bottom) + "," + formatPx(left)
        // Force even when the numbers are unchanged: a cancelled animation can
        // leave a frame offset on the page while the committed height is the
        // same as before.
        if (!force && imeCss == webIme && key == lastWebInsets) return
        webIme = imeCss
        lastWebInsets = key
        webImeOffset = 0f
        webImeFrameKey = ""
        webView.evaluateJavascript(
            "window.__hermitImeSettle && window.__hermitImeSettle(" +
                formatPx(imeCss) + "," + key + ")",
            null,
        )
    }

    private fun applyImeToWeb(force: Boolean = false) {
        if (!::webView.isInitialized) return
        if (!isTrustedCurrentPage()) return
        val css = imeBottom / resources.displayMetrics.density
        if (!force && css == webIme) return
        webIme = css
        webImeOffset = 0f
        webImeFrameKey = ""
        webView.evaluateJavascript(
            "window.__hermitImeEnd && window.__hermitImeEnd(" + formatPx(css) + ")",
            null,
        )
    }

    private fun applyInsetsToWeb() {
        if (!::webView.isInitialized) return
        if (!isTrustedCurrentPage()) return
        val density = resources.displayMetrics.density
        val top = (lastInsets.top / density).toFloat()
        val right = (lastInsets.right / density).toFloat()
        val bottom = (bottomInsetPx() / density).toFloat()
        val left = (lastInsets.left / density).toFloat()
        val key = formatPx(top) + "," + formatPx(right) + "," + formatPx(bottom) + "," + formatPx(left)
        if (key == lastWebInsets) return
        lastWebInsets = key
        val js = "window.__hermitApplyInsets && window.__hermitApplyInsets(" + key + ")"
        webView.evaluateJavascript(js, null)
    }

    /**
     * Paint behind the WebView with the page's own --bg. The WebView is
     * full-height, so anything it has not painted yet — the first frame after
     * a navigation, or the strip a keyboard animation exposes for a frame —
     * shows this colour instead of the dark window background.
     */
    private fun applyBackdrop(cssColor: String) {
        val color = parseCssColor(cssColor) ?: getColor(R.color.hermit_splash_bg)
        root.setBackgroundColor(color)
        webView.setBackgroundColor(color)
    }

    /** Accepts the hex and rgb()/rgba() forms a computed CSS colour can take. */
    private fun parseCssColor(value: String): Int? {
        val text = value.trim()
        if (text.isEmpty()) return null
        if (text.startsWith("#")) {
            return runCatching { Color.parseColor(text) }.getOrNull()
        }
        val match = Regex("""rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)""")
            .find(text) ?: return null
        val (r, g, b) = match.destructured
        return Color.rgb(r.toFloat().toInt(), g.toFloat().toInt(), b.toFloat().toInt())
    }

    /**
     * When the keyboard is up the page ends above it, so the home
     * indicator/navigation-bar padding would leave a useless gap under the
     * composer. The keyboard owns the bottom edge in that state.
     */
    private fun bottomInsetPx(): Int = if (imeBottom > 0) 0 else lastInsets.bottom

    private fun formatPx(value: Float) = String.format(Locale.US, "%.2f", value)
    private fun imeFrameKey(offset: Float, fraction: Float) =
        formatPx(offset) + "/" + formatPx(fraction)

    private fun installBridgeFor(origin: String) {
        if (!registeredOrigins.add(origin)) return
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            runCatching {
                WebViewCompat.addDocumentStartJavaScript(
                    webView,
                    bridgeScript(),
                    Collections.singleton(origin),
                )
            }.onFailure { Log.e(TAG, "document-start bridge failed", it) }
        } else {
            Log.w(TAG, "document-start scripts unsupported; using page-start fallback")
        }
    }

    private fun bridgeScript(): String {
        val density = resources.displayMetrics.density
        val top = lastInsets.top / density
        val right = lastInsets.right / density
        val bottom = bottomInsetPx() / density
        val left = lastInsets.left / density
        val ime = imeBottom / density
        return BRIDGE_JS
            .replace("__SECRET__", bridgeSecret)
            .replace("__VERSION__", appVersion)
            .replace("__INSET_TOP__", formatPx(top))
            .replace("__INSET_RIGHT__", formatPx(right))
            .replace("__INSET_BOTTOM__", formatPx(bottom))
            .replace("__INSET_LEFT__", formatPx(left))
            .replace("__IME__", formatPx(ime))
    }

    private fun handleCall(id: String, method: String, payload: JSONObject) {
        if (!isTrustedCurrentPage()) {
            resolve(id, false, "page is not the active Hermit origin")
            return
        }
        when (method) {
            "loadToken" -> {
                val origin = payload.optString("origin", activeOrigin)
                if (origin != activeOrigin) {
                    resolve(id, false, "origin mismatch")
                    return
                }
                val token = SecureStore.loadToken(origin)
                resolve(id, true, if (token == null) "null" else JSONObject.quote(token))
            }
            "saveToken" -> {
                val origin = payload.optString("origin", activeOrigin)
                val token = payload.optString("token", "")
                if (origin != activeOrigin || token.isEmpty()) {
                    resolve(id, false, "origin mismatch or empty token")
                    return
                }
                val saved = SecureStore.saveToken(origin, token)
                resolve(id, saved, if (saved) "true" else "keystore unavailable")
            }
            "clearToken" -> {
                SecureStore.clearToken(payload.optString("origin", activeOrigin))
                resolve(id, true, "null")
            }
            "listServers" -> resolve(id, true, SecureStore.serversJson())
            "setActiveServer" -> {
                val ok = SecureStore.setActive(payload.optString("origin", ""))
                resolve(id, ok, if (ok) "true" else "false")
            }
            "removeServer" -> {
                SecureStore.remove(payload.optString("origin", ""))
                resolve(id, true, "null")
            }
            "openConnect" -> {
                startActivity(Intent(this, ConnectActivity::class.java))
                resolve(id, true, "null")
            }
            "openExternal" -> {
                val uri = Uri.parse(payload.optString("url", ""))
                val scheme = uri.scheme?.lowercase()
                if (scheme == "http" || scheme == "https" || scheme == "mailto" || scheme == "tel") {
                    openExternal(uri)
                    resolve(id, true, "null")
                } else {
                    resolve(id, false, "unsupported scheme")
                }
            }
            "scanPairingCode" -> {
                pendingScanId = id
                scannerLauncher.launch(Intent(this, ScannerActivity::class.java))
            }
            "setTheme" -> {
                Ui.setSystemBarIcons(window, payload.optBoolean("dark", false))
                applyBackdrop(payload.optString("background", ""))
                resolve(id, true, "null")
            }
            "pageReady" -> {
                dismissSplash()
                resolve(id, true, "null")
            }
            "ping" -> resolve(id, true, JSONObject().put("ok", true).toString())
            else -> resolve(id, false, "unknown method: $method")
        }
    }

    private fun isTrustedCurrentPage(): Boolean {
        val current = webView.url?.takeIf { it != "about:blank" } ?: return false
        return isTrusted(Uri.parse(current))
    }

    private fun resolve(id: String, ok: Boolean, payload: String) {
        if (!::webView.isInitialized) return
        val escapedId = JSONObject.quote(id)
        val escapedValue = JSONObject.quote(payload)
        webView.post {
            webView.evaluateJavascript(
                "window.__hermitBridgeResolve && window.__hermitBridgeResolve(" +
                    "$escapedId, $ok, $escapedValue)",
                null,
            )
        }
    }

    private inner class NativeBridge {
        @JavascriptInterface
        fun call(secret: String, id: String, method: String, payload: String) {
            if (secret != bridgeSecret) return
            val data = runCatching { JSONObject(payload.ifBlank { "{}" }) }.getOrElse { JSONObject() }
            handler.post { handleCall(id, method, data) }
        }
    }

    companion object {
        private const val TAG = "HermitWeb"
        /** A request from our connect screen to re-read the active profile. */
        const val EXTRA_RELOAD = "reload"

        /** Once this many untrusted navigations recover, the error layer wins. */
        private const val MAX_RECOVERIES = 3

        /** Keeps `token`, pairing code and secret out of logcat. */
        private fun redactUrl(url: String?): String? =
            url?.replace(Regex("([?&](?:token|code|k)=)[^&#]*"), "$1***")

        /** How often an open selection toolbar is re-checked while its mode lives. */
        private const val SELECTION_CHECK_MS = 400L

        /**
         * A cancelled IME animation can skip `onEnd`, which would leave the
         * page frozen at the last frame. The settled dispatch re-arms this
         * timer, so the page recovers well after a normal animation (~420ms).
         */
        private const val IME_RECOVERY_MS = 1200L

        /**
         * Renderer restarts inside this window are counted. Reloading cannot
         * fix a page that dies twice in a minute, and an endless rebuild loop
         * would keep the app at full memory while showing nothing.
         */
        private const val RENDERER_RESTART_WINDOW_MS = 60_000L
        private const val RENDERER_RESTART_LIMIT = 2

        /**
         * 1 = the page selection is on screen; 0 = an input owns the toolbar;
         * 2 = the page selection is gone. Both axes matter: the phone shell
         * keeps its four tabs on one horizontal track, so a selection that
         * slid to another tab is still connected and still has a vertical rect.
         */
        private const val SELECTION_STATE_JS = """
(function () {
  var sel = window.getSelection();
  if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
    var node = sel.anchorNode;
    if (!node || !node.isConnected) return 2;
    var rects = sel.getRangeAt(0).getClientRects();
    var w = window.innerWidth, h = window.innerHeight;
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < h &&
          r.right > 0 && r.left < w) return 1;
    }
    return 2;
  }
  var el = document.activeElement;
  var editable = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  return editable ? 0 : 2;
})()
"""

        private const val BRIDGE_JS = """
(function () {
  if (window.top !== window) return;
  if (window.__hermitBridgeInstalled) return;
  var pending = {};
  var nextId = 0;
  window.__hermitBridgeResolve = function (id, ok, payload) {
    var item = pending[id];
    if (!item) return;
    delete pending[id];
    try {
      if (ok) item.resolve(payload == null ? null : JSON.parse(payload));
      else item.reject(new Error(payload == null ? 'native bridge error' : String(payload)));
    } catch (error) {
      item.reject(error);
    }
  };
  function call(method, payload) {
    return new Promise(function (resolve, reject) {
      var id = String(++nextId);
      pending[id] = { resolve: resolve, reject: reject };
      try {
        HermitNative.call('__SECRET__', id, method, JSON.stringify(payload === undefined ? {} : payload));
      } catch (error) {
        delete pending[id];
        reject(error);
      }
    });
  }
  function applyInsets(top, right, bottom, left) {
    var root = document.documentElement;
    if (!root) {
      window.__hermitPendingInsets = [top, right, bottom, left];
      return;
    }
    var style = root.style;
    style.setProperty('--hermit-inset-top', top + 'px');
    style.setProperty('--hermit-inset-right', right + 'px');
    style.setProperty('--hermit-inset-bottom', bottom + 'px');
    style.setProperty('--hermit-inset-left', left + 'px');
  }
  window.__hermitApplyInsets = applyInsets;
  /*
   * The keyboard animation is a transform only. Opening changes `--hermit-ime`
   * once, at the end; closing commits the target layout on the first frame and
   * starts the layers at a compensating offset, because the app-view height
   * clips anything translated below it. The frames then release that offset.
   *
   * Two groups move by the same offset:
   * - content: a transcript that is already pinned to its end. It has to travel
   *   with the composer, otherwise the last messages stay put and only jump
   *   when the layout changes.
   * - dock: the composer and the tab bar. Their padding loses the safe-area
   *   inset while the keyboard is visible, and the transcript's bottom padding
   *   is the dock's own height, so both shrink by that inset at the commit; one
   *   offset keeps the two locked together.
   *
   * A transcript that is not at its end is left alone: the viewport change
   * does not move what the reader is looking at, and translating it would make
   * it jump.
   */
  var imeContent = [];
  var imeDocks = [];
  /*
   * The new-chat (draft) page is a third group. Its brand row sits inside a
   * non-scrolling `.messages` and its composer follows in normal flow below;
   * the CSS keeps the row at a share of the visible height, clamped above the
   * composer. Their travel is therefore the layout difference, not the
   * keyboard height, so measure that difference here instead of copying the
   * formula. Both elements use their measured delta, and the draft composer
   * leaves the dock group below (the standard offset would move it twice).
   *
   * The group interpolates with the keyboard fraction. Opening keeps the
   * committed layout and ends at the measured target; the settle commits that
   * target and clears the transform in the same turn. Closing commits the
   * target layout first, so the group starts at the offset that keeps the
   * current pixels and releases it. The start is the current offset, not
   * zero: an animation can reverse mid-flight.
   */
  var imeDraft = [];
  var imeDraftActive = false;
  function imeDraftParts() {
    var pane = document.querySelector('.mobile-chat-page .chat-pane-inner.draft');
    if (!pane) return null;
    var content = null;
    var dock = null;
    var children = pane.children;
    for (var i = 0; i < children.length; i++) {
      if (!content && children[i].classList.contains('messages')) content = children[i];
      else if (!dock && children[i].classList.contains('chat-bottom')) dock = children[i];
    }
    if (!content || !dock) return null;
    return { pane: pane, content: content, dock: dock, anchor: content.firstElementChild };
  }
  function imeDraftValue(list, element) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].el === element) return list[i].value || 0;
    }
    return 0;
  }
  function imeDraftMeasureVars(parts) {
    // The layout formula reads these two; App's ResizeObserver writes them on
    // the pane's inline style, so a root-level value would be shadowed.
    parts.pane.style.setProperty('--chat-pane-height', parts.pane.clientHeight + 'px');
    parts.pane.style.setProperty('--chat-dock-height', parts.dock.offsetHeight + 'px');
  }
  function imeRestoreVar(style, name, value) {
    if (value) style.setProperty(name, value);
    else style.removeProperty(name);
  }
  function imeDraftTargetVars(parts, imeCss, bottom) {
    // The formula's inputs live on the root (view height) and on the pane
    // (the two measured heights). Shift them to the target by the same deltas
    // the commit will apply, without moving the root: a root change would
    // relayout the whole page on the animation's first frame.
    var root = document.documentElement;
    var shell = document.querySelector('.mobile-shell');
    if (!shell) return null;
    var currentIme = parseFloat(root.style.getPropertyValue('--hermit-ime')) || 0;
    var currentBottom = parseFloat(root.style.getPropertyValue('--hermit-inset-bottom')) || 0;
    return {
      view: shell.clientHeight + currentIme - imeCss,
      pane: parts.pane.clientHeight + currentIme - imeCss,
      dock: parts.dock.offsetHeight + bottom - currentBottom,
    };
  }
  function imeDraftSaveMessageVars(messages) {
    return {
      view: messages.style.getPropertyValue('--app-view-height'),
      pane: messages.style.getPropertyValue('--chat-pane-height'),
      dock: messages.style.getPropertyValue('--chat-dock-height'),
    };
  }
  function imeDraftRestoreMessageVars(messages, saved) {
    imeRestoreVar(messages.style, '--app-view-height', saved.view);
    imeRestoreVar(messages.style, '--chat-pane-height', saved.pane);
    imeRestoreVar(messages.style, '--chat-dock-height', saved.dock);
  }
  function imeDraftClearList(list) {
    for (var i = 0; i < list.length; i++) {
      list[i].el.style.transform = '';
      list[i].el.style.willChange = '';
    }
  }
  function setImeDraftFrame(fraction) {
    if (typeof fraction !== 'number' || fraction !== fraction) return;
    var progress = fraction < 0 ? 0 : fraction > 1 ? 1 : fraction;
    for (var i = 0; i < imeDraft.length; i++) {
      var entry = imeDraft[i];
      var px = entry.from + (entry.to - entry.from) * progress;
      entry.value = px;
      entry.el.style.transform = px ? 'translate3d(0,' + px + 'px,0)' : '';
      entry.el.style.willChange = px ? 'transform' : '';
    }
  }
  function clearImeDraft() {
    imeDraftClearList(imeDraft);
    imeDraft = [];
    imeDraftActive = false;
  }
  function imeDockList() {
    var found = document.querySelectorAll('.chat-bottom, .mobile-tabbar, .composer');
    var docks = [];
    for (var i = 0; i < found.length; i++) {
      var element = found[i];
      var parent = element.parentElement;
      if (parent && parent.closest('.chat-bottom, .mobile-tabbar, .composer')) continue;
      // The draft group owns the draft composer's travel while it is active.
      if (imeDraftActive && element.closest('.chat-pane-inner.draft')) continue;
      docks.push(element);
    }
    return docks;
  }
  function imeContentList() {
    var found = document.querySelectorAll('.mobile-page .messages');
    var content = [];
    for (var i = 0; i < found.length; i++) {
      var element = found[i];
      if (element.scrollHeight - element.clientHeight <= 1) continue;
      if (element.scrollHeight - element.scrollTop - element.clientHeight > 2) continue;
      content.push(element);
    }
    return content;
  }
  function setImeOffset(list, px) {
    var value = px ? 'translate3d(0,' + px + 'px,0)' : '';
    for (var i = 0; i < list.length; i++) {
      list[i].style.transform = value;
      list[i].style.willChange = px ? 'transform' : '';
    }
  }
  function clearImeFrame() {
    setImeOffset(imeContent, 0);
    setImeOffset(imeDocks, 0);
    imeContent = [];
    clearImeDraft();
  }
  function applyIme(px) {
    var root = document.documentElement;
    if (!root) {
      window.__hermitPendingIme = px;
      return;
    }
    root.style.setProperty('--hermit-ime', px + 'px');
    var parts = imeDraftParts();
    if (parts) imeDraftMeasureVars(parts);
    clearImeFrame();
    imeDocks = imeDockList();
  }
  window.__hermitApplyIme = applyIme;
  function beginIme(imeCss, bottom, fraction) {
    if (!document.documentElement) return;
    imeContent = imeContentList();
    var parts = imeDraftParts();
    var previous = imeDraft;
    if (!parts) {
      clearImeDraft();
      imeDocks = imeDockList();
      return;
    }
    var fromContent = imeDraftValue(previous, parts.content);
    var fromDock = imeDraftValue(previous, parts.dock);
    var restContent = parts.anchor ? parts.anchor.offsetTop : 0;
    var restDock = parts.dock.offsetTop;
    var targetContent = 0;
    var targetDock = 0;
    var measured = false;
    var targetVars = imeDraftTargetVars(parts, imeCss, bottom);
    if (targetVars) {
      var savedVars = imeDraftSaveMessageVars(parts.content);
      try {
        // Overriding the inputs on the messages keeps the CSS formula in
        // charge; only this pane lays out, not the page behind it.
        parts.content.style.setProperty('--app-view-height', targetVars.view + 'px');
        parts.content.style.setProperty('--chat-pane-height', targetVars.pane + 'px');
        parts.content.style.setProperty('--chat-dock-height', targetVars.dock + 'px');
        targetContent = parts.anchor ? parts.anchor.offsetTop : 0;
        targetDock = parts.dock.offsetTop;
        measured = true;
      } catch (error) {
        measured = false;
      } finally {
        imeDraftRestoreMessageVars(parts.content, savedVars);
      }
    }
    imeDraft = [];
    imeDraftActive = false;
    if (!measured) {
      // Fall back to the standard dock group rather than leave a stale shift.
      imeDraftClearList(previous);
      imeDocks = imeDockList();
      return;
    }
    if (parts.anchor) {
      imeDraft.push({
        el: parts.content,
        from: fromContent,
        to: targetContent - restContent,
        value: fromContent,
      });
    }
    imeDraft.push({
      el: parts.dock,
      from: fromDock,
      to: targetDock - restDock,
      value: fromDock,
    });
    imeDraftActive = true;
    imeDocks = imeDockList();
    setImeDraftFrame(fraction);
  }
  /*
   * Closing: the shell clips children to the app-view height, so the target
   * layout is applied now, the pinned transcript is re-anchored to its new
   * end, and the layers start at the offset that keeps them visually where
   * they were. Everything lands in one turn, so no frame shows the switch.
   */
  function beginCloseIme(px, top, right, bottom, left, offset, fraction) {
    if (!document.documentElement) {
      window.__hermitPendingClose = [px, top, right, bottom, left, offset, fraction];
      return;
    }
    var pinned = imeContentList();
    var parts = imeDraftParts();
    var previous = imeDraft;
    var fromContent = 0;
    var fromDock = 0;
    var restContent = 0;
    var restDock = 0;
    if (parts) {
      fromContent = imeDraftValue(previous, parts.content);
      fromDock = imeDraftValue(previous, parts.dock);
      restContent = parts.anchor ? parts.anchor.offsetTop : 0;
      restDock = parts.dock.offsetTop;
    }
    // Drop the old transform before reading the target layout; the offsets
    // below put the current pixels back.
    imeDraftClearList(previous);
    applyInsets(top, right, bottom, left);
    document.documentElement.style.setProperty('--hermit-ime', px + 'px');
    for (var i = 0; i < pinned.length; i++) {
      pinned[i].scrollTop = pinned[i].scrollHeight - pinned[i].clientHeight;
    }
    imeDraft = [];
    imeDraftActive = false;
    if (parts) {
      try {
        imeDraftMeasureVars(parts);
        var targetContent = parts.anchor ? parts.anchor.offsetTop : 0;
        var targetDock = parts.dock.offsetTop;
        if (parts.anchor) {
          imeDraft.push({
            el: parts.content,
            from: fromContent - (targetContent - restContent),
            to: 0,
            value: 0,
          });
        }
        imeDraft.push({
          el: parts.dock,
          from: fromDock - (targetDock - restDock),
          to: 0,
          value: 0,
        });
        imeDraftActive = true;
      } catch (error) {
        imeDraft = [];
        imeDraftActive = false;
      }
    }
    imeContent = pinned;
    imeDocks = imeDockList();
    setImeOffset(imeContent, offset);
    setImeOffset(imeDocks, offset);
    setImeDraftFrame(fraction);
  }
  function frameIme(offset, fraction) {
    setImeOffset(imeContent, offset);
    setImeOffset(imeDocks, offset);
    setImeDraftFrame(fraction);
  }
  function settleIme(px, top, right, bottom, left) {
    // A close that could not reach the DOM yet is superseded by the settle.
    if (window.__hermitPendingClose) delete window.__hermitPendingClose;
    if (!document.documentElement) {
      window.__hermitPendingIme = px;
      window.__hermitPendingInsets = [top, right, bottom, left];
      return;
    }
    // One JS turn: the viewport change and the cleared offsets are painted
    // together, so no frame can show the composer between the two states.
    applyInsets(top, right, bottom, left);
    applyIme(px);
  }
  window.__hermitImeBegin = beginIme;
  window.__hermitImeBeginClose = beginCloseIme;
  window.__hermitImeFrame = frameIme;
  window.__hermitImeSettle = settleIme;
  window.__hermitImeEnd = applyIme;
  function applyInitialInsets() {
    applyInsets(__INSET_TOP__, __INSET_RIGHT__, __INSET_BOTTOM__, __INSET_LEFT__);
    applyIme(__IME__);
    var pending = window.__hermitPendingInsets;
    if (pending) {
      delete window.__hermitPendingInsets;
      applyInsets(pending[0], pending[1], pending[2], pending[3]);
    }
    var pendingIme = window.__hermitPendingIme;
    if (pendingIme !== undefined) {
      delete window.__hermitPendingIme;
      applyIme(pendingIme);
    }
    var pendingClose = window.__hermitPendingClose;
    if (pendingClose) {
      delete window.__hermitPendingClose;
      beginCloseIme(
        pendingClose[0], pendingClose[1], pendingClose[2],
        pendingClose[3], pendingClose[4], pendingClose[5], pendingClose[6],
      );
    }
    var pendingViewport = window.__hermitPendingViewport;
    if (pendingViewport !== undefined) {
      delete window.__hermitPendingViewport;
      applyViewportHeight(pendingViewport);
    }
  }
  window.hermitMobile = {
    bridgeVersion: 1,
    platform: 'android',
    appVersion: '__VERSION__',
    loadToken: function (origin) { return call('loadToken', { origin: origin }); },
    saveToken: function (origin, token) { return call('saveToken', { origin: origin, token: token }); },
    clearToken: function (origin) { return call('clearToken', { origin: origin }); },
    listServers: function () { return call('listServers', {}); },
    setActiveServer: function (origin) { return call('setActiveServer', { origin: origin }); },
    removeServer: function (origin) { return call('removeServer', { origin: origin }); },
    openConnect: function () { return call('openConnect', {}); },
    openExternal: function (url) { return call('openExternal', { url: url }); },
    scanPairingCode: function () { return call('scanPairingCode', {}); },
    setTheme: function (dark, background) { return call('setTheme', { dark: !!dark, background: background || '' }); },
    pageReady: function () { return call('pageReady', {}); },
    onResume: function (listener) {
      window.addEventListener('hermit:resume', listener);
      return function () { window.removeEventListener('hermit:resume', listener); };
    },
    ping: function () { return call('ping', {}); }
  };
  window.__hermitBridgeInstalled = true;
  if (document.documentElement) applyInitialInsets();
  else document.addEventListener('DOMContentLoaded', applyInitialInsets, { once: true });
})();
"""
    }
}
