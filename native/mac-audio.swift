// Varys's microphone and speaker on a Mac, with the echo cancelling FaceTime uses.
//
// stdin:  what to play, 48 kHz mono PCM16 little-endian.
// stdout: what the microphone hears, 48 kHz mono PCM16 little-endian.
// fd 3:   "level <samples> short <count>" lines every 50 ms: how much is waiting to be played,
//         and how many times playing has run out because the audio came too late.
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
import os

func say(_ line: String) {
  FileHandle.standardError.write("\(line)\n".data(using: .utf8)!)
}

func check(_ status: OSStatus, _ what: String) {
  if status != noErr {
    say("could not start audio: \(what) failed (\(status))")
    exit(1)
  }
}

/// Audio on its way between two threads: one pushes, the other takes. The lock is held only for
/// copies, never while waiting, and hands its priority on, so the audio thread can use it.
final class Ring {
  let capacity: Int
  /// How long the ease in and out of a break lasts: 5 ms.
  private let fadeSamples = 240
  /// After running out, playing starts again once this much is waiting: 60 ms.
  private let resumeSamples = 2_880
  private let samples: UnsafeMutablePointer<Int16>
  private let lock: UnsafeMutablePointer<os_unfair_lock>
  private var start = 0
  private var count = 0
  /// Playing, as opposed to waiting for enough audio to start again.
  private var playing = false
  /// Times playing ran out of audio because Varys sent it too late.
  private var shortfalls = 0

  init(capacity: Int) {
    self.capacity = capacity
    samples = UnsafeMutablePointer<Int16>.allocate(capacity: capacity)
    samples.initialize(repeating: 0, count: capacity)
    lock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
    lock.initialize(to: os_unfair_lock())
  }

  /// Adds samples at the end. Too far ahead, the oldest go.
  func push(_ from: UnsafePointer<Int16>, _ length: Int) {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    var source = from
    var remaining = length
    if remaining > capacity {
      source += remaining - capacity
      remaining = capacity
    }
    let overflow = count + remaining - capacity
    if overflow > 0 {
      start = (start + overflow) % capacity
      count -= overflow
    }
    var end = (start + count) % capacity
    while remaining > 0 {
      let run = min(remaining, capacity - end)
      (samples + end).update(from: source, count: run)
      source += run
      remaining -= run
      count += run
      end = (end + run) % capacity
    }
  }

  /// Moves up to `length` samples into `into` and returns how many. Call with the lock held.
  private func copyOut(_ into: UnsafeMutablePointer<Int16>, _ length: Int) -> Int {
    let total = min(length, count)
    var done = 0
    while done < total {
      let run = min(total - done, capacity - start)
      (into + done).update(from: samples + start, count: run)
      start = (start + run) % capacity
      done += run
    }
    count -= total
    return total
  }

  /// Moves up to `length` samples into `into` and returns how many.
  func take(into: UnsafeMutablePointer<Int16>, _ length: Int) -> Int {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    return copyOut(into, length)
  }

  /// Fills `into` with what plays next. Running out mid-play, it eases the last few
  /// milliseconds down to silence instead of stopping dead, which is heard as a click, and it
  /// waits for a little audio to build up before easing back in.
  func play(into: UnsafeMutablePointer<Int16>, frames: Int) {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    let resuming = !playing
    if resuming {
      if count < max(resumeSamples, frames) {
        into.update(repeating: 0, count: frames)
        return
      }
      playing = true
    }
    let got = copyOut(into, frames)
    if resuming {
      let fade = min(got, fadeSamples)
      for index in 0..<fade {
        into[index] = Int16(Float(into[index]) * Float(index + 1) / Float(fade + 1))
      }
    }
    if got < frames {
      let fade = min(got, fadeSamples)
      for step in 0..<fade {
        let index = got - fade + step
        into[index] = Int16(Float(into[index]) * Float(fade - step) / Float(fade + 1))
      }
      (into + got).update(repeating: 0, count: frames - got)
      playing = false
      shortfalls += 1
    }
  }

  /// What is waiting, and how many times playing has run out so far.
  func report() -> (level: Int, shortfalls: Int) {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    return (count, shortfalls)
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

let ring = Ring(capacity: 48_000 * 2)
/// What the microphone heard, on its way to stdout. The audio thread only copies it here, so
/// writing never holds up what plays.
let heardRing = Ring(capacity: 48_000)
let heardReady = DispatchSemaphore(value: 0)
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
    ring.play(into: first, frames: Int(frames))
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
      heardRing.push(heard, count)
      heardReady.signal()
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

// What the microphone heard, out to Varys.
let writer = Thread {
  let output = FileHandle.standardOutput
  let chunk = UnsafeMutablePointer<Int16>.allocate(capacity: heardCapacity)
  while true {
    heardReady.wait()
    while true {
      let got = heardRing.take(into: chunk, heardCapacity)
      if got == 0 { break }
      output.write(Data(bytes: chunk, count: got * 2))
    }
  }
}
writer.qualityOfService = .userInteractive
writer.start()

// What to play, from stdin.
let reader = Thread {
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
    if bytes.isEmpty { continue }
    var samples = [Int16](repeating: 0, count: bytes.count / 2)
    for index in 0..<samples.count {
      samples[index] = Int16(bitPattern: UInt16(bytes[2 * index]) | UInt16(bytes[2 * index + 1]) << 8)
    }
    samples.withUnsafeBufferPointer { buffer in
      ring.push(buffer.baseAddress!, buffer.count)
    }
  }
}
reader.qualityOfService = .userInteractive
reader.start()

// How much is waiting, so Varys sends just enough, and how often playing ran out.
let levels = FileHandle(fileDescriptor: 3)
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
  let now = ring.report()
  levels.write("level \(now.level) short \(now.shortfalls)\n".data(using: .utf8)!)
}
RunLoop.main.run()
