import UIKit
import UniformTypeIdentifiers
import WebKit

/** Debug logs must not carry `?token=`, a pairing code or its secret. */
private func redactedURL(_ url: URL?) -> String {
    guard let raw = url?.absoluteString else { return "nil" }
    return raw.replacingOccurrences(
        of: #"([?&](token|code|k)=)[^&#]*"#,
        with: "$1***",
        options: .regularExpression
    )
}

/**
 The remote UI lives on the server. This controller adds the few things a
 browser cannot do — Keychain token restore, camera pairing, resume, file
 picking, external links and system-bar insets — and stays out of the rest.
 */
final class WebViewController: UIViewController {
    private let router: AppRouter
    private let origin: String
    private let initialURL: URL
    /// Cross-frame guard: only the injected main-frame script knows this value.
    private let bridgeSecret = UUID().uuidString

    private var webView: WKWebView!
    private var splashView: UIView?
    private var splashTitle: UILabel?
    private var splashTitleAnimated = false
    private var splashDismissed = false
    private var errorView: UIView?
    private var errorLabel: UILabel?
    private var pendingScanId: String?
    private var filePicker: FilePicker?
    private var darkStatusBar = false
    private var hasLoaded = false
    private let messageHandler = WeakScriptMessageHandler()

    private var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
    }

    init(router: AppRouter, origin: String, initialURL: URL) {
        self.router = router
        // Canonical origin: no default port, so it matches `location.origin`.
        self.origin = Origins.normalizeOrigin(origin) ?? origin
        self.initialURL = initialURL
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        darkStatusBar ? .lightContent : .darkContent
    }

    deinit {
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "hermitBridge")
        NotificationCenter.default.removeObserver(self)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Ui.paper
        configureWebView()
        buildErrorLayer()
        buildSplash()
        load(initialURL)

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(appDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        // A page that never finishes must not leave the splash up forever.
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
            self?.dismissSplash()
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        applyInsets()
        animateSplashTitle()
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        applyInsets()
    }

    // MARK: - WebView

    private func configureWebView() {
        let userContent = WKUserContentController()
        userContent.addUserScript(
            WKUserScript(
                source: bridgeJS(),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        userContent.add(messageHandler, name: "hermitBridge")
        messageHandler.target = self

        let configuration = WKWebViewConfiguration()
        configuration.userContentController = userContent
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.applicationNameForUserAgent = "HermitApp/\(appVersion)"

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        // The page is the whole phone UI and its shell is pinned to the
        // viewport. A scaled page pushes the header and the bottom dock off
        // screen with no way back, so the WebView must not zoom at all.
        // The viewport meta alone does not hold on iOS 10+.
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        webView.scrollView.minimumZoomScale = 1
        webView.scrollView.maximumZoomScale = 1
        webView.backgroundColor = Ui.paper
        webView.scrollView.backgroundColor = Ui.paper
        webView.isOpaque = true
        #if DEBUG
            if #available(iOS 16.4, *) {
                webView.isInspectable = true
            }
        #endif
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        self.webView = webView
    }

    private func load(_ url: URL) {
        webView.load(URLRequest(url: url))
    }

    private func isTrusted(_ url: URL) -> Bool {
        guard let originURL = URL(string: origin),
              let scheme = url.scheme?.lowercased(),
              scheme == originURL.scheme?.lowercased(),
              let host = url.host?.lowercased(),
              host == originURL.host?.lowercased() else { return false }
        let port = url.port ?? (scheme == "http" ? 80 : 443)
        let originPort = originURL.port
            ?? (originURL.scheme?.lowercased() == "http" ? 80 : 443)
        return port == originPort
    }

    private func isTrusted(_ securityOrigin: WKSecurityOrigin) -> Bool {
        guard let originURL = URL(string: origin),
              let scheme = originURL.scheme?.lowercased(),
              securityOrigin.`protocol`.lowercased() == scheme,
              let host = originURL.host,
              hostKey(securityOrigin.host) == hostKey(host) else {
            return false
        }
        // WebKit reports port 0 for a default-port origin (e.g. https://host/),
        // so a zero is the default port rather than a mismatch.
        let originPort = originURL.port ?? (scheme == "http" ? 80 : 443)
        let port = securityOrigin.port
        return port == originPort || (port == 0 && originURL.port == nil)
    }

    /// `WKSecurityOrigin.host` keeps IPv6 brackets while `URL.host` drops
    /// them; compare the address without brackets either way.
    private func hostKey(_ host: String) -> String {
        var value = host.lowercased()
        if value.hasPrefix("["), value.hasSuffix("]") {
            value.removeFirst()
            value.removeLast()
        }
        return value
    }

    private func openExternally(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(),
              ["http", "https", "mailto", "tel"].contains(scheme) else { return }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    // MARK: - Insets

    private func applyInsets() {
        guard hasLoaded, let webView, let current = webView.url, isTrusted(current) else { return }
        let insets = view.safeAreaInsets
        let js = "window.__hermitApplyInsets && window.__hermitApplyInsets("
            + "\(px(insets.top)), \(px(insets.right)), \(px(insets.bottom)), \(px(insets.left)))"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func px(_ value: CGFloat) -> String {
        String(format: "%.2f", locale: Locale(identifier: "en_US_POSIX"), Double(value))
    }

    // MARK: - Splash and error layer

    /**
     The launch screen centers LaunchLogo on the screen. This layer takes over
     while the page loads and deliberately has no logo: as the launch screen
     fades away, only the name fades in, centered, so the logo is never shown
     twice.
     */
    private func buildSplash() {
        let container = UIView()
        container.backgroundColor = Ui.paper
        container.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(container)

        let title = Ui.label(
            Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "Hermit",
            size: 22,
            color: Ui.ink
        )
        title.alpha = 0
        title.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(title)

        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: view.topAnchor),
            container.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            container.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            container.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            title.centerXAnchor.constraint(equalTo: container.centerXAnchor),
            title.centerYAnchor.constraint(equalTo: container.centerYAnchor),
        ])
        splashView = container
        splashTitle = title
    }

    /** Runs once, as soon as this window takes over from the launch screen. */
    private func animateSplashTitle() {
        guard !splashTitleAnimated, !splashDismissed, let title = splashTitle else { return }
        splashTitleAnimated = true
        title.transform = CGAffineTransform(translationX: 0, y: 6)
        UIView.animate(
            withDuration: 0.2,
            delay: 0,
            options: [.curveEaseOut, .beginFromCurrentState],
            animations: {
                title.alpha = 1
                title.transform = .identity
            }
        )
    }

    private func dismissSplash() {
        guard !splashDismissed, let splash = splashView else { return }
        splashDismissed = true
        UIView.animate(withDuration: 0.22, animations: {
            splash.alpha = 0
        }, completion: { _ in
            splash.removeFromSuperview()
        })
    }

    private func buildErrorLayer() {
        let layer = UIView()
        layer.backgroundColor = Ui.bg
        layer.isHidden = true
        layer.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(layer)

        let label = Ui.label("", size: 15, color: Ui.text)
        label.textAlignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        layer.addSubview(label)

        let retry = Ui.filledButton(NSLocalizedString("web.retry", comment: "Retry loading the page"))
        retry.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)
        retry.translatesAutoresizingMaskIntoConstraints = false
        layer.addSubview(retry)

        let changeServer = Ui.outlinedButton(NSLocalizedString("web.change_server", comment: "Open the connect screen"))
        changeServer.addTarget(self, action: #selector(changeServerTapped), for: .touchUpInside)
        changeServer.translatesAutoresizingMaskIntoConstraints = false
        layer.addSubview(changeServer)

        NSLayoutConstraint.activate([
            layer.topAnchor.constraint(equalTo: view.topAnchor),
            layer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            layer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            layer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            label.leadingAnchor.constraint(equalTo: layer.leadingAnchor, constant: 32),
            label.trailingAnchor.constraint(equalTo: layer.trailingAnchor, constant: -32),
            label.centerYAnchor.constraint(equalTo: layer.centerYAnchor, constant: -60),
            retry.topAnchor.constraint(equalTo: label.bottomAnchor, constant: 24),
            retry.leadingAnchor.constraint(equalTo: layer.leadingAnchor, constant: 32),
            retry.trailingAnchor.constraint(equalTo: layer.trailingAnchor, constant: -32),
            changeServer.topAnchor.constraint(equalTo: retry.bottomAnchor, constant: 10),
            changeServer.leadingAnchor.constraint(equalTo: layer.leadingAnchor, constant: 32),
            changeServer.trailingAnchor.constraint(equalTo: layer.trailingAnchor, constant: -32),
        ])
        errorView = layer
        errorLabel = label
    }

    private func showError(_ message: String) {
        errorLabel?.text = message
        errorView?.isHidden = false
    }

    @objc private func retryTapped() {
        errorView?.isHidden = true
        load(initialURL)
    }

    @objc private func changeServerTapped() {
        router.showConnect(from: self)
    }

    @objc private func appDidBecomeActive() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) { [weak self] in
            self?.webView.evaluateJavaScript(
                "window.dispatchEvent(new Event('hermit:resume'))",
                completionHandler: nil
            )
        }
    }

    private func errorMessage(for error: Error) -> String {
        let ns = error as NSError
        guard ns.domain == NSURLErrorDomain else { return ns.localizedDescription }
        switch ns.code {
        case NSURLErrorNotConnectedToInternet, NSURLErrorNetworkConnectionLost:
            return NSLocalizedString("errors.network_unavailable", comment: "WebView load failed: no network")
        case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed:
            return NSLocalizedString("errors.host_not_found", comment: "WebView load failed: host not found")
        case NSURLErrorTimedOut:
            return NSLocalizedString("errors.timed_out", comment: "WebView load failed: timeout")
        case NSURLErrorCannotConnectToHost:
            return NSLocalizedString("errors.cannot_connect", comment: "WebView load failed: cannot connect")
        case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted,
             NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateNotYetValid:
            return String(format: NSLocalizedString("errors.tls_failed", comment: "WebView TLS failure"), ns.localizedDescription)
        case NSURLErrorAppTransportSecurityRequiresSecureConnection:
            return NSLocalizedString("errors.https_only", comment: "App Transport Security blocked the URL")
        default:
            return ns.localizedDescription
        }
    }

    // MARK: - Bridge

    private func handle(id: String, method: String, payload: [String: Any]) {
        let store = SecureStore.shared
        switch method {
        case "loadToken":
            let requested = payload["origin"] as? String ?? origin
            guard requested == origin else {
                // Error payloads are plain text; only successful values are
                // JSON-encoded, matching the Android shell's contract.
                resolve(id, ok: false, payload: "origin mismatch")
                return
            }
            if let token = store.loadToken(requested) {
                resolve(id, ok: true, payload: quote(token))
            } else {
                resolve(id, ok: true, payload: "null")
            }

        case "saveToken":
            let requested = payload["origin"] as? String ?? origin
            let token = payload["token"] as? String ?? ""
            guard requested == origin, !token.isEmpty else {
                resolve(id, ok: false, payload: "origin mismatch or empty token")
                return
            }
            let saved = store.saveToken(token, for: requested)
            if saved {
                store.upsert(origin: requested, label: nil, paired: true, makeActive: false)
            }
            resolve(id, ok: saved, payload: saved ? "true" : "keychain unavailable")

        case "clearToken":
            let requested = payload["origin"] as? String ?? origin
            store.clearToken(requested)
            resolve(id, ok: true, payload: "null")

        case "listServers":
            resolve(id, ok: true, payload: store.serversJSON())

        case "setActiveServer":
            let requested = payload["origin"] as? String ?? ""
            let ok = store.setActive(requested)
            resolve(id, ok: ok, payload: ok ? "true" : "false")

        case "removeServer":
            store.remove(payload["origin"] as? String ?? "")
            resolve(id, ok: true, payload: "null")

        case "openConnect":
            resolve(id, ok: true, payload: "null")
            router.showConnect(from: self)

        case "openExternal":
            let raw = payload["url"] as? String ?? ""
            guard let url = URL(string: raw),
                  let scheme = url.scheme?.lowercased(),
                  ["http", "https", "mailto", "tel"].contains(scheme) else {
                resolve(id, ok: false, payload: "unsupported scheme")
                return
            }
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            resolve(id, ok: true, payload: "null")

        case "scanPairingCode":
            resolveScan(id: id)

        case "setTheme":
            darkStatusBar = payload["dark"] as? Bool ?? false
            setNeedsStatusBarAppearanceUpdate()
            resolve(id, ok: true, payload: "null")

        case "pageReady":
            dismissSplash()
            resolve(id, ok: true, payload: "null")

        case "ping":
            resolve(id, ok: true, payload: "{\"ok\":true}")

        default:
            resolve(id, ok: false, payload: "unknown method: \(method)")
        }
    }

    private func resolveScan(id: String) {
        // A second scan request (or a sheet already on screen) would otherwise
        // leave the previous promise pending forever.
        guard pendingScanId == nil, presentedViewController == nil else {
            resolve(id, ok: false, payload: "scanner unavailable")
            return
        }
        pendingScanId = id
        let scanner = ScannerViewController()
        scanner.modalPresentationStyle = .fullScreen
        scanner.onCode = { [weak self] text in
            guard let self, let scanId = self.pendingScanId else { return }
            self.pendingScanId = nil
            guard let text, !text.isEmpty else {
                self.resolve(scanId, ok: true, payload: "null")
                return
            }
            let payload: String
            if let data = try? JSONSerialization.data(withJSONObject: ["text": text]),
               let json = String(data: data, encoding: .utf8) {
                payload = json
            } else {
                payload = "null"
            }
            self.resolve(scanId, ok: true, payload: payload)
        }
        present(scanner, animated: true)
    }

    private func resolve(_ id: String, ok: Bool, payload: String) {
        let js = "window.__hermitBridgeResolve && window.__hermitBridgeResolve("
            + "\(quote(id)), \(ok ? "true" : "false"), \(quote(payload)))"
        if Thread.isMainThread {
            webView.evaluateJavaScript(js, completionHandler: nil)
        } else {
            DispatchQueue.main.async { [weak self] in
                self?.webView.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    private func quote(_ value: String) -> String {
        guard let data = try? JSONEncoder().encode(value),
              let text = String(data: data, encoding: .utf8) else { return "\"\"" }
        return text
    }

    private func bridgeJS() -> String {
        let insets = view.safeAreaInsets
        return """
        (function () {
          if (window.top !== window) return;
          if (window.__hermitBridgeInstalled) return;
          if (location.origin !== \(quote(origin))) return;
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
                window.webkit.messageHandlers.hermitBridge.postMessage({
                  secret: '\(bridgeSecret)',
                  id: id,
                  method: method,
                  payload: payload === undefined ? {} : payload
                });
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
          function applyInitialInsets() {
            applyInsets(\(px(insets.top)), \(px(insets.right)), \(px(insets.bottom)), \(px(insets.left)));
            var pendingInsets = window.__hermitPendingInsets;
            if (pendingInsets) {
              delete window.__hermitPendingInsets;
              applyInsets(pendingInsets[0], pendingInsets[1], pendingInsets[2], pendingInsets[3]);
            }
          }
          window.hermitMobile = {
            bridgeVersion: 1,
            platform: 'ios',
            appVersion: '\(appVersion)',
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

// MARK: - WKNavigationDelegate

extension WebViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // Subframes stay inside the page; only top-level navigation decides
        // between the shell and the system browser.
        if let frame = navigationAction.targetFrame, !frame.isMainFrame {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "about" {
            decisionHandler(.allow)
            return
        }
        if isTrusted(url) {
            decisionHandler(.allow)
            return
        }
        openExternally(url)
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        // A download is never an in-app navigation; hand it to the system.
        // Only the disposition type counts — `inline; filename="attachment…"`
        // is still inline — and only a main-frame response should leave the app.
        if navigationResponse.isForMainFrame,
           let http = navigationResponse.response as? HTTPURLResponse,
           let disposition = http.value(forHTTPHeaderField: "Content-Disposition"),
           disposition.split(separator: ";", maxSplits: 1).first?
               .trimmingCharacters(in: .whitespaces).lowercased() == "attachment",
           let url = navigationResponse.response.url {
            openExternally(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        errorView?.isHidden = true
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        hasLoaded = true
        applyInsets()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        hasLoaded = true
        applyInsets()
        // `pageReady` from the app's first paint dismisses this earlier; this
        // is the fallback for pages that never call the bridge.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            self?.dismissSplash()
        }
        logPageScale(webView)
    }

    /// Zoom is turned off in `configureWebView`, but the page is a fixed shell:
    /// if it is ever scaled anyway, the header and the bottom dock leave the
    /// screen. Record the value so a report comes with evidence.
    private func logPageScale(_ webView: WKWebView) {
        webView.evaluateJavaScript("window.visualViewport ? window.visualViewport.scale : 1") { value, _ in
            guard let scale = (value as? NSNumber)?.doubleValue, abs(scale - 1) > 0.01 else {
                return
            }
            NSLog("[Hermit] page scale %.3f at %@", scale, webView.url?.path ?? "")
        }
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        handleLoadFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLoadFailure(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    private func handleLoadFailure(_ error: Error) {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain, ns.code == NSURLErrorCancelled { return }
        // WebKit reports interrupted frame loads (external navigation, a
        // download handed to the system) separately from NSURLError.
        if ns.domain == "WebKitErrorDomain", ns.code == 102 || ns.code == 101 { return }
        dismissSplash()
        showError(errorMessage(for: error))
    }
}

// MARK: - WKUIDelegate

extension WebViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let url = navigationAction.request.url else { return nil }
        if isTrusted(url) {
            webView.load(URLRequest(url: url))
        } else {
            openExternally(url)
        }
        return nil
    }

    @available(iOS 18.4, *)
    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        guard isTrusted(frame.securityOrigin) else {
            completionHandler(nil)
            return
        }
        // Without a free slot `present` fails silently and the web's promise
        // would never settle; finish the request instead.
        guard filePicker == nil, presentedViewController == nil else {
            completionHandler(nil)
            return
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: true)
        picker.allowsMultipleSelection = parameters.allowsMultipleSelection
        let coordinator = FilePicker(completion: completionHandler)
        coordinator.onFinish = { [weak self] in
            self?.filePicker = nil
        }
        filePicker = coordinator
        picker.delegate = coordinator
        present(picker, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(
            UIAlertAction(title: NSLocalizedString("dialog.ok", comment: "Alert dismiss button"), style: .default) { _ in completionHandler() }
        )
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(
            UIAlertAction(title: NSLocalizedString("dialog.cancel", comment: "Alert cancel button"), style: .cancel) { _ in completionHandler(false) }
        )
        alert.addAction(
            UIAlertAction(title: NSLocalizedString("dialog.confirm", comment: "Alert confirm button"), style: .default) { _ in completionHandler(true) }
        )
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: prompt, preferredStyle: .alert)
        alert.addTextField { field in field.text = defaultText }
        alert.addAction(
            UIAlertAction(title: NSLocalizedString("dialog.cancel", comment: "Prompt cancel button"), style: .cancel) { _ in completionHandler(nil) }
        )
        alert.addAction(UIAlertAction(title: NSLocalizedString("dialog.confirm", comment: "Prompt confirm button"), style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        present(alert, animated: true)
    }
}

// MARK: - WKScriptMessageHandler

extension WebViewController: WKScriptMessageHandler {
    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == "hermitBridge",
              message.frameInfo.isMainFrame,
              isTrusted(message.frameInfo.securityOrigin),
              let current = webView.url, isTrusted(current),
              let body = message.body as? [String: Any],
              body["secret"] as? String == bridgeSecret,
              let id = body["id"] as? String,
              let method = body["method"] as? String else {
            #if DEBUG
                // Never log the body: saveToken carries the device token.
                NSLog(
                    "[Hermit] bridge rejected name=%@ main=%@ origin=%@:%d page=%@",
                    message.name,
                    message.frameInfo.isMainFrame ? "yes" : "no",
                    message.frameInfo.securityOrigin.host,
                    message.frameInfo.securityOrigin.port,
                    redactedURL(webView.url)
                )            #endif
            return
        }
        let payload = body["payload"] as? [String: Any] ?? [:]
        handle(id: id, method: method, payload: payload)
    }
}

/**
 A strong message-handler reference would keep every replaced WebViewController
 (and its web process) alive forever, because WKUserContentController retains
 the handler it is given.
 */
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

/** Keeps the document picker's completion handler alive until it finishes. */
private final class FilePicker: NSObject, UIDocumentPickerDelegate {
    private let completion: ([URL]?) -> Void
    var onFinish: (() -> Void)?

    init(completion: @escaping ([URL]?) -> Void) {
        self.completion = completion
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        completion(urls)
        onFinish?()
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        completion(nil)
        onFinish?()
    }
}
