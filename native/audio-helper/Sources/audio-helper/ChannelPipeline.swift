import AVFoundation
import Foundation

/// Per-channel conversion: mono Float32 at the device rate -> 16 kHz Int16 -> 20 ms frames
/// with timestamps on the shared session clock.
///
/// Each channel is a gap-free timeline: timestamps are sample-counted from an anchor, so
/// consecutive frames are exactly 20 ms apart. Whenever the source delivers nothing (a process
/// tap is idle while nothing plays; a capture path is restarting after a device change) the
/// pipeline inserts silence so the timeline keeps following the session clock.
final class ChannelPipeline {
    let channel: UInt8
    let name: String
    private let clock: SessionClock
    private let sink: FrameSink
    private let queue: DispatchQueue
    private let maxDriftMs = 250.0

    private var converter: AVAudioConverter?
    private var inputFormat: AVAudioFormat?
    private var pending: [Int16] = []
    private var anchorMs: Double?
    private var samplesSinceAnchor = 0   // samples already emitted in frames since the anchor
    private var needsResync = false      // silence was inserted or capture restarted: realign next buffer
    private let idleFillAfterMs = 300.0  // source considered idle after this much missing audio
    private let idleFillLagMs = 200.0    // silence is filled up to (now - lag), leaving room for late buffers

    // statistics (read through `snapshot()`)
    private var framesEmitted = 0
    private var sumSquares = 0.0
    private var sampleCount = 0
    private var peak: Int32 = 0
    private var windowSumSquares = 0.0
    private var windowSamples = 0

    private let outputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16,
                                             sampleRate: Double(AudioFormat.sampleRate),
                                             channels: 1, interleaved: true)!

    init(channel: UInt8, name: String, clock: SessionClock, sink: FrameSink) {
        self.channel = channel
        self.name = name
        self.clock = clock
        self.sink = sink
        self.queue = DispatchQueue(label: "audio-helper.pipeline.\(name)")
    }

    /// Called from capture callbacks. `mono` holds the buffer already down-mixed to one channel.
    func push(mono: [Float], sampleRate: Double, arrivalMs: Double) {
        queue.async { self.process(mono, sampleRate, arrivalMs) }
    }

    /// Forget converter state; used when a capture path restarts. The timeline continues.
    func reset() {
        queue.async {
            self.converter = nil
            self.inputFormat = nil
            self.needsResync = true
        }
    }

    /// Called periodically. Inserts silence when the source has gone quiet.
    func fillSilence(nowMs: Double) {
        queue.async {
            if self.anchorMs == nil {
                guard nowMs > self.idleFillAfterMs else { return }
                self.anchorMs = 0
                self.samplesSinceAnchor = 0
            }
            let lag = nowMs - self.countedEndMs
            guard lag > self.idleFillAfterMs else { return }
            let samples = Int((lag - self.idleFillLagMs) * Double(AudioFormat.sampleRate) / 1000)
            self.pending.append(contentsOf: repeatElement(0, count: samples))
            self.needsResync = true
            self.emitFrames()
        }
    }

    private var countedEndMs: Double {
        (anchorMs ?? 0) + Double(samplesSinceAnchor + pending.count) * 1000 / Double(AudioFormat.sampleRate)
    }

    func drain() { queue.sync {} }

    struct Stats {
        var frames: Int
        var rmsDb: Double
        var peakDb: Double
        var windowRmsDb: Double
    }

    /// Returns totals plus the RMS of the window since the previous call.
    func snapshot() -> Stats {
        queue.sync {
            func db(_ v: Double) -> Double { v > 0 ? 20 * log10(v / 32768.0) : -120 }
            let rms = sampleCount > 0 ? (sumSquares / Double(sampleCount)).squareRoot() : 0
            let windowRms = windowSamples > 0 ? (windowSumSquares / Double(windowSamples)).squareRoot() : 0
            windowSumSquares = 0
            windowSamples = 0
            return Stats(frames: framesEmitted, rmsDb: db(rms), peakDb: db(Double(peak)), windowRmsDb: db(windowRms))
        }
    }

    private func process(_ mono: [Float], _ sampleRate: Double, _ arrivalMs: Double) {
        guard !mono.isEmpty, sampleRate > 0 else { return }
        let bufferMs = Double(mono.count) / sampleRate * 1000

        if inputFormat?.sampleRate != sampleRate {
            let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate,
                                       channels: 1, interleaved: false)!
            inputFormat = format
            converter = AVAudioConverter(from: format, to: outputFormat)
            Log.info("\(name): converting \(Int(sampleRate)) Hz -> \(AudioFormat.sampleRate) Hz mono s16le")
        }
        guard let converter, let inputFormat,
              let inBuffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(mono.count))
        else { return }
        inBuffer.frameLength = AVAudioFrameCount(mono.count)
        mono.withUnsafeBufferPointer { src in
            inBuffer.floatChannelData![0].update(from: src.baseAddress!, count: mono.count)
        }

        let capacity = AVAudioFrameCount(Double(mono.count) * Double(AudioFormat.sampleRate) / sampleRate) + 64
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return }
        var fed = false
        var error: NSError?
        let status = converter.convert(to: outBuffer, error: &error) { _, inputStatus in
            if fed {
                inputStatus.pointee = .noDataNow
                return nil
            }
            fed = true
            inputStatus.pointee = .haveData
            return inBuffer
        }
        if status == .error {
            Log.warn("\(name): sample-rate conversion failed: \(error?.localizedDescription ?? "unknown")")
            return
        }
        let produced = Int(outBuffer.frameLength)
        let samples = UnsafeBufferPointer(start: outBuffer.int16ChannelData![0], count: produced)
        let producedMs = Double(produced) * 1000 / Double(AudioFormat.sampleRate)

        // Timeline: where the sample counter says this buffer starts versus when it actually did.
        if anchorMs == nil {
            anchorMs = max(0, arrivalMs - bufferMs)
            samplesSinceAnchor = 0
        } else {
            let gapMs = arrivalMs - producedMs - countedEndMs
            if gapMs > maxDriftMs || (needsResync && gapMs > 0) {
                // Missing audio (idle source, restart, dropped buffers): keep the timeline honest.
                if !needsResync { Log.warn(String(format: "%@: %.0f ms of audio missing, inserting silence", name, gapMs)) }
                pending.append(contentsOf: repeatElement(0, count: Int(gapMs * Double(AudioFormat.sampleRate) / 1000)))
            } else if gapMs < -maxDriftMs {
                Log.warn(String(format: "%@: buffer arrived %.0f ms ahead of the timeline, dropping it", name, -gapMs))
                return
            }
        }
        needsResync = false
        pending.append(contentsOf: samples)
        emitFrames()
    }

    private func emitFrames() {
        while pending.count >= AudioFormat.frameSamples {
            let timestamp = anchorMs! + Double(samplesSinceAnchor) * 1000 / Double(AudioFormat.sampleRate)
            let data = pending.withUnsafeBufferPointer { ptr -> Data in
                for i in 0..<AudioFormat.frameSamples {
                    let s = Int32(ptr[i])
                    sumSquares += Double(s * s)
                    windowSumSquares += Double(s * s)
                    peak = max(peak, abs(s))
                }
                // Int16 host order is little-endian on every Mac this runs on (arm64, x86_64).
                return Data(buffer: UnsafeBufferPointer(start: ptr.baseAddress!, count: AudioFormat.frameSamples))
            }
            sampleCount += AudioFormat.frameSamples
            windowSamples += AudioFormat.frameSamples
            pending.removeFirst(AudioFormat.frameSamples)
            samplesSinceAnchor += AudioFormat.frameSamples
            framesEmitted += 1
            sink.audio(channel: channel, timestampMs: UInt32(max(0, timestamp.rounded())), pcm: data)
        }
    }
}

/// Down-mixes one buffer of Float32 PCM (interleaved or not) to mono.
/// `firstChannelOnly` is used for the voice-processing mic path, whose extra channels are not plain audio.
func downmixToMono(_ list: UnsafePointer<AudioBufferList>, format: AudioStreamBasicDescription,
                   frames: Int? = nil, firstChannelOnly: Bool = false) -> [Float]? {
    guard format.mFormatID == kAudioFormatLinearPCM,
          format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
          format.mBitsPerChannel == 32 else { return nil }
    let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: list))
    guard let first = buffers.first, first.mData != nil else { return nil }
    let interleaved = format.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0
    let channels = max(1, Int(format.mChannelsPerFrame))

    if interleaved {
        let total = Int(first.mDataByteSize) / MemoryLayout<Float>.size
        let n = frames ?? total / channels
        guard n > 0, n * channels <= total else { return nil }
        let src = first.mData!.assumingMemoryBound(to: Float.self)
        var out = [Float](repeating: 0, count: n)
        let used = firstChannelOnly ? 1 : channels
        let scale = 1 / Float(used)
        for i in 0..<n {
            var acc: Float = 0
            for c in 0..<used { acc += src[i * channels + c] }
            out[i] = acc * scale
        }
        return out
    }

    let n = frames ?? Int(first.mDataByteSize) / MemoryLayout<Float>.size
    guard n > 0 else { return nil }
    let used = firstChannelOnly ? 1 : min(channels, buffers.count)
    var out = [Float](repeating: 0, count: n)
    let scale = 1 / Float(used)
    for c in 0..<used {
        guard let data = buffers[c].mData,
              Int(buffers[c].mDataByteSize) >= n * MemoryLayout<Float>.size else { return nil }
        let src = data.assumingMemoryBound(to: Float.self)
        for i in 0..<n { out[i] += src[i] * scale }
    }
    return out
}
