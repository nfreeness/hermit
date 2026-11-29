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
        // Pairing now happens natively, so a profile without a token is still
        // unconnected: the WebView has nothing to authenticate with, and
        // `/pair` is only the browser fallback.
        if let profile = SecureStore.shared.activeProfile(),
           profile.paired,
           SecureStore.shared.loadToken(profile.origin) != nil,
           let url = URL(string: profile.origin + "/") {
            showWeb(origin: profile.origin, url: url)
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
        // The connect screen already saved the Keychain copy and the profile;
        // the token here exists only because that save failed, in which case
        // the WebView's existing one-time `?token=` handoff takes over.
        let suffix: String
        if let tokenFallback {
            let encoded = tokenFallback.addingPercentEncoding(
                withAllowedCharacters: .urlQueryAllowed
            ) ?? tokenFallback
            suffix = "/?token=\(encoded)"
        } else {
            suffix = "/"
        }
        guard let url = URL(string: origin + suffix) else { return }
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
