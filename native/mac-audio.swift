// Varys's microphone and speaker on a Mac, with the echo cancelling FaceTime uses.
//
// stdin:  what to play, 48 kHz mono PCM16 little-endian.
// stdout: what the microphone hears, 48 kHz mono PCM16 little-endian.
// fd 3:   "level <samples>" lines, how much is waiting to be played, every 50 ms.
// stderr: "ready" once audio runs, then anything worth logging.
//
// It uses the voice processing audio unit directly, with one format for the microphone and the
// speaker, so it also works when they are different devices (AVAudioEngine's voice processing
// fails to start then, with error -10875).
//
// Exits when stdin closes, with code 1 when voice processing can't run here, 2 without
// microphone access, and 3 when the Mac's audio devices change, so Varys starts it again.

import AVFoundation
import AudioToolbox
import Foundation

func say(_ line: String) {
  FileHandle.standardError.write("\(line)\n".data(using: .utf8)!)
}

func check(_ status: OSStatus, _ what: String) {
  if status != noErr {
    say("could not start audio: \(what) failed (\(status))")
    exit(1)
  }
}

/// What is waiting to be played. Written from stdin, read by the audio thread.
final class Ring {
  private var samples = [Int16](repeating: 0, count: 48_000 * 2)
  private var start = 0
  private var count = 0
  private let lock = NSLock()

  func push(_ more: [Int16]) {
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
  func pull(into: UnsafeMutablePointer<Int16>, frames: Int) {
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

let ring = Ring()
let output = FileHandle.standardOutput
let writer = DispatchQueue(label: "varys.audio.heard")
/// Where the microphone's audio is rendered into; far more than one callback ever asks for.
let heardCapacity = 16_384
let heard = UnsafeMutablePointer<Int16>.allocate(capacity: heardCapacity)

var description = AudioComponentDescription(
  componentType: kAudioUnitType_Output,
  componentSubType: kAudioUnitSubType_VoiceProcessingIO,
  componentManufacturer: kAudioUnitManufacturer_Apple,
  componentFlags: 0,
  componentFlagsMask: 0)
guard let component = AudioComponentFindNext(nil, &description) else {
  say("could not start audio: this Mac has no voice processing")
  exit(1)
}
var created: AudioUnit?
check(AudioComponentInstanceNew(component, &created), "opening voice processing")
if created == nil { exit(1) }
// A global, unlike a `guard let` here: the audio callbacks are C functions and can't capture it.
let unit = created!

let microphone: AudioUnitElement = 1
let speaker: AudioUnitElement = 0
var on: UInt32 = 1
let flagSize = UInt32(MemoryLayout<UInt32>.size)
check(
  AudioUnitSetProperty(
    unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, microphone, &on, flagSize),
  "turning on the microphone")
check(
  AudioUnitSetProperty(
    unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Output, speaker, &on, flagSize),
  "turning on the speaker")

// The same format on both sides: what Varys sends and what the microphone hands back.
var format = AudioStreamBasicDescription(
  mSampleRate: 48_000,
  mFormatID: kAudioFormatLinearPCM,
  mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
  mBytesPerPacket: 2,
  mFramesPerPacket: 1,
  mBytesPerFrame: 2,
  mChannelsPerFrame: 1,
  mBitsPerChannel: 16,
  mReserved: 0)
let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
check(
  AudioUnitSetProperty(
    unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, microphone, &format, formatSize),
  "setting the microphone's format")
check(
  AudioUnitSetProperty(
    unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, speaker, &format, formatSize),
  "setting the speaker's format")

var play = AURenderCallbackStruct(
  inputProc: { _, _, _, _, frames, data -> OSStatus in
    guard let data = data else { return noErr }
    let buffers = UnsafeMutableAudioBufferListPointer(data)
    guard let first = buffers.first?.mData?.assumingMemoryBound(to: Int16.self) else {
      return noErr
    }
    ring.pull(into: first, frames: Int(frames))
    for buffer in buffers.dropFirst() {
      buffer.mData?.copyMemory(from: first, byteCount: Int(frames) * 2)
    }
    return noErr
  },
  inputProcRefCon: nil)
let callbackSize = UInt32(MemoryLayout<AURenderCallbackStruct>.size)
check(
  AudioUnitSetProperty(
    unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, speaker, &play, callbackSize),
  "connecting the speaker")

var hear = AURenderCallbackStruct(
  inputProc: { _, flags, time, bus, frames, _ -> OSStatus in
    let count = min(Int(frames), heardCapacity)
    var list = AudioBufferList(
      mNumberBuffers: 1,
      mBuffers: AudioBuffer(
        mNumberChannels: 1, mDataByteSize: UInt32(count * 2), mData: UnsafeMutableRawPointer(heard)))
    let status = AudioUnitRender(unit, flags, time, bus, UInt32(count), &list)
    if status == noErr {
      let data = Data(bytes: heard, count: count * 2)
      writer.async { output.write(data) }
    }
    return status
  },
  inputProcRefCon: nil)
check(
  AudioUnitSetProperty(
    unit, kAudioOutputUnitProperty_SetInputCallback, kAudioUnitScope_Global, microphone, &hear,
    callbackSize),
  "connecting the microphone")

if #available(macOS 14.0, *) {
  // Music and videos playing on the Mac stay at their volume while Varys listens: no advanced
  // ducking, and the lowest ducking level (10).
  var ducking: [UInt32] = [0, 10]
  let status = AudioUnitSetProperty(
    unit, kAUVoiceIOProperty_OtherAudioDuckingConfiguration, kAudioUnitScope_Global, 0, &ducking,
    UInt32(MemoryLayout<UInt32>.size * 2))
  if status != noErr { say("could not keep other audio at its volume (\(status))") }
}

check(AudioUnitInitialize(unit), "starting voice processing")
check(AudioOutputUnitStart(unit), "starting the microphone and speaker")

// A different default microphone or speaker, as when headphones come in.
for selector in [kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDefaultOutputDevice] {
  var address = AudioObjectPropertyAddress(
    mSelector: selector,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, nil) {
    _, _ in
    say("the Mac's audio devices changed")
    exit(3)
  }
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
    var samples = [Int16](repeating: 0, count: bytes.count / 2)
    for index in 0..<samples.count {
      samples[index] = Int16(bitPattern: UInt16(bytes[2 * index]) | UInt16(bytes[2 * index + 1]) << 8)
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
