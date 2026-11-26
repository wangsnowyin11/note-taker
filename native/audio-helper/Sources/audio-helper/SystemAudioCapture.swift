import AudioToolbox
import CoreAudio
import Foundation

/// System audio capture with a Core Audio process tap (macOS 14.2+).
///
/// A global stereo tap mixes the output of every process except this one. The tap is exposed as an
/// input stream by wrapping it in a private aggregate device, on which we run an IOProc.
final class SystemAudioCapture {
    private let pipeline: ChannelPipeline
    private let clock: SessionClock
    private let ioQueue = DispatchQueue(label: "audio-helper.system-audio.io", qos: .userInteractive)

    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private(set) var describedFormat = ""
    private(set) var callbackCount = 0

    init(pipeline: ChannelPipeline, clock: SessionClock) {
        self.pipeline = pipeline
        self.clock = clock
    }

    func start() throws {
        // Exclude our own output so the voice-processing unit's (silent) render never loops back.
        var excluded: [AudioObjectID] = []
        if let own = CoreAudioUtil.processObject(pid: getpid()) { excluded.append(own) }

        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: excluded)
        description.name = "note-taker system audio"
        description.uuid = UUID()
        description.isPrivate = true
        description.muteBehavior = .unmuted

        var tap = AudioObjectID(kAudioObjectUnknown)
        var status = AudioHardwareCreateProcessTap(description, &tap)
        guard status == noErr, tap != kAudioObjectUnknown else {
            throw CaptureError("AudioHardwareCreateProcessTap failed: \(fourCC(status))")
        }
        tapID = tap

        guard let format = CoreAudioUtil.tapFormat(tap) else {
            stop()
            throw CaptureError("could not read the tap stream format")
        }

        // The aggregate device needs a clock: use the current default output device as its main
        // sub-device and let the tap be drift-compensated against it.
        guard let outputID = CoreAudioUtil.defaultDevice(input: false),
              let outputUID = CoreAudioUtil.deviceUID(outputID) else {
            stop()
            throw CaptureError("no default output device to clock the system-audio tap")
        }
        let aggregate: [String: Any] = [
            kAudioAggregateDeviceNameKey: "note-taker-tap",
            kAudioAggregateDeviceUIDKey: "app.notetaker.audio-helper.\(UUID().uuidString)",
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapDriftCompensationKey: true,
                kAudioSubTapUIDKey: description.uuid.uuidString,
            ]],
        ]
        var device = AudioObjectID(kAudioObjectUnknown)
        status = AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &device)
        guard status == noErr, device != kAudioObjectUnknown else {
            stop()
            throw CaptureError("AudioHardwareCreateAggregateDevice failed: \(fourCC(status))")
        }
        aggregateID = device

        let pipeline = self.pipeline
        let clock = self.clock
        let tapChannels = Int(format.mChannelsPerFrame)
        let interleaved = format.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0
        var loggedLayout = false
        let block: AudioDeviceIOBlock = { [weak self] _, inputData, _, _, _ in
            let arrival = clock.nowMs()
            // If the output device also has inputs (a headset, a USB interface) the aggregate
            // exposes those streams first; the tap's stream is always the last one(s).
            let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputData))
            let needed = interleaved ? 1 : tapChannels
            if !loggedLayout {
                loggedLayout = true
                let layout = buffers.map { "\($0.mNumberChannels)ch/\($0.mDataByteSize)B" }.joined(separator: ", ")
                Log.info("system audio: IOProc input buffers [\(layout)]")
            }
            guard buffers.count >= needed else { return }
            let mono: [Float]?
            if buffers.count == needed {
                mono = downmixToMono(inputData, format: format)
            } else {
                let size = AudioBufferList.sizeInBytes(maximumBuffers: needed)
                let raw = UnsafeMutableRawPointer.allocate(byteCount: size, alignment: MemoryLayout<AudioBufferList>.alignment)
                defer { raw.deallocate() }
                let sub = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
                sub.count = needed
                for i in 0..<needed { sub[i] = buffers[buffers.count - needed + i] }
                mono = downmixToMono(UnsafePointer(sub.unsafePointer), format: format)
            }
            guard let mono else { return }
            self?.callbackCount += 1
            pipeline.push(mono: mono, sampleRate: format.mSampleRate, arrivalMs: arrival)
        }

        var procID: AudioDeviceIOProcID?
        status = AudioDeviceCreateIOProcIDWithBlock(&procID, device, ioQueue, block)
        guard status == noErr, let procID else {
            stop()
            throw CaptureError("AudioDeviceCreateIOProcIDWithBlock failed: \(fourCC(status))")
        }
        ioProcID = procID
        status = AudioDeviceStart(device, procID)
        guard status == noErr else {
            stop()
            throw CaptureError("AudioDeviceStart on the tap device failed: \(fourCC(status))")
        }
        let outputName = CoreAudioUtil.deviceName(outputID) ?? "unknown"
        describedFormat = "\(Int(format.mSampleRate)) Hz, \(tapChannels) ch, clocked by \"\(outputName)\""
    }

    func stop() {
        if aggregateID != kAudioObjectUnknown {
            if let ioProcID {
                AudioDeviceStop(aggregateID, ioProcID)
                AudioDeviceDestroyIOProcID(aggregateID, ioProcID)
            }
            AudioHardwareDestroyAggregateDevice(aggregateID)
        }
        if tapID != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(tapID)
        }
        ioProcID = nil
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
    }
}

enum CoreAudioUtil {
    private static let system = AudioObjectID(kAudioObjectSystemObject)

    static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                   mElement: kAudioObjectPropertyElementMain)
    }

    static func defaultDevice(input: Bool) -> AudioObjectID? {
        var addr = address(input ? kAudioHardwarePropertyDefaultInputDevice : kAudioHardwarePropertyDefaultOutputDevice)
        var id = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(system, &addr, 0, nil, &size, &id)
        return status == noErr && id != kAudioObjectUnknown ? id : nil
    }

    private static func string(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
        var addr = address(selector)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &value)
        guard status == noErr, let value else { return nil }
        return value.takeRetainedValue() as String
    }

    static func deviceUID(_ device: AudioObjectID) -> String? { string(device, kAudioDevicePropertyDeviceUID) }
    static func deviceName(_ device: AudioObjectID) -> String? { string(device, kAudioObjectPropertyName) }

    static func defaultDeviceName(input: Bool) -> String {
        guard let id = defaultDevice(input: input) else { return "none" }
        return deviceName(id) ?? "unknown"
    }

    static func processObject(pid: pid_t) -> AudioObjectID? {
        var addr = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var pid = pid
        var object = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(system, &addr, UInt32(MemoryLayout<pid_t>.size), &pid, &size, &object)
        return status == noErr && object != kAudioObjectUnknown ? object : nil
    }

    static func tapFormat(_ tap: AudioObjectID) -> AudioStreamBasicDescription? {
        var addr = address(kAudioTapPropertyFormat)
        var format = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        let status = AudioObjectGetPropertyData(tap, &addr, 0, nil, &size, &format)
        return status == noErr ? format : nil
    }

    /// Calls `handler` (on `queue`) whenever the default input or output device changes.
    static func watchDefaultDevices(queue: DispatchQueue, handler: @escaping (_ input: Bool) -> Void) {
        for (selector, isInput) in [(kAudioHardwarePropertyDefaultInputDevice, true),
                                    (kAudioHardwarePropertyDefaultOutputDevice, false)] {
            var addr = address(selector)
            AudioObjectAddPropertyListenerBlock(system, &addr, queue) { _, _ in handler(isInput) }
        }
    }
}
