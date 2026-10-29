// Varys's microphone and speaker on a Mac, with the echo cancelling FaceTime uses.
//
// stdin:  what to play, 48 kHz mono PCM16 little-endian.
// stdout: what the microphone hears, 48 kHz mono PCM16 little-endian.
// fd 3:   "level <samples>" lines, how much is waiting to be played, every 50 ms.
// stderr: "ready" once audio runs, then anything worth logging.
//
// Exits when stdin closes, and with code 3 when the Mac's audio devices change, so Varys
// starts it again on the new ones.

import AVFoundation
import Foundation

let sampleRate = 48_000.0

func say(_ line: String) {
  FileHandle.standardError.write("\(line)\n".data(using: .utf8)!)
}

/// What is waiting to be played. Written from stdin, read by the audio thread.
final class Ring {
  private var samples = [Float](repeating: 0, count: 48_000 * 2)
  private var start = 0
  private(set) var count = 0
  private let lock = NSLock()

  func push(_ more: [Float]) {
    lock.lock()
    defer { lock.unlock() }
    for sample in more {
      if count == samples.count {
        // Too far ahead: the oldest goes.
        start = (start + 1) % samples.count
        count -= 1
      }
      samples[(start + count) % samples.count] = sample
      count += 1
    }
  }

  /// Fills `into` with the next samples, and silence for whatever hasn't arrived.
  func pull(into: UnsafeMutablePointer<Float>, frames: Int) {
    lock.lock()
    defer { lock.unlock() }
    let available = min(frames, count)
    for index in 0..<available {
      into[index] = samples[(start + index) % samples.count]
    }
    for index in available..<frames {
      into[index] = 0
    }
    start = (start + available) % samples.count
    count -= available
  }

  var level: Int {
    lock.lock()
    defer { lock.unlock() }
    return count
  }
}

let access = DispatchSemaphore(value: 0)
var allowed = false
AVCaptureDevice.requestAccess(for: .audio) { granted in
  allowed = granted
  access.signal()
}
access.wait()
if !allowed {
  say("microphone access denied: allow it for your terminal in System Settings, Privacy & Security, Microphone")
  exit(2)
}

let engine = AVAudioEngine()
let input = engine.inputNode
do {
  try input.setVoiceProcessingEnabled(true)
} catch {
  say("echo cancelling is unavailable: \(error.localizedDescription)")
  exit(1)
}
if #available(macOS 14.0, *) {
  // Music and videos playing on the Mac stay at their volume while Varys listens.
  input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(
    enableAdvancedDucking: false, duckingLevel: .min)
}

let ring = Ring()
let playFormat = AVAudioFormat(
  commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!
let player = AVAudioSourceNode(format: playFormat) { _, _, frameCount, audioBufferList -> OSStatus in
  let buffers = UnsafeMutableAudioBufferListPointer(audioBufferList)
  let frames = Int(frameCount)
  guard let first = buffers.first?.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
  ring.pull(into: first, frames: frames)
  for buffer in buffers.dropFirst() {
    buffer.mData?.copyMemory(from: first, byteCount: frames * MemoryLayout<Float>.size)
  }
  return noErr
}
engine.attach(player)
engine.connect(player, to: engine.mainMixerNode, format: playFormat)

let micFormat = input.outputFormat(forBus: 0)
let heardFormat = AVAudioFormat(
  commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true)!
guard let converter = AVAudioConverter(from: micFormat, to: heardFormat) else {
  say("can't convert the microphone's \(micFormat) audio")
  exit(1)
}
converter.downmix = true
let output = FileHandle.standardOutput
input.installTap(onBus: 0, bufferSize: 960, format: micFormat) { buffer, _ in
  let capacity = AVAudioFrameCount(Double(buffer.frameLength) * sampleRate / micFormat.sampleRate) + 64
  guard let heard = AVAudioPCMBuffer(pcmFormat: heardFormat, frameCapacity: capacity) else { return }
  var given = false
  var error: NSError?
  converter.convert(to: heard, error: &error) { _, status in
    if given {
      status.pointee = .noDataNow
      return nil
    }
    given = true
    status.pointee = .haveData
    return buffer
  }
  guard error == nil, heard.frameLength > 0, let channel = heard.int16ChannelData else { return }
  output.write(Data(bytes: channel[0], count: Int(heard.frameLength) * 2))
}

NotificationCenter.default.addObserver(
  forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
) { _ in
  say("the Mac's audio devices changed")
  exit(3)
}

engine.prepare()
do {
  try engine.start()
} catch {
  say("could not start audio: \(error.localizedDescription)")
  exit(1)
}
say("ready")

// What to play, from stdin.
Thread.detachNewThread {
  let stdin = FileHandle.standardInput
  var odd: UInt8?
  while true {
    let data = stdin.availableData
    if data.isEmpty { exit(0) }
    var bytes = [UInt8](data)
    if let carried = odd {
      bytes.insert(carried, at: 0)
      odd = nil
    }
    if bytes.count % 2 == 1 { odd = bytes.removeLast() }
    var samples = [Float](repeating: 0, count: bytes.count / 2)
    for index in 0..<samples.count {
      let value = Int16(bitPattern: UInt16(bytes[2 * index]) | UInt16(bytes[2 * index + 1]) << 8)
      samples[index] = Float(value) / 32768
    }
    ring.push(samples)
  }
}

// How much is waiting, so Varys sends just enough.
let levels = FileHandle(fileDescriptor: 3)
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
  levels.write("level \(ring.level)\n".data(using: .utf8)!)
}
RunLoop.main.run()
