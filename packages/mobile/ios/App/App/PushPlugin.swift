import Capacitor
import CryptoKit
import Security
import UIKit
import UserNotifications

@objc(PushPlugin)
final class PushPlugin: CAPPlugin, CAPBridgedPlugin, UNUserNotificationCenterDelegate {
    let identifier = "PushPlugin"
    let jsName = "Push"
    let pluginMethods: [CAPPluginMethod] = ["status", "requestPermission", "register", "unregister", "lookAt", "openSettings",
                                            "removeDelivered", "present"]
        .map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    static weak var active: PushPlugin?
    private static var launchResponse: UNNotificationResponse?
    private var waiting: CAPPluginCall?
    private var token: Data?
    private var visibleChat: String?
    private var lastRequest: String?
    private var validating: [String: (Bool?) -> Void] = [:]
    private var presented: [String] = []

    override func load() {
        Self.active = self
        // Capacitor's synchronous willPresent cannot wait for the paired Mac.
        UNUserNotificationCenter.current().delegate = self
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
            UNUserNotificationCenter.current().getDeliveredNotifications { notifications in
                // A locked keychain does not mean that every alert is stale.
                guard let pairing = PushKey.read() else {
                    call.resolve(["available": true, "permission": permission])
                    return
                }
                let delivered = notifications.map { notification in
                    ["deliveredId": notification.request.identifier,
                     "notificationId": self.envelope(notification, pairing)?.id ?? ""]
                }
                call.resolve(["available": true, "permission": permission, "delivered": delivered])
            }
        }
    }

    @objc func requestPermission(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in
            self.status(call)
        }
    }

    @objc func register(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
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
            self.visibleChat = nil
            self.presented.removeAll()
            let pending = self.validating.values
            self.validating.removeAll()
            for finish in pending { finish(false) }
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
            if let chat = self.visibleChat, let pairing = PushKey.read() {
                let center = UNUserNotificationCenter.current()
                center.getDeliveredNotifications { notifications in
                    let ids = notifications.compactMap { notification -> String? in
                        guard self.envelope(notification, pairing)?.matches(chatId: chat) == true else {
                            return nil
                        }
                        return notification.request.identifier
                    }
                    if !ids.isEmpty { center.removeDeliveredNotifications(withIdentifiers: ids) }
                }
            }
            call.resolve()
        }
    }

    @objc func removeDelivered(_ call: CAPPluginCall) {
        let ids = call.getArray("ids", String.self) ?? []
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ids)
        call.resolve()
    }

    private func envelope(_ notification: UNNotification, _ pairing: PushKey?) -> PushEnvelope? {
        guard let message = notification.request.content.userInfo["m"] as? String,
              let pairing else { return nil }
        return PushEnvelope.open(message, key: pairing.key)
    }

    private func route(_ notification: UNNotification) -> [String: String]? {
        guard let pairing = PushKey.read(), let payload = envelope(notification, pairing),
              let target = payload.target else { return nil }
        let id = target.type == "chat" ? target.chatId : target.scheduleId
        guard ["chat", "schedule"].contains(target.type), let id, !id.isEmpty else { return nil }
        return ["deviceId": pairing.device, "notificationId": payload.id, "type": target.type, "id": id]
    }

    @objc func present(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if let id = call.getString("validationId") {
                let deferred = call.getBool("deferred") == true
                self.validating.removeValue(forKey: id)?(deferred ? nil : call.getBool("allow") == true)
            }
            call.resolve()
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler finish: @escaping (UNNotificationPresentationOptions) -> Void) {
        DispatchQueue.main.async { [self] in
            guard let target = self.route(notification), let id = target["notificationId"],
                  !self.presented.contains(id) else { finish([]); return }
            let request = UUID().uuidString
            self.validating[request] = { [weak self] allow in
                guard let self, allow != false, !self.presented.contains(id),
                      target["deviceId"] == PushKey.read()?.device,
                      target["type"] != "chat" || target["id"] != self.visibleChat else {
                    finish([])
                    return
                }
                self.presented = Array((self.presented + [id]).suffix(100))
                // Offline: keep a silent copy for reconciliation on reconnect.
                finish(allow == true ? [.banner, .sound] : [.list])
            }
            var event = target
            event["validationId"] = request
            self.notifyListeners("validate", data: event)
            // Do not leave the OS waiting if the bridge or Mac is offline.
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                self.validating.removeValue(forKey: request)?(nil)
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler finish: @escaping () -> Void) {
        DispatchQueue.main.async {
            self.didReceive(response: response)
            finish()
        }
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
        if let current = read() {
            if current.device == device { return current.key }
            clear()
        }
        let key = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        guard let bytes = try? JSONEncoder().encode(Self(device: device, key: key)) else { return nil }
        var insert = query
        insert[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        insert[kSecValueData as String] = bytes
        // A temporarily unreadable item must never be overwritten.
        return SecItemAdd(insert as CFDictionary, nil) == errSecSuccess ? key : nil
    }
}
