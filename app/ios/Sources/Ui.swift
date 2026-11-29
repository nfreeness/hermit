import UIKit

/** Shared colours and controls for the two native screens. */
enum Ui {
    // Mirrors app/android/app/src/main/res/values/colors.xml.
    static let paper = UIColor(red: 0.949, green: 0.949, blue: 0.929, alpha: 1)
    static let bg = UIColor(red: 0.047, green: 0.051, blue: 0.063, alpha: 1)
    static let surface = UIColor(red: 0.090, green: 0.098, blue: 0.114, alpha: 1)
    static let text = UIColor(red: 0.949, green: 0.953, blue: 0.961, alpha: 1)
    static let muted = UIColor(red: 0.604, green: 0.627, blue: 0.651, alpha: 1)
    static let line = UIColor(red: 0.165, green: 0.176, blue: 0.200, alpha: 1)
    static let ink = UIColor(red: 0.114, green: 0.114, blue: 0.106, alpha: 1)

    static func label(
        _ text: String,
        size: CGFloat,
        color: UIColor,
        weight: UIFont.Weight = .regular
    ) -> UILabel {
        let label = UILabel()
        label.text = text
        label.font = .systemFont(ofSize: size, weight: weight)
        label.textColor = color
        label.numberOfLines = 0
        return label
    }

    static func filledButton(_ title: String) -> UIButton {
        var config = UIButton.Configuration.filled()
        config.baseBackgroundColor = text
        config.baseForegroundColor = .black
        config.cornerStyle = .fixed
        config.background.cornerRadius = 12
        config.contentInsets = NSDirectionalEdgeInsets(top: 13, leading: 16, bottom: 13, trailing: 16)
        var attributed = AttributedString(title)
        attributed.font = .systemFont(ofSize: 16, weight: .medium)
        config.attributedTitle = attributed
        let button = UIButton(configuration: config)
        button.heightAnchor.constraint(equalToConstant: 48).isActive = true
        return button
    }

    static func outlinedButton(_ title: String) -> UIButton {
        var config = UIButton.Configuration.plain()
        config.baseForegroundColor = text
        config.background.backgroundColor = .clear
        config.background.strokeColor = line
        config.background.strokeWidth = 1
        config.background.cornerRadius = 12
        config.contentInsets = NSDirectionalEdgeInsets(top: 13, leading: 16, bottom: 13, trailing: 16)
        var attributed = AttributedString(title)
        attributed.font = .systemFont(ofSize: 16, weight: .medium)
        config.attributedTitle = attributed
        let button = UIButton(configuration: config)
        button.heightAnchor.constraint(equalToConstant: 48).isActive = true
        return button
    }
}

/** UITextField has no content inset; the connect screen's field needs one. */
final class PaddedTextField: UITextField {
    var textInsets = UIEdgeInsets(top: 0, left: 14, bottom: 0, right: 14)

    override func textRect(forBounds bounds: CGRect) -> CGRect {
        bounds.inset(by: textInsets)
    }

    override func editingRect(forBounds bounds: CGRect) -> CGRect {
        bounds.inset(by: textInsets)
    }

    override func placeholderRect(forBounds bounds: CGRect) -> CGRect {
        bounds.inset(by: textInsets)
    }
}
