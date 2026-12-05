import Foundation
import Security

/** One server the app has been pointed at, keyed by its origin. */
struct ServerProfile: Codable {
    var origin: String
    var label: String?
    var paired: Bool
    var active: Bool
}

/**
 Profiles live in UserDefaults; device tokens never do. A token is stored in
 the Keychain per origin, so switching servers never sends one server's token
 to another. The JSON shape matches the Android shell's SharedPreferences, so
 the two implementations stay readable side by side.
 */
final class SecureStore {
    static let shared = SecureStore()

    private let defaults = UserDefaults.standard
    private let lock = NSLock()
    private let pendingLock = NSLock()
    private let profilesKey = "servers"
    // Scoped to the installed app, so the production and dev bundles keep
    // separate token stores without a second hard-coded identifier.
    private let keychainService = "\(Bundle.main.bundleIdentifier ?? "dev.hermitai.hermit").token"
    private var cache: [ServerProfile]?
    /**
     A token issued while the Keychain was unavailable. It lives in this
     process only: writing it to UserDefaults would defeat the Keychain, and
     the next launch would rather ask for a new pairing.
     */
    private var pendingToken: (origin: String, token: String)?

    private init() {}

    /**
     Old builds stored whatever origin the QR carried, so the same server can
     appear as `https://x:443`, `HTTPS://x` or with a trailing dot. Rewrite
     each profile to the origin the page actually reports, moving its Keychain
     account along. When two profiles collapse into one origin, the account
     already present wins; the first profile is kept and only its
     label/paired/active flags merge. A Keychain write that fails leaves the
     account and the profile untouched for the next launch.
     */
    func migrateOrigins() {
        lock.lock()
        let original = readProfilesLocked()
        lock.unlock()
        guard !original.isEmpty else { return }

        struct Group {
            var kept: ServerProfile
            let normalized: String
            var duplicates: [ServerProfile]
        }

        var groups: [Group] = []
        var untouched: [ServerProfile] = []
        for profile in original {
            guard let normalized = Origins.normalizeOrigin(profile.origin) else {
                untouched.append(profile)
                continue
            }
            if let index = groups.firstIndex(where: { $0.normalized == normalized }) {
                groups[index].duplicates.append(profile)
                groups[index].kept.paired = groups[index].kept.paired || profile.paired
                groups[index].kept.active = groups[index].kept.active || profile.active
                if groups[index].kept.label?.isEmpty ?? true {
                    groups[index].kept.label = profile.label
                }
            } else {
                groups.append(Group(kept: profile, normalized: normalized, duplicates: []))
            }
        }
        guard !groups.isEmpty else { return }

        var merged: [ServerProfile] = []
        for group in groups {
            var kept = group.kept
            if kept.origin != group.normalized {
                guard migrateAccount(from: kept.origin, to: group.normalized) else {
                    // Unknown Keychain error: keep this whole group as it was.
                    merged.append(kept)
                    merged.append(contentsOf: group.duplicates)
                    continue
                }
                kept.origin = group.normalized
            }
            for duplicate in group.duplicates {
                if duplicate.origin == group.normalized { continue }
                if !migrateAccount(from: duplicate.origin, to: group.normalized) {
                    // Keep the source account and profile; retry next launch.
                    merged.append(duplicate)
                }
            }
            merged.append(kept)
        }
        lock.lock()
        writeProfilesLocked(untouched + merged)
        lock.unlock()
    }

    /** Keep a freshly issued key in memory until the WebView can store it. */
    func stashToken(_ token: String, for origin: String) {
        pendingLock.lock()
        pendingToken = (origin: origin, token: token)
        pendingLock.unlock()
    }

    func profiles() -> [ServerProfile] {
        lock.lock()
        defer { lock.unlock() }
        return readProfilesLocked()
    }

    func activeProfile() -> ServerProfile? {
        let list = profiles()
        return list.first(where: { $0.active }) ?? list.first
    }

    @discardableResult
    func upsert(
        origin: String,
        label: String?,
        paired: Bool,
        makeActive: Bool
    ) -> ServerProfile {
        lock.lock()
        defer { lock.unlock() }
        var list = readProfilesLocked()
        var profile: ServerProfile
        if let index = list.firstIndex(where: { $0.origin == origin }) {
            profile = list[index]
            if let label, !label.isEmpty { profile.label = label }
            profile.paired = profile.paired || paired
            if makeActive { profile.active = true }
            list[index] = profile
        } else {
            profile = ServerProfile(origin: origin, label: label, paired: paired, active: makeActive)
            list.append(profile)
        }
        if makeActive {
            for index in list.indices {
                list[index].active = list[index].origin == origin
            }
        }
        writeProfilesLocked(list)
        return profile
    }

    @discardableResult
    func setActive(_ origin: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        var list = readProfilesLocked()
        guard list.contains(where: { $0.origin == origin }) else { return false }
        for index in list.indices {
            list[index].active = list[index].origin == origin
        }
        writeProfilesLocked(list)
        return true
    }

    func remove(_ origin: String) {
        lock.lock()
        var list = readProfilesLocked()
        list.removeAll { $0.origin == origin }
        if !list.isEmpty, !list.contains(where: { $0.active }) {
            list[0].active = true
        }
        writeProfilesLocked(list)
        deleteTokenLocked(origin)
        lock.unlock()
        clearPending(origin)
    }

    func loadToken(_ origin: String) -> String? {
        // A token handed over by native pairing in this process is newer than
        // anything the Keychain holds; the WebView must see it before the page
        // asks the server.
        if let pending = pendingToken(for: origin) { return pending }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: origin,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    func saveToken(_ token: String, for origin: String) -> Bool {
        guard !token.isEmpty else { return false }
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: origin,
        ]
        SecItemDelete(base as CFDictionary)
        var attributes = base
        attributes[kSecValueData as String] = Data(token.utf8)
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        // Never sync a device token to the user's other devices.
        attributes[kSecAttrSynchronizable as String] = false
        let status = SecItemAdd(attributes as CFDictionary, nil)
        if status != errSecSuccess {
            NSLog("[Hermit] Keychain save failed: %d", status)
        } else {
            clearPending(origin)
        }
        return status == errSecSuccess
    }

    func clearToken(_ origin: String) {
        lock.lock()
        deleteTokenLocked(origin)
        var list = readProfilesLocked()
        if let index = list.firstIndex(where: { $0.origin == origin }) {
            list[index].paired = false
            writeProfilesLocked(list)
        }
        lock.unlock()
        clearPending(origin)
    }

    /** `[[origin, label, paired]]` as the bridge's `listServers` payload. */
    func serversJSON() -> String {
        let servers = profiles().map { profile -> [String: Any] in
            [
                "origin": profile.origin,
                "label": profile.label ?? "",
                "paired": profile.paired,
            ]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: servers),
              let text = String(data: data, encoding: .utf8) else { return "[]" }
        return text
    }

    private func deleteTokenLocked(_ origin: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: origin,
        ]
        SecItemDelete(query as CFDictionary)
    }

    private func pendingToken(for origin: String) -> String? {
        pendingLock.lock()
        defer { pendingLock.unlock() }
        guard let pendingToken, pendingToken.origin == origin else { return nil }
        return pendingToken.token
    }

    private func clearPending(_ origin: String) {
        pendingLock.lock()
        if pendingToken?.origin == origin { pendingToken = nil }
        pendingLock.unlock()
    }

    /**
     Moves one Keychain account to a normalized origin. The account already at
     `destination` wins; a write failure leaves both accounts in place and the
     caller keeps the profile for the next launch.
     */
    private func migrateAccount(from source: String, to destination: String) -> Bool {
        let exists = accountExists(destination)
        guard let exists else { return false }
        if exists {
            deleteAccount(source)
            return true
        }
        let result = accountData(source)
        if result.status == errSecItemNotFound { return true }
        guard result.status == errSecSuccess else { return false }
        guard let data = result.data else { return true }
        let status = addAccount(destination, data: data)
        guard status == errSecSuccess || status == errSecDuplicateItem else { return false }
        deleteAccount(source)
        return true
    }

    private func accountExists(_ account: String) -> Bool? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        let status = SecItemCopyMatching(query as CFDictionary, nil)
        if status == errSecSuccess { return true }
        if status == errSecItemNotFound { return false }
        return nil
    }

    private func accountData(_ account: String) -> (status: OSStatus, data: Data?) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return (status, item as? Data)
    }

    private func addAccount(_ account: String, data: Data) -> OSStatus {
        // Only the writable attributes: copying CreationDate/ModificationDate
        // from a read would make SecItemAdd fail with errSecParam.
        let attributes: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecAttrSynchronizable as String: false,
        ]
        return SecItemAdd(attributes as CFDictionary, nil)
    }

    private func deleteAccount(_ account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }

    private func readProfilesLocked() -> [ServerProfile] {
        if let cache { return cache }
        guard let raw = defaults.string(forKey: profilesKey),
              let data = raw.data(using: .utf8),
              let list = try? JSONDecoder().decode([ServerProfile].self, from: data) else {
            return []
        }
        cache = list
        return list
    }

    private func writeProfilesLocked(_ list: [ServerProfile]) {
        if let data = try? JSONEncoder().encode(list),
           let text = String(data: data, encoding: .utf8) {
            defaults.set(text, forKey: profilesKey)
        }
        cache = list
    }
}
