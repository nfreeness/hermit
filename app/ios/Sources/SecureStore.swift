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
    private let profilesKey = "servers"
    // Scoped to the installed app, so the production and dev bundles keep
    // separate token stores without a second hard-coded identifier.
    private let keychainService = "\(Bundle.main.bundleIdentifier ?? "dev.hermitai.hermit").token"
    private var cache: [ServerProfile]?

    private init() {}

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
        defer { lock.unlock() }
        var list = readProfilesLocked()
        list.removeAll { $0.origin == origin }
        if !list.isEmpty, !list.contains(where: { $0.active }) {
            list[0].active = true
        }
        writeProfilesLocked(list)
        deleteTokenLocked(origin)
    }

    func loadToken(_ origin: String) -> String? {
        var query: [String: Any] = [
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
        let status = SecItemAdd(attributes as CFDictionary, nil)
        if status != errSecSuccess {
            NSLog("[Hermit] Keychain save failed: %d", status)
        }
        return status == errSecSuccess
    }

    func clearToken(_ origin: String) {
        lock.lock()
        defer { lock.unlock() }
        deleteTokenLocked(origin)
        var list = readProfilesLocked()
        if let index = list.firstIndex(where: { $0.origin == origin }) {
            list[index].paired = false
            writeProfilesLocked(list)
        }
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
