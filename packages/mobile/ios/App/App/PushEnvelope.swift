import CryptoKit
import Foundation

struct PushEnvelope: Decodable {
    struct Target: Decodable {
        let type: String
        let chatId: String?
        let scheduleId: String?
    }
    let type: String
    let target: Target?

    static func open(_ message: String, key: Data) -> PushEnvelope? {
        guard key.count == 32, let bytes = Data(base64Encoded: message),
              let box = try? AES.GCM.SealedBox(combined: bytes),
              let json = try? AES.GCM.open(box, using: SymmetricKey(data: key),
                                           authenticating: Data("gomsoon-push-v1".utf8)),
              let envelope = try? JSONDecoder().decode(Self.self, from: json),
              envelope.type == "show" else { return nil }
        return envelope
    }
}
