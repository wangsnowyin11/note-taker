import Foundation

/// Process exit codes. Kept distinct so the Electron main process can react
/// (for example deep-link to the right System Settings pane) without parsing stderr.
enum ExitCode: Int32 {
    case ok = 0
    case failure = 1
    case usage = 2
    case microphonePermissionDenied = 10
    case systemAudioPermissionDenied = 11
    case microphoneUnavailable = 12
    case systemAudioUnavailable = 13
    case outputFailed = 14
}

enum CaptureMode: String {
    case online, room, hybrid
    var usesSystemAudio: Bool { self != .room }
    var usesEchoCancellation: Bool { self == .hybrid }
}

/// stderr-only logger. stdout is reserved for framed PCM in `stream` mode.
enum Log {
    private static let lock = NSLock()
    private static let start = DispatchTime.now()

    static func info(_ message: String) { write("info", message) }
    static func warn(_ message: String) { write("warn", message) }
    static func error(_ message: String) { write("error", message) }

    private static func write(_ level: String, _ message: String) {
        let origin = start.uptimeNanoseconds // lazily initialised: read it before taking "now"
        let elapsed = Double(DispatchTime.now().uptimeNanoseconds - origin) / 1e9
        let line = String(format: "[audio-helper %8.3f] %@: %@\n", elapsed, level, message)
        lock.lock()
        FileHandle.standardError.write(line.data(using: .utf8)!)
        lock.unlock()
    }
}

func die(_ code: ExitCode, _ message: String) -> Never {
    Log.error(message)
    exit(code.rawValue)
}

/// Monotonic session clock shared by both channels. Timestamp 0 is the moment capture was requested.
final class SessionClock {
    private let origin = DispatchTime.now().uptimeNanoseconds
    func nowMs() -> Double {
        Double(DispatchTime.now().uptimeNanoseconds - origin) / 1e6
    }
}

struct CaptureError: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

func fourCC(_ status: OSStatus) -> String {
    let n = UInt32(bitPattern: status)
    let bytes = [UInt8(n >> 24 & 0xff), UInt8(n >> 16 & 0xff), UInt8(n >> 8 & 0xff), UInt8(n & 0xff)]
    if bytes.allSatisfy({ $0 >= 0x20 && $0 < 0x7f }) {
        return "'\(String(bytes: bytes, encoding: .ascii)!)' (\(status))"
    }
    return "\(status)"
}
