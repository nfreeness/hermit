import AVFoundation
import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers

/** Full-screen QR scanner, matching the Android CameraX/ZXing screen. */
final class ScannerViewController: UIViewController {
    var onCode: ((String?) -> Void)?

    private let session = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private let statusLabel = Ui.label(
        NSLocalizedString("scanner.hint", comment: "Scanner instruction"),
        size: 15,
        color: .white
    )
    private var libraryButton: UIButton!
    private var configured = false
    private var finished = false
    private var failed = false

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        buildOverlay()
        requestCamera()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stop()
    }

    private func buildOverlay() {
        let close = UIButton(type: .system)
        close.accessibilityIdentifier = "scanner.close"
        close.setTitle(NSLocalizedString("scanner.close", comment: "Close scanner button"), for: .normal)
        close.setTitleColor(.white, for: .normal)
        close.titleLabel?.font = .systemFont(ofSize: 16, weight: .medium)
        close.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        close.layer.cornerRadius = 18
        close.contentEdgeInsets = UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 16)
        close.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
        close.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(close)

        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(statusLabel)

        // Album fallback: a screenshot or a photo of the computer screen.
        libraryButton = UIButton(type: .system)
        libraryButton.accessibilityIdentifier = "scanner.library"
        libraryButton.setTitle(
            NSLocalizedString("scanner.library", comment: "Pick a QR code image from the album"),
            for: .normal
        )
        libraryButton.setTitleColor(.white, for: .normal)
        libraryButton.titleLabel?.font = .systemFont(ofSize: 16, weight: .medium)
        libraryButton.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        libraryButton.layer.cornerRadius = 18
        libraryButton.contentEdgeInsets = UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 16)
        libraryButton.addTarget(self, action: #selector(libraryTapped), for: .touchUpInside)
        libraryButton.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(libraryButton)

        NSLayoutConstraint.activate([
            close.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            close.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -20),
            libraryButton.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            libraryButton.bottomAnchor.constraint(equalTo: statusLabel.topAnchor, constant: -20),
            statusLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            statusLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
            statusLabel.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -32),
        ])
    }

    private func requestCamera() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            start()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                DispatchQueue.main.async {
                    if granted {
                        self?.start()
                    } else {
                        self?.fail(NSLocalizedString("scanner.permission_denied", comment: "Camera permission denied"))
                    }
                }
            }
        default:
            fail(NSLocalizedString("scanner.permission_required", comment: "Camera permission missing"))
        }
    }

    private func start() {
        guard !failed else { return }
        // Called again after the album picker closes; the session keeps its
        // input and output, so only the running state has to be restored.
        if configured {
            if !session.isRunning {
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    self?.session.startRunning()
                }
            }
            return
        }
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
              let input = try? AVCaptureDeviceInput(device: device) else {
            fail(NSLocalizedString("scanner.no_camera", comment: "No camera available"))
            return
        }
        session.beginConfiguration()
        session.sessionPreset = .high
        guard session.canAddInput(input) else {
            session.commitConfiguration()
            fail(NSLocalizedString("scanner.no_preview", comment: "Camera preview unavailable"))
            return
        }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        if session.canAddOutput(output) {
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = [.qr]
        }
        session.commitConfiguration()
        configured = true

        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.insertSublayer(preview, at: 0)
        previewLayer = preview

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.startRunning()
        }
    }

    private func stop() {
        guard session.isRunning else { return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.stopRunning()
        }
    }

    private func fail(_ message: String) {
        guard !failed else { return }
        failed = true
        statusLabel.text = message
        let alert = UIAlertController(
            title: NSLocalizedString("scanner.failed_title", comment: "Scanner failure title"),
            message: message,
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: NSLocalizedString("scanner.close", comment: "Close alert button"), style: .default) { [weak self] _ in
            self?.close()
        })
        DispatchQueue.main.async { [weak self] in
            self?.present(alert, animated: true)
        }
    }

    @objc private func closeTapped() {
        close()
    }

    @objc private func libraryTapped() {
        guard !finished, !failed else { return }
        statusLabel.text = NSLocalizedString("scanner.hint", comment: "Scanner instruction")
        stop()
        var configuration = PHPickerConfiguration(photoLibrary: .shared())
        configuration.filter = .images
        configuration.selectionLimit = 1
        let picker = PHPickerViewController(configuration: configuration)
        picker.delegate = self
        present(picker, animated: true)
    }

    /**
     Decodes one QR code from an image chosen in the album. The thumbnail is
     capped at 1600px and the transform is applied while reading, so a 48MP
     photo neither allocates the full bitmap nor depends on the camera roll's
     EXIF orientation.
     */
    private func decodeQr(in data: Data) -> String? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1600,
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(
            source,
            0,
            options as CFDictionary
        ) else { return nil }
        let detector = CIDetector(
            ofType: CIDetectorTypeQRCode,
            context: nil,
            options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]
        )
        let features = detector?.features(in: CIImage(cgImage: cgImage)) ?? []
        for feature in features {
            if let code = feature as? CIQRCodeFeature,
               let value = code.messageString,
               !value.isEmpty {
                return value
            }
        }
        return nil
    }

    private func close() {
        finish(with: nil)
    }

    private func finish(with value: String?) {
        guard !finished else { return }
        finished = true
        stop()
        let callback = onCode
        dismiss(animated: true) {
            callback?(value)
        }
    }
}

extension ScannerViewController: PHPickerViewControllerDelegate {
    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        // Decode only after the picker is gone: the scanner's own dismissal
        // cannot start while another dismissal is in flight.
        picker.dismiss(animated: true) { [weak self] in
            guard let self, !self.finished else { return }
            guard let provider = results.first?.itemProvider,
                  provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) else {
                // Cancelled: the camera goes back on.
                self.start()
                return
            }
            self.statusLabel.text = NSLocalizedString("scanner.decoding", comment: "Decoding a QR code image")
            provider.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { [weak self] data, _ in
                guard let self else { return }
                let code = data.flatMap { self.decodeQr(in: $0) }
                DispatchQueue.main.async {
                    guard !self.finished else { return }
                    guard let code else {
                        self.statusLabel.text = NSLocalizedString(
                            "scanner.no_qr_in_image",
                            comment: "No QR code found in the chosen image"
                        )
                        self.start()
                        return
                    }
                    self.finish(with: code)
                }
            }
        }
    }
}

extension ScannerViewController: AVCaptureMetadataOutputObjectsDelegate {
    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !finished, !failed,
              let object = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              object.type == .qr,
              let value = object.stringValue else { return }
        finished = true
        stop()
        let callback = onCode
        dismiss(animated: true) {
            callback?(value)
        }
    }
}
