import Foundation
import Security
import Virtualization

private func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

private final class GuestDelegate: NSObject, VZVirtualMachineDelegate {
    func guestDidStop(_ virtualMachine: VZVirtualMachine) { exit(0) }
    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        fail("Linux guest stopped unexpectedly")
    }
}

@main
private struct TeamGuest {
    static func main() {
        guard let task = SecTaskCreateFromSelf(nil),
              SecTaskCopyValueForEntitlement(task, "com.apple.security.virtualization" as CFString, nil) as? Bool == true
        else { fail("Missing virtualization entitlement") }
        guard VZVirtualMachine.isSupported else { fail("Virtualization unavailable") }

        if CommandLine.arguments == [CommandLine.arguments[0], "--check"] {
            #if arch(arm64)
            print("arm64")
            #elseif arch(x86_64)
            print("x64")
            #else
            fail("Unsupported Mac")
            #endif
            return
        }
        guard CommandLine.arguments.count == 3, fcntl(3, F_GETFD) != -1, fcntl(4, F_GETFD) != -1 else {
            fail("Expected kernel, initial RAM disk, a lifetime pipe and a stop pipe")
        }

        let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: CommandLine.arguments[1]))
        loader.initialRamdiskURL = URL(fileURLWithPath: CommandLine.arguments[2])
        loader.commandLine = "rdinit=/team-init console=hvc0 quiet loglevel=0 panic=1"
        let port = VZVirtioConsoleDeviceSerialPortConfiguration()
        port.attachment = VZFileHandleSerialPortAttachment(
            fileHandleForReading: .standardInput, fileHandleForWriting: .standardOutput
        )

        // A second port the guest only reads: stopping one command must not
        // wait behind what the control port still has to deliver.
        let stops = VZVirtioConsoleDeviceSerialPortConfiguration()
        stops.attachment = VZFileHandleSerialPortAttachment(
            fileHandleForReading: FileHandle(fileDescriptor: 4), fileHandleForWriting: nil
        )

        // Every VM gets a private RAM disk. No host volume, shared directories or NIC.
        let config = VZVirtualMachineConfiguration()
        config.bootLoader = loader
        config.cpuCount = 2
        config.memorySize = 1024 * 1024 * 1024
        config.serialPorts = [port, stops]
        config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
        do { try config.validate() } catch { fail("Invalid guest configuration") }

        let vm = VZVirtualMachine(configuration: config)
        let delegate = GuestDelegate()
        vm.delegate = delegate
        // Monitor daemon lifetime independently of the VM queue. If start or
        // stop stalls on that queue, this helper can still exit on its own.
        let watchdog = DispatchQueue(label: "com.gomsoon.TeamGuest.lifetime")
        let lifetime = DispatchSource.makeReadSource(fileDescriptor: 3, queue: watchdog)
        lifetime.setEventHandler {
            lifetime.cancel()
            watchdog.asyncAfter(deadline: .now() + 3) { _exit(1) }
            DispatchQueue.main.async {
                guard vm.canStop else { exit(0) }
                vm.stop { error in exit(error == nil ? 0 : 1) }
            }
        }
        lifetime.resume()
        vm.start { result in
            if case .failure = result { fail("Could not start Linux guest") }
        }
        withExtendedLifetime((vm, delegate, lifetime)) { RunLoop.main.run() }
    }
}
