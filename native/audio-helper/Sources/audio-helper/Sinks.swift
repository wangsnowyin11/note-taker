import Foundation

/// Output format shared by every sink: 16 kHz, mono, signed 16-bit little-endian PCM, 20 ms frames.
enum AudioFormat {
    static let sampleRate = 16_000
    static let frameSamples = 320            // 20 ms
    static let frameBytes = frameSamples * 2 // 640
    static let frameMs = 20
}

enum ChannelID {
    static let microphone: UInt8 = 0
    static let systemAudio: UInt8 = 1
    static let event: UInt8 = 255
}

protocol FrameSink: AnyObject {
    func audio(channel: UInt8, timestampMs: UInt32, pcm: Data)
    func event(_ name: String, timestampMs: UInt32, fields: [String: Any])
    /// Flush and finalise. `endMs` is the session duration.
    func close(endMs: UInt32)
}

// MARK: - stdout framed stream

/// Wire format (all integers little-endian), one frame after another with no padding:
///
///   offset size field
///   0      2    magic        0x41 0x48 ("AH")
///   2      1    version      1
///   3      1    channel      0 = microphone, 1 = system audio, 255 = JSON event
///   4      4    timestampMs  u32, ms since capture start, time of the first sample in the frame
///   8      4    payloadLen   u32, bytes that follow (640 for audio frames)
///   12     n    payload
final class StdoutFrameSink: FrameSink {
    static let magic: [UInt8] = [0x41, 0x48]
    static let version: UInt8 = 1
    static let headerSize = 12

    private let queue = DispatchQueue(label: "audio-helper.stdout")
    private var failed = false

    static func encode(channel: UInt8, timestampMs: UInt32, payload: Data) -> Data {
        var frame = Data(capacity: headerSize + payload.count)
        frame.append(contentsOf: magic)
        frame.append(version)
        frame.append(channel)
        withUnsafeBytes(of: timestampMs.littleEndian) { frame.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(payload.count).littleEndian) { frame.append(contentsOf: $0) }
        frame.append(payload)
        return frame
    }

    func audio(channel: UInt8, timestampMs: UInt32, pcm: Data) {
        write(Self.encode(channel: channel, timestampMs: timestampMs, payload: pcm))
    }

    func event(_ name: String, timestampMs: UInt32, fields: [String: Any]) {
        var object = fields
        object["event"] = name
        guard let json = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
        write(Self.encode(channel: ChannelID.event, timestampMs: timestampMs, payload: json))
    }

    private func write(_ frame: Data) {
        queue.async {
            guard !self.failed else { return }
            frame.withUnsafeBytes { raw in
                var offset = 0
                while offset < raw.count {
                    let n = Darwin.write(STDOUT_FILENO, raw.baseAddress! + offset, raw.count - offset)
                    if n > 0 { offset += n; continue }
                    if n < 0 && (errno == EINTR || errno == EAGAIN) { continue }
                    self.failed = true
                    let reason = String(cString: strerror(errno))
                    // The reader went away (EPIPE) or stdout is unusable: nothing left to do.
                    die(.outputFailed, "stdout write failed (\(reason)); the reader has probably exited")
                }
            }
        }
    }

    func close(endMs: UInt32) {
        queue.sync {}
    }
}

// MARK: - WAV files

/// Writes one WAV per channel (`ch0.wav`, `ch1.wav`). Files are kept time-aligned to the session
/// clock: gaps (late start, device change, a tap that stops delivering) are filled with silence.
final class WavDirectorySink: FrameSink {
    private let queue = DispatchQueue(label: "audio-helper.wav")
    private var writers: [UInt8: WavWriter] = [:]

    init(directory: URL, channels: [UInt8]) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for channel in channels {
            let url = directory.appendingPathComponent("ch\(channel).wav")
            writers[channel] = try WavWriter(url: url)
        }
    }

    func audio(channel: UInt8, timestampMs: UInt32, pcm: Data) {
        queue.async {
            guard let writer = self.writers[channel] else { return }
            writer.padSilence(toSample: Int(timestampMs) * AudioFormat.sampleRate / 1000)
            writer.append(pcm)
        }
    }

    func event(_ name: String, timestampMs: UInt32, fields: [String: Any]) {}

    func close(endMs: UInt32) {
        queue.sync {
            for (channel, writer) in self.writers.sorted(by: { $0.key < $1.key }) {
                writer.padSilence(toSample: Int(endMs) * AudioFormat.sampleRate / 1000)
                writer.finish()
                Log.info(String(format: "wrote %@ (ch%d, %.2f s)", writer.url.path, channel,
                                Double(writer.samplesWritten) / Double(AudioFormat.sampleRate)))
            }
        }
    }
}

final class WavWriter {
    let url: URL
    private let handle: FileHandle
    private(set) var samplesWritten = 0

    init(url: URL) throws {
        self.url = url
        FileManager.default.createFile(atPath: url.path, contents: nil)
        handle = try FileHandle(forWritingTo: url)
        handle.write(Self.header(dataBytes: 0))
    }

    /// Pads with zeros when the file is behind `sample` by more than one frame of jitter.
    func padSilence(toSample sample: Int) {
        let missing = sample - samplesWritten
        guard missing > AudioFormat.frameSamples else { return }
        handle.write(Data(count: missing * 2))
        samplesWritten += missing
    }

    func append(_ pcm: Data) {
        handle.write(pcm)
        samplesWritten += pcm.count / 2
    }

    func finish() {
        handle.seek(toFileOffset: 0)
        handle.write(Self.header(dataBytes: samplesWritten * 2))
        try? handle.close()
    }

    private static func header(dataBytes: Int) -> Data {
        var d = Data()
        func u32(_ v: Int) { withUnsafeBytes(of: UInt32(v).littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: Int) { withUnsafeBytes(of: UInt16(v).littleEndian) { d.append(contentsOf: $0) } }
        d.append(contentsOf: Array("RIFF".utf8)); u32(36 + dataBytes)
        d.append(contentsOf: Array("WAVE".utf8))
        d.append(contentsOf: Array("fmt ".utf8)); u32(16)
        u16(1)                                   // PCM
        u16(1)                                   // mono
        u32(AudioFormat.sampleRate)
        u32(AudioFormat.sampleRate * 2)          // byte rate
        u16(2)                                   // block align
        u16(16)                                  // bits per sample
        d.append(contentsOf: Array("data".utf8)); u32(dataBytes)
        return d
    }
}
