import Capacitor
import CryptoKit
import Security
import UIKit
import UserNotifications

@objc(PushPlugin)
final class PushPlugin: CAPPlugin, CAPBridgedPlugin, NotificationHandlerProtocol {
    let identifier = "PushPlugin"
    let jsName = "Push"
    let pluginMethods: [CAPPluginMethod] = ["status", "requestPermission", "register", "unregister", "lookAt", "openSettings"]
        .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    static weak var active: PushPlugin?
    private static var launchResponse: UNNotificationResponse?
    private var waiting: CAPPluginCall?
    private var token: Data?
    private var visibleChat: String?
    private var lastRequest: String?

    override func load() {
        Self.active = self
        bridge?.notificationRouter.pushNotificationHandler = self
        if let response = Self.launchResponse {
            Self.launchResponse = nil
            didReceive(response: response)
        }
    }

    static func receive(_ response: UNNotificationResponse) {
        if let active { active.didReceive(response: response) }
        else { launchResponse = response }
    }

    @objc func status(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            let permission: String
            switch settings.authorizationStatus {
            case .notDetermined: permission = "prompt"
            case .authorized, .provisional, .ephemeral: permission = "granted"
            default: permission = "denied"
            }
            call.resolve(["available": true, "permission": permission])
        }
    }

    @objc func requestPermission(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in
            self.status(call)
        }
    }

    @objc func register(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.waiting?.reject("Registration replaced.")
            self.waiting = call
            UIApplication.shared.registerForRemoteNotifications()
            DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
                if self?.waiting === call { self?.registered(nil) }
            }
        }
    }

    func registered(_ data: Data?) {
        let previous = token
        token = data
        guard let call = waiting else {
            if data != nil && previous != data { notifyListeners("tokenChanged", data: [:]) }
            return
        }
        waiting = nil
        guard let data, let device = call.getString("deviceId"), !device.isEmpty,
              let key = PushKey.getOrCreate(device) else {
            call.reject("Could not register for Apple notifications. Try again.")
            return
        }
        let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision")
        let profile = url.map { (try? Data(contentsOf: $0)) ?? Data() }
        guard let prefix = PushEnvelope.tokenPrefix(profile: profile) else {
            call.reject("Could not determine the Apple push environment.")
            return
        }
        call.resolve(["token": prefix + data.map { String(format: "%02x", $0) }.joined(),
                      "key": key.base64EncodedString()])
    }

    @objc func unregister(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIApplication.shared.unregisterForRemoteNotifications()
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
            PushKey.clear()
            self.token = nil
            call.resolve()
        }
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            UIApplication.shared.open(URL(string: UIApplication.openNotificationSettingsURLString)!)
            call.resolve()
        }
    }

    @objc func lookAt(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.visibleChat = call.getString("chatId")
            call.resolve()
        }
    }

    private func route(_ notification: UNNotification) -> [String: String]? {
        guard let message = notification.request.content.userInfo["m"] as? String,
              let pairing = PushKey.read(),
              let target = PushEnvelope.open(message, key: pairing.key)?.target else { return nil }
        let id = target.type == "chat" ? target.chatId : target.scheduleId
        guard ["chat", "schedule"].contains(target.type), let id, !id.isEmpty else { return nil }
        return ["deviceId": pairing.device, "type": target.type, "id": id]
    }

    func willPresent(notification: UNNotification) -> UNNotificationPresentationOptions {
        guard let target = route(notification),
              target["type"] != "chat" || target["id"] != visibleChat else { return [] }
        return [.banner, .sound]
    }

    func didReceive(response: UNNotificationResponse) {
        let notification = response.notification
        guard response.actionIdentifier == UNNotificationDefaultActionIdentifier,
              notification.request.identifier != lastRequest,
              let target = route(notification) else { return }
        lastRequest = notification.request.identifier
        notifyListeners("open", data: target, retainUntilConsumed: true)
    }
}

private struct PushKey: Codable {
    let device: String
    let key: Data
    static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.gomsoon.app.push",
        kSecAttrAccount as String: "paired"
    ]

    static func read() -> Self? {
        var lookup = query
        lookup[kSecReturnData as String] = true
        var item: CFTypeRef?
        guard SecItemCopyMatching(lookup as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }

    static func clear() { SecItemDelete(query as CFDictionary) }

    static func getOrCreate(_ device: String) -> Data? {
        if let current = read(), current.device == device { return current.key }
        let key = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        guard let bytes = try? JSONEncoder().encode(Self(device: device, key: key)) else { return nil }
        var insert = query
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        insert[kSecValueData as String] = bytes
        clear()
        return SecItemAdd(insert as CFDictionary, nil) == errSecSuccess ? key : nil
    }
}
