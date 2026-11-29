# Keep the JavaScript bridge entry points: WebView looks them up by name at runtime.
-keepclassmembers class dev.hermitai.hermit.MainActivity$NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
