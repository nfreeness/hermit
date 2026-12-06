import UIKit

/**
 The unconnected screen: one scan button, no address or six-digit form.

 Pairing itself is native: the scanned code is exchanged for a device token
 before the WebView starts, so the app never waits for the web `/pair` page.
 */
final class ConnectViewController: UIViewController {
    /**
     Called after a successful pairing. The second value is non-nil only when
     the Keychain refused to store the token; the router then uses the existing
     one-time `?token=` handoff instead of throwing the new key away.
     */
    var onConnect: ((String, String?) -> Void)?

    private let scrollView = UIScrollView()
    private let stack = UIStackView()
    private let statusLabel = Ui.label("", size: 14, color: Ui.muted)
    private var scanButton: UIButton!
    private var retryButton: UIButton!
    private let cancelButton = UIButton(type: .system)
    private var checking = false
    private var cancelled = false
    /** The last scan, so a network failure can retry without another scan. */
    private var lastTarget: PairTarget?

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Ui.bg
        buildContent()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // Root (no profile yet) has nothing to go back to; a modal connect
        // opened from the bridge does.
        cancelButton.isHidden = presentingViewController == nil
    }

    private func buildContent() {
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        scrollView.alwaysBounceVertical = true
        view.addSubview(scrollView)

        stack.axis = .vertical
        stack.alignment = .fill
        stack.spacing = 0
        stack.translatesAutoresizingMaskIntoConstraints = false
        scrollView.addSubview(stack)

        NSLayoutConstraint.activate([
            scrollView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            stack.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor, constant: 24),
            stack.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor, constant: -24),
            stack.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor, constant: -32),
            stack.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor, constant: -48),
        ])

        cancelButton.accessibilityIdentifier = "connect.cancel"
        cancelButton.setTitle(NSLocalizedString("connect.cancel", comment: "Cancel button"), for: .normal)
        cancelButton.setTitleColor(Ui.muted, for: .normal)
        cancelButton.titleLabel?.font = .systemFont(ofSize: 15)
        cancelButton.contentHorizontalAlignment = .leading
        cancelButton.heightAnchor.constraint(equalToConstant: 36).isActive = true
        cancelButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
        stack.addArrangedSubview(cancelButton)

        let logoContainer = UIView()
        #if HERMIT_DEV
        let logoName = "LogoDarkDev"
        #else
        let logoName = "LogoDark"
        #endif
        let logo = UIImageView(image: UIImage(named: logoName))
        logo.contentMode = .scaleAspectFit
        logo.translatesAutoresizingMaskIntoConstraints = false
        logoContainer.addSubview(logo)
        NSLayoutConstraint.activate([
            logo.leadingAnchor.constraint(equalTo: logoContainer.leadingAnchor),
            logo.topAnchor.constraint(equalTo: logoContainer.topAnchor),
            logo.bottomAnchor.constraint(equalTo: logoContainer.bottomAnchor),
            logo.widthAnchor.constraint(equalToConstant: 64),
            logo.heightAnchor.constraint(equalToConstant: 64),
        ])
        stack.addArrangedSubview(logoContainer)

        let title = Ui.label(
            Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "Hermit",
            size: 30,
            color: Ui.text,
            weight: .bold
        )
        stack.addArrangedSubview(title)

        let subtitle = Ui.label(
            NSLocalizedString("connect.subtitle", comment: "Connect screen subtitle"),
            size: 15,
            color: Ui.muted
        )
        stack.addArrangedSubview(subtitle)

        scanButton = Ui.filledButton(
            NSLocalizedString("connect.button.scan", comment: "Scan pairing button")
        )
        scanButton.accessibilityIdentifier = "connect.scan"
        scanButton.addTarget(self, action: #selector(scanTapped), for: .touchUpInside)
        stack.addArrangedSubview(scanButton)

        retryButton = Ui.outlinedButton(
            NSLocalizedString("connect.retry", comment: "Retry pairing button")
        )
        retryButton.accessibilityIdentifier = "connect.retry"
        retryButton.isHidden = true
        retryButton.addTarget(self, action: #selector(retryTapped), for: .touchUpInside)
        stack.addArrangedSubview(retryButton)

        statusLabel.textAlignment = .left
        stack.addArrangedSubview(statusLabel)

        #if HERMIT_DEV
        let footnoteKey = "connect.footnote_dev"
        #else
        let footnoteKey = "connect.footnote"
        #endif
        let footnote = Ui.label(
            NSLocalizedString(footnoteKey, comment: "Pairing instructions under the button"),
            size: 13,
            color: Ui.muted
        )
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 3
        footnote.attributedText = NSAttributedString(
            string: footnote.text ?? "",
            attributes: [
                .font: UIFont.systemFont(ofSize: 13),
                .foregroundColor: Ui.muted,
                .paragraphStyle: paragraph,
            ]
        )
        stack.addArrangedSubview(footnote)

        stack.setCustomSpacing(24, after: cancelButton)
        stack.setCustomSpacing(18, after: logoContainer)
        stack.setCustomSpacing(8, after: title)
        stack.setCustomSpacing(28, after: subtitle)
        stack.setCustomSpacing(10, after: scanButton)
        stack.setCustomSpacing(18, after: retryButton)
        stack.setCustomSpacing(28, after: statusLabel)
    }

    @objc private func cancelTapped() {
        // The pairing may finish after the screen is gone; it must not replace
        // the root with a WebView the user just cancelled.
        cancelled = true
        checking = false
        dismiss(animated: true)
    }

    @objc private func scanTapped() {
        let scanner = ScannerViewController()
        scanner.modalPresentationStyle = .fullScreen
        scanner.onCode = { [weak self] text in
            guard let self else { return }
            guard let text, let target = Origins.parsePairTarget(text) else {
                self.showStatus(
                    NSLocalizedString("connect.invalid_qr", comment: "Scanned QR is not a pairing code"),
                    error: true
                )
                return
            }
            if let expected = Origins.expectedPort, Origins.effectivePort(target.origin) != expected {
                self.showStatus(
                    NSLocalizedString("connect.wrong_server", comment: "QR points at the wrong build's server"),
                    error: true
                )
                return
            }
            self.connect(to: target)
        }
        present(scanner, animated: true)
    }

    @objc private func retryTapped() {
        guard let lastTarget else { return }
        connect(to: lastTarget)
    }

    private func connect(to target: PairTarget) {
        guard !checking else { return }
        checking = true
        lastTarget = target
        setBusy(true)
        retryButton.isHidden = true
        showStatus(NSLocalizedString("connect.checking", comment: "Pairing in progress"))
        Task { @MainActor [weak self] in
            let result = await ServerCheck.pair(
                origin: target.origin,
                code: target.code,
                secret: target.secret
            )
            guard let self else { return }
            self.checking = false
            guard result.ok else {
                if self.cancelled { return }
                self.setBusy(false)
                self.showStatus(
                    result.message ?? NSLocalizedString("connect.failed", comment: "Connection failed"),
                    error: true
                )
                self.retryButton.isHidden = !result.retryable
                return
            }
            guard let token = result.token, !token.isEmpty else {
                if self.cancelled { return }
                self.setBusy(false)
                self.showStatus(
                    NSLocalizedString("connect.pair_bad_response", comment: "Unrecognized pairing response"),
                    error: true
                )
                self.retryButton.isHidden = false
                return
            }
            // The server has already created the device and spent the code,
            // so the key must be kept even when the screen was dismissed while
            // the request was in flight. Only the navigation is skipped.
            let saved = SecureStore.shared.saveToken(token, for: target.origin)
            if !saved {
                // Keep the key in process memory even when this screen is
                // being dismissed: the WebView may still be started by the
                // caller, and the bridge reads the pending copy.
                SecureStore.shared.stashToken(token, for: target.origin)
            }
            SecureStore.shared.upsert(
                origin: target.origin,
                label: result.label ?? URL(string: target.origin)?.host,
                paired: saved,
                makeActive: true
            )
            if self.cancelled { return }
            self.setBusy(false)
            self.onConnect?(target.origin, saved ? nil : token)
        }
    }

    private func setBusy(_ busy: Bool) {
        scanButton.isEnabled = !busy
        retryButton.isEnabled = !busy
        scanButton.alpha = busy ? 0.5 : 1
        retryButton.alpha = busy ? 0.5 : 1
    }

    private func showStatus(_ message: String, error: Bool = false) {
        statusLabel.text = message
        statusLabel.textColor = error ? .systemRed : Ui.muted
    }
}
