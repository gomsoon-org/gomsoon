import Capacitor
import UIKit
import UniformTypeIdentifiers

final class PhoneBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(PushPlugin())
        bridge?.registerPluginInstance(ClipboardImagePlugin())
    }
}

@objc(ClipboardImagePlugin)
final class ClipboardImagePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "ClipboardImagePlugin"
    let jsName = "ClipboardImage"
    let pluginMethods: [CAPPluginMethod] = [CAPPluginMethod(name: "readImage", returnType: CAPPluginReturnPromise)]

    // Only the user's Paste image action calls this. Never poll or read text or URLs.
    @objc func readImage(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let board = UIPasteboard.general
            guard board.hasImages else {
                call.resolve(["status": "empty"])
                return
            }
            // Read encoded bytes, without expanding a potentially huge bitmap.
            guard let type = [UTType.png, .jpeg].first(where: { board.contains(pasteboardTypes: [$0.identifier]) }),
                  let data = board.data(forPasteboardType: type.identifier), !data.isEmpty else {
                call.resolve(["status": "unreadable"])
                return
            }
            // Match MAX_ATTACHMENT_BYTES before encoding for the bridge.
            guard data.count <= 50 * 1024 * 1024 else {
                call.resolve(["status": "too-large"])
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                call.resolve([
                    "status": "ok",
                    "data": data.base64EncodedString(),
                    "mimeType": type == .png ? "image/png" : "image/jpeg",
                    "name": type == .png ? "clipboard-image.png" : "clipboard-image.jpg"
                ])
            }
        }
    }
}
