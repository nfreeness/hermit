import Foundation
import UIKit

struct ServerCheckResult {
    let ok: Bool
    let status: Int?
    let message: String?
}

/** The one-time pairing exchange; the token is this device's new key. */
struct PairResult {
    let ok: Bool
    let token: String?
    let label: String?
    let message: String?
    let retryable: Bool
    let status: Int?

    init(
        ok: Bool,
        token: String? = nil,
        label: String? = nil,
        message: String? = nil,
        retryable: Bool = false,
        status: Int? = nil
    ) {
        self.ok = ok
        self.token = token
        self.label = label
        self.message = message
        self.retryable = retryable
        self.status = status
    }
}

struct PairTarget {
    let origin: String
    let code: String
    /** The public-entry secret from a scanned link; never typed by hand. */
    let secret: String?
}

enum ServerCheck {
    private static let timeout: TimeInterval = 3

    /**
     `GET /api/local` is the only endpoint that answers before a device has a
     token. A fresh MagicDNS name may fail its first request while the proxy
     seeds its host allow-list, so a 403 is retried once.
     */
    static func check(origin: String) async -> ServerCheckResult {
        let first = await attempt(origin)
        if first.status == 403 {
            try? await Task.sleep(nanoseconds: 350_000_000)
            return await attempt(origin)
        }
        return first
    }

    /**
     Exchange a scanned QR code for this device's token in native code, so the
     app never has to render the web `/pair` page just to get connected. A 403
     is retried once for the same fresh-host reason as `check`.
     */
    static func pair(origin: String, code: String, secret: String?) async -> PairResult {
        let first = await attemptPair(origin: origin, code: code, secret: secret)
        if !first.ok, first.status == 403 {
            try? await Task.sleep(nanoseconds: 350_000_000)
            return await attemptPair(origin: origin, code: code, secret: secret)
        }
        return first
    }

    private static func attemptPair(
        origin: String,
        code: String,
        secret: String?
    ) async -> PairResult {
        guard let url = URL(string: "\(origin)/api/pair") else {
            return PairResult(
                ok: false,
                message: NSLocalizedString("errors.invalid_address", comment: "Invalid server address")
            )
        }
        var request = URLRequest(
            url: url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: 10
        )
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        var body: [String: Any] = ["code": code]
        if let secret, !secret.isEmpty { body["secret"] = secret }
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        // UIDevice is main-actor isolated; read it before going async.
        let platform = await MainActor.run {
            UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        }
        request.setValue(
            "HermitApp/\(appVersion) (\(platform))",
            forHTTPHeaderField: "User-Agent"
        )
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 10
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // Following a redirect would let the exchange land somewhere other than
        // the origin the WebView will trust.
        let session = URLSession(
            configuration: configuration,
            delegate: NoRedirect(),
            delegateQueue: nil
        )
        defer { session.finishTasksAndInvalidate() }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return PairResult(
                    ok: false,
                    message: NSLocalizedString("errors.no_http_response", comment: "Server did not answer with HTTP"),
                    retryable: true
                )
            }
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            if (200...299).contains(http.statusCode) {
                guard let token = json?["token"] as? String, !token.isEmpty else {
                    return PairResult(
                        ok: false,
                        message: NSLocalizedString("connect.pair_bad_response", comment: "Unrecognized pairing response"),
                        retryable: true,
                        status: http.statusCode
                    )
                }
                let label = (json?["device"] as? [String: Any])?["label"] as? String
                return PairResult(
                    ok: true,
                    token: token,
                    label: label,
                    status: http.statusCode
                )
            }
            let errorCode = json?["code"] as? String
            let message: String
            switch errorCode {
            case "pair_code_invalid":
                message = NSLocalizedString("connect.pair_invalid", comment: "Pairing code expired or invalid")
            case "pair_secret_required":
                message = NSLocalizedString("connect.pair_secret_required", comment: "Pairing secret missing")
            case "device_limit":
                message = NSLocalizedString("connect.pair_device_limit", comment: "Device limit reached")
            case "device_save_failed":
                message = NSLocalizedString("connect.pair_save_failed", comment: "Server could not save the device")
            case "request_malformed":
                message = NSLocalizedString("connect.pair_bad_request", comment: "Pairing request was rejected")
            default:
                // Stable server codes are translated here, never by showing
                // the server's own (Chinese) message.
                message = httpMessage(http.statusCode)
            }
            // A bad code or a full device list needs a new scan; a rejected
            // host, timeout or server error may recover.
            let retryable = http.statusCode == 403 || http.statusCode == 408
                || http.statusCode == 429 || http.statusCode >= 500
            return PairResult(
                ok: false,
                message: message,
                retryable: retryable,
                status: http.statusCode
            )
        } catch let error as URLError {
            let tls: [URLError.Code] = [
                .secureConnectionFailed,
                .serverCertificateUntrusted,
                .serverCertificateHasBadDate,
                .serverCertificateNotYetValid,
            ]
            return PairResult(
                ok: false,
                message: message(for: error),
                retryable: !tls.contains(error.code)
            )
        } catch {
            return PairResult(
                ok: false,
                message: error.localizedDescription,
                retryable: true
            )
        }
    }

    private static var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.1.0"
    }

    private static func attempt(_ origin: String) async -> ServerCheckResult {
        guard let url = URL(string: "\(origin)/api/local") else {
            return ServerCheckResult(ok: false, status: nil, message: NSLocalizedString("errors.invalid_address", comment: "Invalid server address"))
        }
        var request = URLRequest(
            url: url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: timeout
        )
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = timeout
        configuration.timeoutIntervalForResource = timeout
        configuration.httpShouldSetCookies = false
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        // Following a redirect would let the check pass for an origin the
        // WebView then refuses to load. Match Android: report the 3xx.
        let session = URLSession(
            configuration: configuration,
            delegate: NoRedirect(),
            delegateQueue: nil
        )
        defer { session.finishTasksAndInvalidate() }
        do {
            let (_, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return ServerCheckResult(ok: false, status: nil, message: NSLocalizedString("errors.no_http_response", comment: "Server did not answer with HTTP"))
            }
            if (200...299).contains(http.statusCode) {
                // Any 2xx from `/api/local` means a Hermit server answered; the
                // body is informational and a proxy may strip it.
                return ServerCheckResult(ok: true, status: http.statusCode, message: nil)
            }
            return ServerCheckResult(
                ok: false,
                status: http.statusCode,
                message: httpMessage(http.statusCode)
            )
        } catch let error as URLError {
            return ServerCheckResult(ok: false, status: nil, message: message(for: error))
        } catch {
            return ServerCheckResult(ok: false, status: nil, message: error.localizedDescription)
        }
    }

    private static func message(for error: URLError) -> String {
        switch error.code {
        case .cannotFindHost, .dnsLookupFailed:
            return NSLocalizedString("errors.host_not_found", comment: "DNS or host lookup failed")
        case .timedOut:
            return NSLocalizedString("errors.timed_out", comment: "Connection timed out")
        case .cannotConnectToHost:
            return NSLocalizedString("errors.cannot_connect", comment: "Cannot connect to host")
        case .notConnectedToInternet, .networkConnectionLost:
            return NSLocalizedString("errors.network_unavailable", comment: "Device has no network")
        case .secureConnectionFailed, .serverCertificateUntrusted,
             .serverCertificateHasBadDate, .serverCertificateNotYetValid:
            return String(format: NSLocalizedString("errors.tls_failed", comment: "TLS failure with detail"), error.localizedDescription)
        default:
            return error.localizedDescription
        }
    }

    private static func httpMessage(_ status: Int) -> String {
        switch status {
        case 301, 302, 303, 307, 308:
            return NSLocalizedString("errors.redirect", comment: "Server redirected")
        case 401, 403:
            return String(format: NSLocalizedString("errors.rejected", comment: "Server rejected the connection with status"), status)
        case 404:
            return NSLocalizedString("errors.not_hermit", comment: "404 from a non-Hermit address")
        case 500...599:
            return String(format: NSLocalizedString("errors.unavailable", comment: "Server error status"), status)
        default:
            return String(format: NSLocalizedString("errors.status", comment: "Unexpected HTTP status"), status)
        }
    }
}

enum Origins {
    static var allowHttp: Bool {
        #if DEBUG || HERMIT_DEV
        return true
        #else
        return false
        #endif
    }

    /**
     Release builds are tied to the production entry point (443). Dev returns
     nil so any port works, including the local `pnpm dev` server over HTTP.
     */
    static var expectedPort: Int? {
        #if DEBUG || HERMIT_DEV
        return nil
        #else
        let raw = Bundle.main.object(forInfoDictionaryKey: "HermitServerPort") as? String
        return Int(raw ?? "") ?? 443
        #endif
    }

    private struct ParsedOrigin {
        let scheme: String
        let host: String
        let port: Int?
    }

    /** The port the browser would put in `location.origin` for this address. */
    static func effectivePort(_ origin: String) -> Int {
        guard let parsed = parse(origin) else { return 443 }
        return parsed.port ?? defaultPort(parsed.scheme)
    }

    /**
     Turns user input into `scheme://host[:port]`, or nil when it is not a
     server address. The host is re-serialized and must equal its canonical
     form, so the stored origin always matches `location.origin`; otherwise the
     WebView would refuse to report the token for the page it is showing.
     */
    static func normalizeOrigin(_ input: String, allowHttp: Bool = Origins.allowHttp) -> String? {
        guard let parsed = parse(input, allowHttp: allowHttp) else { return nil }
        let host = parsed.host.contains(":") ? "[\(parsed.host)]" : parsed.host
        let port = parsed.port.map { ":\($0)" } ?? ""
        return "\(parsed.scheme)://\(host)\(port)"
    }

    /**
     Parses the authority ourselves instead of asking Foundation: `URL.host`
     leaves IPv6 literals in whatever form the input used, and a host that only
     looks equivalent would never match the page origin. Userinfo and
     percent-encoded hosts are rejected on the raw authority.
     */
    private static func parse(_ input: String, allowHttp: Bool = Origins.allowHttp) -> ParsedOrigin? {
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let schemeRange = raw.range(of: "://") else { return nil }
        let scheme = raw[..<schemeRange.lowerBound].lowercased()
        guard scheme == "https" || (allowHttp && scheme == "http") else { return nil }
        let rest = raw[schemeRange.upperBound...]
        let end = rest.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? rest.endIndex
        let authority = Array(rest[..<end])
        guard !authority.isEmpty else { return nil }
        let text = String(authority)
        guard !text.contains("@") && !text.contains("%") else { return nil }

        let host: String
        let port: Int?
        if authority[0] == "[" {
            guard let close = authority.firstIndex(of: "]"), close > 1 else { return nil }
            let suffix = String(authority[(close + 1)...])
            if !suffix.isEmpty && !suffix.hasPrefix(":") { return nil }
            let inner = String(authority[1..<close])
            guard inner.contains(":") else { return nil }
            guard let canonical = canonicalHost(inner) else { return nil }
            host = canonical
            port = suffix.isEmpty ? nil : parsePort(String(suffix.dropFirst()))
            if !suffix.isEmpty && port == nil { return nil }
        } else {
            guard let colon = authority.lastIndex(of: ":") else {
                guard let canonical = canonicalHost(text) else { return nil }
                return ParsedOrigin(scheme: scheme, host: canonical, port: nil)
            }
            // Two or more colons without brackets is a bare IPv6 literal.
            guard authority.firstIndex(of: ":") == colon else { return nil }
            guard let canonical = canonicalHost(String(authority[..<colon])) else { return nil }
            host = canonical
            port = parsePort(String(authority[(colon + 1)...]))
            if port == nil { return nil }
        }
        let defaultPort = defaultPort(scheme)
        return ParsedOrigin(
            scheme: scheme,
            host: host,
            port: port == defaultPort ? nil : port
        )
    }

    private static func parsePort(_ raw: String) -> Int? {
        guard !raw.isEmpty, raw.count <= 5, raw.allSatisfy({ $0 >= "0" && $0 <= "9" }),
              let value = Int(raw), value >= 1, value <= 65535 else {
            return nil
        }
        return value
    }

    /**
     WHATWG host serialization, strict form: the result must equal the input,
     so only canonical IPv6 literals and plain ASCII hostnames are accepted.
     */
    static func canonicalHost(_ raw: String) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }
        guard value.unicodeScalars.allSatisfy({ $0.value < 0x80 }), !value.contains("%") else {
            return nil
        }
        let host = value.lowercased()
        if host.contains(":") {
            var inner = host
            if inner.hasPrefix("["), inner.hasSuffix("]") {
                inner = String(inner.dropFirst().dropLast())
            }
            if inner.hasPrefix("[") || inner.hasSuffix("]") { return nil }
            guard let groups = parseIPv6(inner) else { return nil }
            guard serializeIPv6(groups) == inner else { return nil }
            return inner
        }
        if host.hasPrefix("[") || host.hasSuffix("]") { return nil }
        if parseIPv4Strict(host) != nil { return host }
        // WHATWG's "ends in a number": a host whose last label is numeric (or
        // hexadecimal) is parsed as IPv4, so accepting it as a name would
        // disagree with `location.origin`.
        var numeric = host
        if numeric.hasSuffix(".") { numeric.removeLast() }
        let last = numeric.split(separator: ".", omittingEmptySubsequences: false).last.map(String.init) ?? ""
        if !last.isEmpty && (last.allSatisfy({ $0 >= "0" && $0 <= "9" }) || last.hasPrefix("0x")) {
            return nil
        }
        guard isHostname(host) else { return nil }
        return host
    }

    private static func isHostname(_ host: String) -> Bool {
        var value = host
        if value.hasSuffix(".") { value.removeLast() }
        guard !value.isEmpty else { return false }
        for label in value.split(separator: ".", omittingEmptySubsequences: false) {
            guard !label.isEmpty, label.count <= 63,
                  let first = label.first, let last = label.last,
                  isAlphaNumeric(first), isAlphaNumeric(last),
                  label.allSatisfy({ isAlphaNumeric($0) || $0 == "-" }) else {
                return false
            }
        }
        return true
    }

    private static func isAlphaNumeric(_ character: Character) -> Bool {
        (character >= "a" && character <= "z") ||
            (character >= "0" && character <= "9")
    }

    private static func parseIPv4Strict(_ host: String) -> UInt32? {
        guard !host.hasSuffix(".") else { return nil }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var value: UInt32 = 0
        for part in parts {
            guard !part.isEmpty, part.count <= 3 else { return nil }
            if part.count > 1 && part.first == "0" { return nil }
            guard part.allSatisfy({ $0 >= "0" && $0 <= "9" }), let octet = UInt32(part),
                  octet <= 255 else {
                return nil
            }
            value = (value << 8) | octet
        }
        return value
    }

    private static func parseIPv6(_ input: String) -> [UInt16]? {
        let halves = input.components(separatedBy: "::")
        guard halves.count <= 2 else { return nil }
        let compressed = halves.count == 2
        let head = halves[0].isEmpty ? [] : halves[0].components(separatedBy: ":")
        let tail = compressed && !halves[1].isEmpty
            ? halves[1].components(separatedBy: ":")
            : []
        guard let headGroups = ipv6Groups(head, allowIPv4: !compressed),
              let tailGroups = ipv6Groups(tail, allowIPv4: true) else {
            return nil
        }
        if !compressed {
            guard headGroups.count == 8 else { return nil }
            return headGroups
        }
        let zeros = 8 - headGroups.count - tailGroups.count
        guard zeros >= 1 else { return nil }
        return headGroups + Array(repeating: 0, count: zeros) + tailGroups
    }

    private static func ipv6Groups(_ parts: [String], allowIPv4: Bool) -> [UInt16]? {
        if parts.isEmpty { return [] }
        var groups: [UInt16] = []
        for (index, part) in parts.enumerated() {
            if allowIPv4, index == parts.count - 1, part.contains(".") {
                guard let value = parseIPv4Strict(part) else { return nil }
                groups.append(UInt16((value >> 16) & 0xffff))
                groups.append(UInt16(value & 0xffff))
            } else {
                guard !part.isEmpty, part.count <= 4,
                      part.allSatisfy({ ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }),
                      let value = UInt16(part, radix: 16) else {
                    return nil
                }
                groups.append(value)
            }
        }
        return groups
    }

    private static func serializeIPv6(_ groups: [UInt16]) -> String {
        var bestStart = -1
        var bestLength = 0
        var index = 0
        while index < groups.count {
            guard groups[index] == 0 else {
                index += 1
                continue
            }
            let start = index
            while index < groups.count && groups[index] == 0 { index += 1 }
            let length = index - start
            if length >= 2 && length > bestLength {
                bestStart = start
                bestLength = length
            }
        }
        let hex: (UInt16) -> String = { String($0, radix: 16) }
        if bestStart < 0 { return groups.map(hex).joined(separator: ":") }
        let before = groups[..<bestStart].map(hex).joined(separator: ":")
        let after = groups[(bestStart + bestLength)...].map(hex).joined(separator: ":")
        return "\(before)::\(after)"
    }

    private static func defaultPort(_ scheme: String) -> Int {
        scheme == "http" ? 80 : 443
    }

    /** Reads the existing `/pair?code=NNNNNN` QR/link; no second format. */
    static func parsePairTarget(_ input: String, allowHttp: Bool = Origins.allowHttp) -> PairTarget? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed) else { return nil }
        var path = components.path
        while path.count > 1, path.hasSuffix("/") { path.removeLast() }
        guard path == "/pair" else { return nil }
        guard let rawCode = components.queryItems?.first(where: { $0.name == "code" })?.value,
              rawCode.count == 6,
              // The web strips the code with `/\D/g`, which keeps ASCII digits
              // only; accepting e.g. Arabic-Indic digits would open an empty
              // pairing form instead of reporting a bad QR code.
              rawCode.allSatisfy({ $0.isASCII && $0.isNumber }) else { return nil }
        guard let origin = normalizeOrigin(trimmed, allowHttp: allowHttp) else { return nil }
        // `k` is 128 bits of base64url. A malformed value is left out rather
        // than passed on: the server then answers `pair_secret_required`.
        let rawSecret = components.queryItems?.first(where: { $0.name == "k" })?.value
        let allowed = CharacterSet(charactersIn:
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        let secret = rawSecret.flatMap { value -> String? in
            guard value.count >= 16, value.count <= 64,
                  value.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
                return nil
            }
            return value
        }
        return PairTarget(origin: origin, code: rawCode, secret: secret)
    }
}

/** Keeps `/api/local` from silently succeeding behind a redirect. */
private final class NoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
