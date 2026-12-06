import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private var router: AppRouter?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let router = AppRouter(window: window)
        self.window = window
        self.router = router
        router.start()
        window.makeKeyAndVisible()
        return true
    }
}

/** Owns the root swap between the native connect screen and the WebView. */
final class AppRouter {
    private let window: UIWindow

    init(window: UIWindow) {
        self.window = window
    }

    func start() {
        // An old profile may still carry `:443`, an uppercase host or a
        // trailing dot; the page reports `location.origin`, so migration must
        // run before the token lookup and before the WebView is built.
        SecureStore.shared.migrateOrigins()
        // Pairing now happens natively, so a profile without a token is still
        // unconnected: the WebView has nothing to authenticate with, and
        // `/pair` is only the browser fallback.
        if let profile = SecureStore.shared.activeProfile(),
           let origin = Origins.normalizeOrigin(profile.origin),
           profile.paired,
           SecureStore.shared.loadToken(origin) != nil,
           let url = URL(string: origin + "/") {
            showWeb(origin: origin, url: url)
        } else {
            showConnect(from: nil)
        }
    }

    func showConnect(from presenter: UIViewController?) {
        let connect = ConnectViewController()
        connect.onConnect = { [weak self] origin, tokenFallback in
            self?.finishConnect(origin: origin, tokenFallback: tokenFallback, presenting: presenter)
        }
        if let presenter {
            connect.modalPresentationStyle = .fullScreen
            presenter.present(connect, animated: true)
        } else {
            window.rootViewController = connect
        }
    }

    private func finishConnect(
        origin: String,
        tokenFallback: String?,
        presenting: UIViewController?
    ) {
        // The connect screen already saved the Keychain copy and the profile.
        // If that save failed it keeps the key in process memory instead; the
        // WebView's bridge reads it from there. No token goes into the URL.
        guard let origin = Origins.normalizeOrigin(origin),
              let url = URL(string: origin + "/") else { return }
        if let tokenFallback {
            SecureStore.shared.stashToken(tokenFallback, for: origin)
        }
        let web = WebViewController(router: self, origin: origin, initialURL: url)
        guard let presenting else {
            window.rootViewController = web
            return
        }
        presenting.dismiss(animated: false) { [weak self] in
            self?.window.rootViewController = web
        }
    }

    private func showWeb(origin: String, url: URL) {
        window.rootViewController = WebViewController(router: self, origin: origin, initialURL: url)
    }
}
