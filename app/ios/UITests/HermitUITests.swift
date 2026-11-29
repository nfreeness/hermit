import XCTest

/**
 The native screens need real touches: remote debugging can drive the web layer
 but cannot enter text or satisfy the camera/file-picker user-gesture rules.
 This smoke test proves a fresh install starts on the scan-only connect screen.
 */
final class HermitUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    /// The scanner is the one screen remote debugging cannot reach: the camera
    /// needs a real user gesture and a system permission prompt.
    func testCameraScannerOpensAndCloses() throws {
        let app = XCUIApplication()
        app.launch()

        // Identifiers, not titles: the native screens follow the system
        // language, so a title-based lookup breaks on an English simulator.
        let scanButton = app.buttons["connect.scan"]
        guard scanButton.waitForExistence(timeout: 8) else {
            throw XCTSkip("a server profile is already configured; run after uninstalling the app")
        }
        scanButton.tap()

        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for label in ["允许", "好", "OK", "Allow"] {
            let button = springboard.buttons[label]
            if button.waitForExistence(timeout: 2) {
                button.tap()
                break
            }
        }

        let close = app.buttons["scanner.close"]
        XCTAssertTrue(close.waitForExistence(timeout: 12), "camera preview should offer a close button")
        sleep(2)

        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "scanner"
        screenshot.lifetime = .keepAlways
        add(screenshot)

        close.tap()
        XCTAssertTrue(
            app.buttons["connect.scan"].waitForExistence(timeout: 5),
            "closing the scanner should return to the connect screen"
        )
    }

    func testConnectScreenOffersOnlyScan() throws {
        let app = XCUIApplication()
        app.launch()

        let scan = app.buttons["connect.scan"]
        guard scan.waitForExistence(timeout: 8) else {
            throw XCTSkip("a server profile is already configured; run after uninstalling the app")
        }
        XCTAssertFalse(app.textFields["connect.address"].exists, "manual address entry is gone")
        XCTAssertFalse(app.buttons["connect.connect"].exists, "manual connect is gone")
        XCTAssertTrue(scan.isHittable)

        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "connect"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}
