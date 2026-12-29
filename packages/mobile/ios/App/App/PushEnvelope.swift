import CryptoKit
import Foundation

struct PushEnvelope: Decodable {
    struct Target: Decodable {
        let type: String
        let chatId: String?
        let scheduleId: String?
    }
    let type: String
    let id: String
    let target: Target?

    func matches(chatId: String?) -> Bool {
        guard let chatId else { return false }
        return target?.type == "chat" && target?.chatId == chatId
    }

    // A locally signed Release can still have sandbox tokens. Store installs
    // have no embedded profile. Never use the profile to authorize a user.
    static func tokenPrefix(profile: Data?) -> String? {
        guard let profile else { return "apns:" }
        guard let start = profile.range(of: Data("<plist".utf8)),
              let end = profile.range(of: Data("</plist>".utf8), in: start.upperBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(
                  from: profile[start.lowerBound..<end.upperBound], options: [], format: nil
              ) as? [String: Any],
              let entitlements = plist["Entitlements"] as? [String: Any] else { return nil }
        switch entitlements["aps-environment"] as? String {
        case "development": return "apns-dev:"
        case "production": return "apns:"
        default: return nil
        }
    }

    static func open(_ message: String, key: Data) -> PushEnvelope? {
        guard key.count == 32, let bytes = Data(base64Encoded: message),
              let box = try? AES.GCM.SealedBox(combined: bytes),
              let json = try? AES.GCM.open(box, using: SymmetricKey(data: key),
                                           authenticating: Data("gomsoon-push-v1".utf8)),
              let envelope = try? JSONDecoder().decode(Self.self, from: json),
              envelope.type == "show", !envelope.id.isEmpty else { return nil }
        return envelope
    }
}
