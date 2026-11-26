import AVFoundation
import Foundation

/// Microphone capture through AVAudioEngine. With `voiceProcessing` the input node runs Apple's
/// voice-processing I/O unit (echo cancellation, noise suppression, AGC) for hybrid mode.
final class MicCapture {
    private let pipeline: ChannelPipeline
    private let clock: SessionClock
    private let voiceProcessing: Bool
    private var engine: AVAudioEngine?
    private var observer: NSObjectProtocol?
    var onConfigurationChange: (() -> Void)?
    private(set) var describedFormat = ""

    init(pipeline: ChannelPipeline, clock: SessionClock, voiceProcessing: Bool) {
        self.pipeline = pipeline
        self.clock = clock
        self.voiceProcessing = voiceProcessing
    }

    func start() throws {
        let engine = AVAudioEngine()
        let input = engine.inputNode

        if voiceProcessing {
            do {
                try input.setVoiceProcessingEnabled(true)
            } catch {
                throw CaptureError("could not enable voice processing (echo cancellation): \(error.localizedDescription)")
            }
            // Voice processing lowers ("ducks") all other audio on the Mac by default, which would
            // make the remote participants quieter for the user. Ask for the minimum.
            input.voiceProcessingOtherAudioDuckingConfiguration =
                AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
            // The voice-processing unit is a combined input/output unit: give it an output path
            // (it renders silence) so the engine has a complete graph.
            let silentFormat = engine.outputNode.inputFormat(forBus: 0)
            engine.connect(engine.mainMixerNode, to: engine.outputNode, format: silentFormat)
        }

        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw CaptureError("no usable microphone input device (format \(format))")
        }
        describedFormat = "\(Int(format.sampleRate)) Hz, \(format.channelCount) ch" + (voiceProcessing ? ", voice processing on" : "")

        let pipeline = self.pipeline
        let clock = self.clock
        let firstOnly = voiceProcessing
        let asbd = format.streamDescription.pointee
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            let arrival = clock.nowMs()
            guard let mono = downmixToMono(buffer.audioBufferList, format: asbd,
                                           frames: Int(buffer.frameLength), firstChannelOnly: firstOnly) else { return }
            pipeline.push(mono: mono, sampleRate: asbd.mSampleRate, arrivalMs: arrival)
        }

        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange,
                                                          object: engine, queue: nil) { [weak self] _ in
            self?.onConfigurationChange?()
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            throw CaptureError("could not start microphone capture: \(error.localizedDescription)")
        }
        self.engine = engine
    }

    func stop() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
    }
}
