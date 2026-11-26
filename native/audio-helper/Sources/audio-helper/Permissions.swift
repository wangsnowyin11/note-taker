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
    // private TCC.framework preflight/request functions through dlsym. If the symbols ever
    // disappear the state is reported as `.unknown` and capture proceeds (see README).

    private static let service = "kTCCServiceAudioCapture" as CFString
    private typealias PreflightFn = @convention(c) (CFString, CFDictionary?) -> Int32
    private typealias RequestFn = @convention(c) (CFString, CFDictionary?, @convention(block) (Bool) -> Void) -> Void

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

    /// Triggers the system prompt and blocks until it is answered. Returns nil when the private
    /// request function is unavailable.
    static func requestSystemAudio() -> Bool? {
        guard let tcc, let symbol = dlsym(tcc, "TCCAccessRequest") else { return nil }
        let request = unsafeBitCast(symbol, to: RequestFn.self)
        let semaphore = DispatchSemaphore(value: 0)
        var granted = false
        request(service, nil) { ok in
            granted = ok
            semaphore.signal()
        }
        semaphore.wait()
        return granted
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
