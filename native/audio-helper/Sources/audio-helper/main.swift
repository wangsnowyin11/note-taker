import Foundation

let usage = """
audio-helper — captures microphone (channel 0) and system audio (channel 1) as 16 kHz mono 16-bit PCM

USAGE
  audio-helper record --out <dir> [--seconds N] [--mode online|room|hybrid]
      Writes <dir>/ch0.wav (microphone) and <dir>/ch1.wav (system audio; not written in room mode).
  audio-helper stream [--seconds N] [--mode online|room|hybrid]
      Writes framed PCM to stdout (see README.md for the frame format). Logs go to stderr.
  audio-helper check-permissions
      Prints the microphone and system-audio permission state without prompting.

MODES
  online  microphone + system audio (default)
  room    microphone only
  hybrid  microphone with echo cancellation (Apple voice processing) + system audio

Stops on SIGINT/SIGTERM or after --seconds. SIGUSR1 forces a capture restart (used to test
device-change recovery).

EXIT CODES
  0 ok · 2 usage · 10 microphone permission denied · 11 system-audio permission denied
  12 microphone unavailable · 13 system audio unavailable · 14 output failed
"""

// MARK: - Arguments

struct Options {
    enum Command { case record, stream, checkPermissions }
    var command: Command
    var mode: CaptureMode = .online
    var outDir: String?
    var seconds: Double?
}

func parseOptions() -> Options {
    var args = Array(CommandLine.arguments.dropFirst())
    guard let first = args.first else {
        FileHandle.standardError.write(usage.data(using: .utf8)!)
        exit(ExitCode.usage.rawValue)
    }
    args.removeFirst()
    var options: Options
    switch first {
    case "record": options = Options(command: .record)
    case "stream": options = Options(command: .stream)
    case "check-permissions": options = Options(command: .checkPermissions)
    case "-h", "--help", "help":
        print(usage)
        exit(0)
    default:
        die(.usage, "unknown command '\(first)'. Run 'audio-helper --help'.")
    }
    var i = 0
    func value(_ flag: String) -> String {
        guard i + 1 < args.count else { die(.usage, "\(flag) needs a value") }
        i += 1
        return args[i]
    }
    while i < args.count {
        switch args[i] {
        case "--out": options.outDir = value("--out")
        case "--seconds":
            guard let s = Double(value("--seconds")), s > 0 else { die(.usage, "--seconds must be a positive number") }
            options.seconds = s
        case "--mode":
            let raw = value("--mode")
            guard let mode = CaptureMode(rawValue: raw) else { die(.usage, "--mode must be online, room or hybrid (got '\(raw)')") }
            options.mode = mode
        default: die(.usage, "unknown option '\(args[i])'")
        }
        i += 1
    }
    if options.command == .record && options.outDir == nil { die(.usage, "record needs --out <dir>") }
    return options
}

// MARK: - Permissions

func ensurePermissions(mode: CaptureMode) {
    switch Permissions.microphoneState() {
    case .granted: break
    case .undetermined, .unknown:
        Log.info("microphone permission not decided yet: macOS is showing a prompt, waiting for an answer…")
        if !Permissions.requestMicrophone() { die(.microphonePermissionDenied, Permissions.microphoneHelp) }
    case .denied:
        die(.microphonePermissionDenied, Permissions.microphoneHelp)
    }
    guard mode.usesSystemAudio else { return }
    switch Permissions.systemAudioState() {
    case .granted: break
    case .denied:
        die(.systemAudioPermissionDenied, Permissions.systemAudioHelp)
    case .undetermined:
        if let app = Permissions.responsibleAppMissingAudioCaptureUsage() {
            die(.systemAudioPermissionDenied, Permissions.systemAudioCannotPromptHelp(app: app))
        }
        // Starting the tap is what makes macOS show the prompt; Session.watchSystemAudioPermission
        // follows the answer.
        Log.info("system audio recording permission not decided yet: macOS will show a prompt when the tap starts; channel 1 is silent until it is allowed")
    case .unknown:
        Log.warn("cannot verify system-audio permission on this macOS version; if channel 1 stays silent, check Privacy & Security > Screen & System Audio Recording")
    }
}

// MARK: - Session

final class Session {
    private let mode: CaptureMode
    private let clock = SessionClock()
    private let sink: FrameSink
    private let control = DispatchQueue(label: "audio-helper.control")
    private let micPipeline: ChannelPipeline
    private let systemPipeline: ChannelPipeline?
    private let mic: MicCapture
    private let system: SystemAudioCapture?
    private var pendingRestart: [Bool: DispatchWorkItem] = [:]
    private var lastMicStart = 0.0
    private var stopping = false
    private var statsTimer: DispatchSourceTimer?
    private var fillTimer: DispatchSourceTimer?

    init(mode: CaptureMode, sink: FrameSink) {
        self.mode = mode
        self.sink = sink
        micPipeline = ChannelPipeline(channel: ChannelID.microphone, name: "mic", clock: clock, sink: sink)
        mic = MicCapture(pipeline: micPipeline, clock: clock, voiceProcessing: mode.usesEchoCancellation)
        if mode.usesSystemAudio {
            let pipeline = ChannelPipeline(channel: ChannelID.systemAudio, name: "system audio", clock: clock, sink: sink)
            systemPipeline = pipeline
            system = SystemAudioCapture(pipeline: pipeline, clock: clock)
        } else {
            systemPipeline = nil
            system = nil
        }
    }

    private var nowMs: UInt32 { UInt32(clock.nowMs()) }

    func start() {
        control.sync {
            Log.info("mode=\(mode.rawValue) input=\"\(CoreAudioUtil.defaultDeviceName(input: true))\" output=\"\(CoreAudioUtil.defaultDeviceName(input: false))\"")
            do {
                try mic.start()
                lastMicStart = clock.nowMs()
                Log.info("mic: capturing (\(mic.describedFormat))")
            } catch {
                die(.microphoneUnavailable, "microphone: \(error)")
            }
            if let system {
                do {
                    try system.start()
                    Log.info("system audio: capturing via Core Audio process tap (\(system.describedFormat))")
                } catch {
                    die(.systemAudioUnavailable, "system audio: \(error)")
                }
            }
            var channels: [Int] = [Int(ChannelID.microphone)]
            if system != nil { channels.append(Int(ChannelID.systemAudio)) }
            sink.event("started", timestampMs: nowMs, fields: [
                "mode": mode.rawValue, "channels": channels, "sampleRate": AudioFormat.sampleRate,
                "frameMs": AudioFormat.frameMs, "echoCancellation": mode.usesEchoCancellation,
                "input": CoreAudioUtil.defaultDeviceName(input: true),
                "output": CoreAudioUtil.defaultDeviceName(input: false),
            ])

            mic.onConfigurationChange = { [weak self] in
                self?.scheduleRestart(mic: true, reason: "audio engine configuration changed")
            }
            CoreAudioUtil.watchDefaultDevices(queue: control) { [weak self] isInput in
                guard let self else { return }
                let name = CoreAudioUtil.defaultDeviceName(input: isInput)
                Log.info("default \(isInput ? "input" : "output") device changed to \"\(name)\"")
                self.sink.event("device-changed", timestampMs: self.nowMs, fields: ["kind": isInput ? "input" : "output", "device": name])
                if isInput {
                    self.scheduleRestartLocked(mic: true, reason: "default input device changed")
                } else {
                    // The tap's aggregate device is clocked by the output device, and the
                    // voice-processing unit uses it as echo reference: rebuild both.
                    self.scheduleRestartLocked(mic: false, reason: "default output device changed")
                    if self.mode.usesEchoCancellation {
                        self.scheduleRestartLocked(mic: true, reason: "default output device changed")
                    }
                }
            }

            if system != nil && Permissions.systemAudioState() == .undetermined {
                watchSystemAudioPermission()
            }

            let timer = DispatchSource.makeTimerSource(queue: control)
            timer.schedule(deadline: .now() + 5, repeating: 5)
            timer.setEventHandler { [weak self] in self?.logLevels() }
            timer.resume()
            statsTimer = timer

            let fill = DispatchSource.makeTimerSource(queue: control)
            fill.schedule(deadline: .now() + 0.1, repeating: 0.1)
            fill.setEventHandler { [weak self] in
                guard let self else { return }
                let now = self.clock.nowMs()
                self.micPipeline.fillSilence(nowMs: now)
                self.systemPipeline?.fillSilence(nowMs: now)
            }
            fill.resume()
            fillTimer = fill
        }
    }

    /// While the user has not answered the system-audio prompt, poll the permission state:
    /// exit with the dedicated code on "Don't Allow", rebuild the tap on "Allow" (a tap created
    /// before the grant can stay silent).
    private func watchSystemAudioPermission() {
        control.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, !self.stopping else { return }
            switch Permissions.systemAudioState() {
            case .denied:
                die(.systemAudioPermissionDenied, Permissions.systemAudioHelp)
            case .granted:
                Log.info("system audio recording permission granted")
                self.scheduleRestartLocked(mic: false, reason: "system audio permission granted")
            case .undetermined, .unknown:
                self.watchSystemAudioPermission()
            }
        }
    }

    private func logLevels() {
        var parts: [String] = []
        for pipeline in [micPipeline, systemPipeline].compactMap({ $0 }) {
            let s = pipeline.snapshot()
            parts.append(String(format: "%@ %d frames, last 5 s %.1f dBFS", pipeline.name, s.frames, s.windowRmsDb))
        }
        Log.info("levels: " + parts.joined(separator: " | "))
    }

    /// Simulates a device change on both paths (SIGUSR1).
    func forceRestart() {
        scheduleRestart(mic: true, reason: "SIGUSR1")
        if system != nil { scheduleRestart(mic: false, reason: "SIGUSR1") }
    }

    private func scheduleRestart(mic isMic: Bool, reason: String) {
        control.async { self.scheduleRestartLocked(mic: isMic, reason: reason) }
    }

    /// Debounced: macOS often reports several changes in a burst when a device is connected.
    private func scheduleRestartLocked(mic isMic: Bool, reason: String) {
        guard !stopping else { return }
        if isMic && reason.hasPrefix("audio engine") && clock.nowMs() - lastMicStart < 1000 {
            return // notification caused by our own (re)start
        }
        if !isMic && system == nil { return }
        pendingRestart[isMic]?.cancel()
        let item = DispatchWorkItem { [weak self] in self?.restart(mic: isMic, reason: reason, attempt: 1) }
        pendingRestart[isMic] = item
        control.asyncAfter(deadline: .now() + 0.4, execute: item)
    }

    private func restart(mic isMic: Bool, reason: String, attempt: Int) {
        guard !stopping else { return }
        let label = isMic ? "mic" : "system audio"
        Log.info("\(label): restarting capture (\(reason), attempt \(attempt))")
        do {
            if isMic {
                mic.stop()
                micPipeline.reset()
                try mic.start()
                lastMicStart = clock.nowMs()
                Log.info("mic: capturing again (\(mic.describedFormat)) on \"\(CoreAudioUtil.defaultDeviceName(input: true))\"")
            } else if let system, let systemPipeline {
                system.stop()
                systemPipeline.reset()
                try system.start()
                Log.info("system audio: capturing again (\(system.describedFormat))")
            }
            sink.event("capture-restarted", timestampMs: nowMs, fields: [
                "channel": Int(isMic ? ChannelID.microphone : ChannelID.systemAudio), "reason": reason,
            ])
        } catch {
            // Typical while a device is still appearing or when no input device exists at all:
            // keep the process alive and keep trying.
            Log.warn("\(label): restart failed (\(error)); retrying in 1 s")
            if attempt == 1 {
                sink.event("capture-interrupted", timestampMs: nowMs, fields: [
                    "channel": Int(isMic ? ChannelID.microphone : ChannelID.systemAudio), "error": "\(error)",
                ])
            }
            let item = DispatchWorkItem { [weak self] in self?.restart(mic: isMic, reason: reason, attempt: attempt + 1) }
            pendingRestart[isMic] = item
            control.asyncAfter(deadline: .now() + 1, execute: item)
        }
    }

    func stop() -> Never {
        control.sync {
            stopping = true
            statsTimer?.cancel()
            fillTimer?.cancel()
            pendingRestart.values.forEach { $0.cancel() }
            mic.stop()
            system?.stop()
        }
        let end = nowMs
        var silentSystem = false
        for pipeline in [micPipeline, systemPipeline].compactMap({ $0 }) {
            pipeline.drain()
            let s = pipeline.snapshot()
            Log.info(String(format: "%@: %d frames (%.2f s), RMS %.1f dBFS, peak %.1f dBFS",
                            pipeline.name, s.frames, Double(s.frames) * 0.02, s.rmsDb, s.peakDb))
            if pipeline === systemPipeline && s.peakDb <= -119 { silentSystem = true }
        }
        if silentSystem {
            Log.warn("system audio was completely silent; if something was playing, check the system-audio permission")
        }
        sink.event("stopped", timestampMs: end, fields: [:])
        sink.close(endMs: end)
        Log.info("stopped after \(String(format: "%.2f", Double(end) / 1000)) s")
        exit(ExitCode.ok.rawValue)
    }
}

// MARK: - Entry point

let options = parseOptions()
signal(SIGPIPE, SIG_IGN)

if options.command == .checkPermissions {
    let mic = Permissions.microphoneState()
    let system = Permissions.systemAudioState()
    print("microphone: \(mic.rawValue)")
    print("system-audio: \(system.rawValue)")
    if mic == .denied { exit(ExitCode.microphonePermissionDenied.rawValue) }
    if system == .denied { exit(ExitCode.systemAudioPermissionDenied.rawValue) }
    exit(0)
}

ensurePermissions(mode: options.mode)

let sink: FrameSink
switch options.command {
case .record:
    let directory = URL(fileURLWithPath: options.outDir!)
    var channels = [ChannelID.microphone]
    if options.mode.usesSystemAudio { channels.append(ChannelID.systemAudio) }
    do {
        sink = try WavDirectorySink(directory: directory, channels: channels)
    } catch {
        die(.outputFailed, "cannot write to \(directory.path): \(error.localizedDescription)")
    }
default:
    if isatty(STDOUT_FILENO) != 0 {
        die(.usage, "stream writes binary PCM frames to stdout; pipe it to a consumer or a file")
    }
    sink = StdoutFrameSink()
}

let session = Session(mode: options.mode, sink: sink)
session.start()

var signalSources: [DispatchSourceSignal] = []
for sig in [SIGINT, SIGTERM, SIGUSR1] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    source.setEventHandler {
        if sig == SIGUSR1 {
            session.forceRestart()
        } else {
            Log.info("received signal \(sig), stopping")
            session.stop()
        }
    }
    source.resume()
    signalSources.append(source)
}
if let seconds = options.seconds {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { session.stop() }
}
dispatchMain()
