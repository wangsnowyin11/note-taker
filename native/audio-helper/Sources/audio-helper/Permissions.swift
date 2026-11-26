import AVFoundation
import Foundation

enum PermissionState: String {
    case granted, denied, undetermined, unknown
}

enum Permissions {
    // MARK: Microphone (public API)

    static func microphoneState() -> PermissionState {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return .granted
        case .denied, .restricted: return .denied
        case .notDetermined: return .undetermined
        @unknown default: return .unknown
        }
    }

    /// Blocks until the user answers the system prompt (if one is shown).
    static func requestMicrophone() -> Bool {
        let semaphore = DispatchSemaphore(value: 0)
        var granted = false
        AVCaptureDevice.requestAccess(for: .audio) { ok in
            granted = ok
            semaphore.signal()
        }
        semaphore.wait()
        return granted
    }

    // MARK: System audio ("System Audio Recording Only", TCC service kTCCServiceAudioCapture)
    //
    // macOS has no public API to query or request this permission: a process tap created without
    // it simply delivers silence. To give a clear error instead of silent failure we call the
    // private TCC.framework preflight function through dlsym (read-only query; the
    // prompt itself is triggered by starting the tap). If the symbols ever
    // disappear the state is reported as `.unknown` and capture proceeds (see README).

    private static let service = "kTCCServiceAudioCapture" as CFString
    private typealias PreflightFn = @convention(c) (CFString, CFDictionary?) -> Int32

    private static let tcc: UnsafeMutableRawPointer? =
        dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)

    static func systemAudioState() -> PermissionState {
        guard let tcc, let symbol = dlsym(tcc, "TCCAccessPreflight") else { return .unknown }
        let preflight = unsafeBitCast(symbol, to: PreflightFn.self)
        switch preflight(service, nil) {
        case 0: return .granted
        case 1: return .denied
        default: return .undetermined
        }
    }

    /// macOS attributes permission requests to the "responsible" app (the app that launched us,
    /// e.g. the Note Taker app or a terminal). If that app's Info.plist has no
    /// NSAudioCaptureUsageDescription, macOS refuses the system-audio request without showing any
    /// prompt and the tap stays silent forever. Returns the app's path when that is the case.
    static func responsibleAppMissingAudioCaptureUsage() -> String? {
        typealias ResponsibleFn = @convention(c) (pid_t) -> pid_t
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else { return nil }
        let responsible = unsafeBitCast(symbol, to: ResponsibleFn.self)(getpid())
        let key = "NSAudioCaptureUsageDescription"
        if responsible <= 0 || responsible == getpid() {
            // We are our own responsible process: the bundle's (or embedded) Info.plist counts.
            return Bundle.main.object(forInfoDictionaryKey: key) == nil ? Bundle.main.bundlePath : nil
        }
        var buffer = [CChar](repeating: 0, count: 4096)
        guard proc_pidpath(responsible, &buffer, UInt32(buffer.count)) > 0 else { return nil }
        let path = String(cString: buffer)
        guard let range = path.range(of: ".app/", options: .backwards) else { return nil }
        let app = String(path[..<range.lowerBound]) + ".app"
        guard let info = NSDictionary(contentsOfFile: app + "/Contents/Info.plist") else { return nil }
        return info[key] == nil ? app : nil
    }

    static func systemAudioCannotPromptHelp(app: String) -> String {
        """
        System audio recording permission cannot be requested: the app that launched audio-helper \
        (\(app)) does not declare NSAudioCaptureUsageDescription in its Info.plist, so macOS refuses \
        the request without showing a prompt. Launch audio-helper from an app that declares it (the \
        Note Taker app), or as its own app bundle (see tools/make-app.sh).
        """
    }

    static let microphoneHelp = """
        Microphone permission is missing. Open System Settings > Privacy & Security > Microphone \
        and enable the app that launched audio-helper (the Note Taker app, or your terminal when \
        running from a shell), then start again. \
        Deep link: x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone
        """

    static let systemAudioHelp = """
        System audio recording permission is missing. Open System Settings > Privacy & Security > \
        Screen & System Audio Recording, and under "System Audio Recording Only" enable the app that \
        launched audio-helper (the Note Taker app, or your terminal when running from a shell), then \
        start again. Deep link: x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture
        """
}
