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
        guard CommandLine.arguments.count == 3, fcntl(3, F_GETFD) != -1 else {
            fail("Expected kernel, initial RAM disk and a lifetime pipe")
        }

        let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: CommandLine.arguments[1]))
        loader.initialRamdiskURL = URL(fileURLWithPath: CommandLine.arguments[2])
        loader.commandLine = "rdinit=/team-init console=hvc0 quiet loglevel=0 panic=1"
        let port = VZVirtioConsoleDeviceSerialPortConfiguration()
        port.attachment = VZFileHandleSerialPortAttachment(
            fileHandleForReading: .standardInput, fileHandleForWriting: .standardOutput
        )

        // Every VM gets a private RAM disk. No host volume, shared directories or NIC.
        let config = VZVirtualMachineConfiguration()
        config.bootLoader = loader
        config.cpuCount = 2
        config.memorySize = 1024 * 1024 * 1024
        config.serialPorts = [port]
        config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
        do { try config.validate() } catch { fail("Invalid guest configuration") }

        let vm = VZVirtualMachine(configuration: config)
        let delegate = GuestDelegate()
        vm.delegate = delegate
        vm.start { result in
            if case .failure = result { fail("Could not start Linux guest") }
        }

        // This descriptor is never attached to the guest. Closing it also stops a
        // hung workload, including when the daemon exits without sending a command.
        let lifetime = DispatchSource.makeReadSource(fileDescriptor: 3, queue: .main)
        lifetime.setEventHandler {
            lifetime.cancel()
            guard vm.canStop else { exit(0) }
            vm.stop { error in exit(error == nil ? 0 : 1) }
        }
        lifetime.resume()
        withExtendedLifetime((vm, delegate, lifetime)) { RunLoop.main.run() }
    }
}
