// Varys's microphone and speaker on a Mac, with the echo cancelling FaceTime uses.
//
// stdin:  what to play, 48 kHz mono PCM16 little-endian.
// stdout: what the microphone hears and what the Mac played at the same moments, 48 kHz PCM16
//         little-endian, as pairs of samples: the microphone first, then the Mac. Varys takes
//         the Mac's own sound (music, a video) back out of the microphone with it.
// fd 3:   "level <samples> short <count>" lines every 50 ms: how much is waiting to be played,
//         and how many times playing has run out because the audio came too late.
// stderr: "ready" once audio runs, then anything worth logging.
//
// It uses the voice processing audio unit directly, with one format for the microphone and the
// speaker, so it also works when they are different devices (AVAudioEngine's voice processing
// fails to start then, with error -10875).
//
// What the Mac plays comes from a Core Audio tap of every app but this one (macOS 14.2 and
// later), which asks once for System Audio Recording. Built without VARYS_MAC_SOUND, or when
// the tap can't run or isn't allowed, the Mac's half of each pair is silence.
//
// `--microphone <uid>` and `--speaker <uid>` use those devices instead of the Mac's default
// ones. stderr says "devices <json>" with the Mac's microphones and speakers at the start and
// whenever they change; `--list` says it once and exits, without asking for the microphone.
//
// Exits when stdin closes, with code 1 when voice processing can't run here, 2 without
// microphone access, and 3 when the devices it uses change, so Varys starts it again.

import AVFoundation
import AudioToolbox
import CoreAudio
import Foundation
import os

func say(_ line: String) {
  FileHandle.standardError.write("\(line)\n".data(using: .utf8)!)
}

/// The Mac's audio devices as one JSON array: each with its uid, name, and whether it has a
/// microphone (input) or a speaker (output). Hidden devices and the private ones a program
/// makes for itself are left out.
func audioDevices() -> [[String: Any]] {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyDevices,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  let system = AudioObjectID(kAudioObjectSystemObject)
  guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return [] }
  var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return [] }
  return ids.compactMap { id -> [String: Any]? in
    if numberProperty(id, kAudioDevicePropertyIsHidden) == 1 || isPrivateAggregate(id) {
      return nil
    }
    guard let uid = stringProperty(id, kAudioDevicePropertyDeviceUID),
      let name = stringProperty(id, kAudioObjectPropertyName)
    else { return nil }
    // Voice processing's own, should its private mark ever be unreadable.
    if name.hasPrefix("VPAUAggregateAudioDevice") { return nil }
    let input = channels(id, kAudioObjectPropertyScopeInput) > 0
    let output = channels(id, kAudioObjectPropertyScopeOutput) > 0
    if !input && !output { return nil }
    return ["uid": uid, "name": name, "input": input, "output": output]
  }
}

/// Whether this is an aggregate device a program made for itself and only it can see, such as
/// the one voice processing makes while Varys listens (VPAUAggregateAudioDevice) or Varys's
/// own for hearing the Mac. Aggregate and multi-output devices made in Audio MIDI Setup aren't
/// private, so they stay.
func isPrivateAggregate(_ id: AudioObjectID) -> Bool {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioAggregateDevicePropertyComposition,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  guard AudioObjectHasProperty(id, &address) else { return false }
  var value: Unmanaged<CFDictionary>?
  var size = UInt32(MemoryLayout<Unmanaged<CFDictionary>?>.size)
  guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr,
    let composition = value?.takeRetainedValue() as? [String: Any]
  else { return false }
  return (composition[kAudioAggregateDeviceIsPrivateKey] as? NSNumber)?.boolValue == true
}

func stringProperty(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
  var address = AudioObjectPropertyAddress(
    mSelector: selector,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var value: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr,
    let text = value?.takeRetainedValue()
  else { return nil }
  return text as String
}

func numberProperty(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) -> UInt32? {
  var address = AudioObjectPropertyAddress(
    mSelector: selector,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var value: UInt32 = 0
  var size = UInt32(MemoryLayout<UInt32>.size)
  guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr else { return nil }
  return value
}

func channels(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioDevicePropertyStreamConfiguration,
    mScope: scope,
    mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(id, &address, 0, nil, &size) == noErr, size > 0 else {
    return 0
  }
  let list = UnsafeMutableRawPointer.allocate(
    byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
  defer { list.deallocate() }
  guard AudioObjectGetPropertyData(id, &address, 0, nil, &size, list) == noErr else { return 0 }
  let buffers = UnsafeMutableAudioBufferListPointer(list.assumingMemoryBound(to: AudioBufferList.self))
  return buffers.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func sayDevices() {
  let json = (try? JSONSerialization.data(withJSONObject: audioDevices(), options: [.sortedKeys]))
    .flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
  say("devices \(json)")
}

/// The value after `flag` on the command line, if there is one.
func argument(_ flag: String) -> String? {
  let args = CommandLine.arguments
  guard let at = args.firstIndex(of: flag), at + 1 < args.count else { return nil }
  return args[at + 1]
}

/// The device with this uid, if the Mac has it now.
func deviceWith(uid: String) -> AudioObjectID? {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var cfUid = uid as CFString
  var id = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  let status = withUnsafeMutablePointer(to: &cfUid) { pointer in
    AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject), &address,
      UInt32(MemoryLayout<CFString>.size), pointer, &size, &id)
  }
  return status == noErr && id != kAudioObjectUnknown ? id : nil
}

if CommandLine.arguments.contains("--list") {
  sayDevices()
  exit(0)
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

/// What the Mac plays, kept by position so each piece the microphone hears can be paired with
/// what was playing at the time, sample for sample. The tap and the microphone run on their own
/// clocks and threads, so the pairing keeps a little of the Mac's sound in hand, and lines the
/// two up again only when they drift far apart.
final class Reference {
  let capacity: Int
  /// The microphone's piece pairs with the Mac's sound that ends this far before the newest.
  private let lead = 512
  /// Further off than this, the two are lined up again.
  private let tooFar = 2_400
  private let samples: UnsafeMutablePointer<Int16>
  private let lock: UnsafeMutablePointer<os_unfair_lock>
  /// Samples written in all, and the position the microphone's next sample pairs with.
  private var written = 0
  private var next = -1
  /// Pieces the microphone took while the tap wrote nothing: a while of that means it stopped.
  private var writtenBefore = 0
  private var idle = 0

  init(capacity: Int) {
    self.capacity = capacity
    samples = UnsafeMutablePointer<Int16>.allocate(capacity: capacity)
    samples.initialize(repeating: 0, count: capacity)
    lock = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
    lock.initialize(to: os_unfair_lock())
  }

  func push(_ from: UnsafePointer<Int16>, _ length: Int) {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    for index in 0..<length {
      samples[(written + index) % capacity] = from[index]
    }
    written += length
  }

  /// Fills `into` with what the Mac played while the microphone heard its next `length` samples.
  func pair(into: UnsafeMutablePointer<Int16>, _ length: Int) {
    os_unfair_lock_lock(lock)
    defer { os_unfair_lock_unlock(lock) }
    idle = written == writtenBefore ? idle + 1 : 0
    writtenBefore = written
    if written == 0 || idle > 4 {
      // Nothing from the tap, yet or for a while: silence, and pair up afresh once it is back.
      next = -1
      into.update(repeating: 0, count: length)
      return
    }
    let ahead = written - next
    if next < 0 || ahead > length + lead + tooFar || ahead < length - tooFar {
      next = max(0, written - length - lead)
    }
    for index in 0..<length {
      let position = next + index
      into[index] =
        position < written && position >= written - capacity ? samples[position % capacity] : 0
    }
    next += length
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
/// What the Mac plays, from the tap, to pair with what the microphone hears.
let reference = Reference(capacity: 48_000)
/// What the microphone heard and what the Mac played, in pairs, on their way to stdout. The
/// audio thread only copies them here, so writing never holds up what plays. Pairs are always
/// pushed and taken whole, as the capacity and every length are even.
let heardRing = Ring(capacity: 48_000 * 2)
let heardReady = DispatchSemaphore(value: 0)
/// Where the microphone's audio is rendered into; far more than one callback ever asks for.
let heardCapacity = 16_384
let heard = UnsafeMutablePointer<Int16>.allocate(capacity: heardCapacity)
let played = UnsafeMutablePointer<Int16>.allocate(capacity: heardCapacity)
let pairs = UnsafeMutablePointer<Int16>.allocate(capacity: heardCapacity * 2)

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
      reference.pair(into: played, count)
      for index in 0..<count {
        pairs[2 * index] = heard[index]
        pairs[2 * index + 1] = played[index]
      }
      heardRing.push(pairs, count * 2)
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

// The microphone and speaker picked in Varys, if any; the Mac's default ones otherwise.
let pickedMicrophone = argument("--microphone")
let pickedSpeaker = argument("--speaker")
for (uid, element, what) in [
  (pickedMicrophone, microphone, "microphone"), (pickedSpeaker, speaker, "speaker"),
] {
  guard let uid = uid else { continue }
  guard var device = deviceWith(uid: uid) else {
    say("the \(what) \(uid) isn't connected; using the Mac's default \(what)")
    continue
  }
  let status = AudioUnitSetProperty(
    unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, element, &device,
    UInt32(MemoryLayout<AudioObjectID>.size))
  if status != noErr {
    say("could not use the \(what) \(uid) (\(status)); using the Mac's default \(what)")
  }
}

check(AudioUnitInitialize(unit), "starting voice processing")
check(AudioOutputUnitStart(unit), "starting the microphone and speaker")

// A different default microphone or speaker, as when headphones come in, for the side that
// follows the Mac's default.
var followed: [AudioObjectPropertySelector] = []
if pickedMicrophone == nil { followed.append(kAudioHardwarePropertyDefaultInputDevice) }
if pickedSpeaker == nil { followed.append(kAudioHardwarePropertyDefaultOutputDevice) }
for selector in followed {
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
// Devices that come and go, as Bluetooth headphones do: Varys hears of them, and a picked one
// that comes or goes means starting again, so it is used, or the default is.
var devicesAddress = AudioObjectPropertyAddress(
  mSelector: kAudioHardwarePropertyDevices,
  mScope: kAudioObjectPropertyScopeGlobal,
  mElement: kAudioObjectPropertyElementMain)
let pickedPresent = { [pickedMicrophone, pickedSpeaker].compactMap { $0 }.map { deviceWith(uid: $0) != nil } }
let pickedAtStart = pickedPresent()
AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &devicesAddress, nil) {
  _, _ in
  sayDevices()
  if pickedPresent() != pickedAtStart {
    say("the Mac's audio devices changed")
    exit(3)
  }
}
sayDevices()
say("ready")

#if VARYS_MAC_SOUND
/// The tap's audio, as it arrives, turned into 48 kHz samples for `reference`.
let tapCapacity = 16_384
let tapMono = UnsafeMutablePointer<Float>.allocate(capacity: tapCapacity)
let tapSamples = UnsafeMutablePointer<Int16>.allocate(capacity: tapCapacity * 4)
/// The tap's own rate, and where the next 48 kHz sample falls between the last one it sent
/// (position 0) and the newest (position `count`).
var tapRate = 48_000.0
var tapPosition = 1.0
var tapLast: Float = 0
/// The tap has sent something other than silence, so playing sound is reaching Varys.
var tapHeardSound = false

/// Takes one piece of the tap's audio: averaged to one channel and brought to 48 kHz.
func tapHeard(_ input: UnsafePointer<AudioBufferList>) {
  let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
  var frames = 0
  for buffer in buffers {
    let channels = max(1, Int(buffer.mNumberChannels))
    frames = max(frames, Int(buffer.mDataByteSize) / (4 * channels))
  }
  frames = min(frames, tapCapacity)
  if frames == 0 { return }
  tapMono.update(repeating: 0, count: frames)
  var channelCount = 0
  for buffer in buffers {
    guard let data = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
    let channels = max(1, Int(buffer.mNumberChannels))
    let available = min(frames, Int(buffer.mDataByteSize) / (4 * channels))
    for frame in 0..<available {
      for channel in 0..<channels {
        tapMono[frame] += data[frame * channels + channel]
      }
    }
    channelCount += channels
  }
  if channelCount == 0 { return }
  let scale = 1 / Float(channelCount)
  var made = 0
  let step = tapRate / 48_000.0
  // Linear steps between samples, from the last one of the previous piece on.
  while tapPosition <= Double(frames) && made < tapCapacity * 4 {
    let index = Int(tapPosition)
    let fraction = Float(tapPosition - Double(index))
    let before = index == 0 ? tapLast : tapMono[index - 1] * scale
    let after = index >= frames ? before : tapMono[index] * scale
    let value = max(-1, min(1, before + (after - before) * fraction))
    tapSamples[made] = Int16(value * 32_767)
    if tapSamples[made] != 0 { tapHeardSound = true }
    made += 1
    tapPosition += step
  }
  tapPosition -= Double(frames)
  tapLast = tapMono[frames - 1] * scale
  reference.push(tapSamples, made)
}

/// This program as Core Audio knows it, so the tap leaves out Varys's own voice, which the echo
/// cancelling already takes care of.
@available(macOS 14.2, *)
func ownProcess() -> AudioObjectID {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var pid = getpid()
  var object = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  let status = AudioObjectGetPropertyData(
    AudioObjectID(kAudioObjectSystemObject), &address, UInt32(MemoryLayout<pid_t>.size), &pid,
    &size, &object)
  return status == noErr ? object : AudioObjectID(kAudioObjectUnknown)
}

/// Whether any other app is sending sound to an output right now.
@available(macOS 14.2, *)
func othersPlaying(except own: AudioObjectID) -> Bool {
  let system = AudioObjectID(kAudioObjectSystemObject)
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyProcessObjectList,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  if AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) != noErr { return false }
  var processes = [AudioObjectID](
    repeating: AudioObjectID(kAudioObjectUnknown), count: Int(size) / MemoryLayout<AudioObjectID>.size)
  if AudioObjectGetPropertyData(system, &address, 0, nil, &size, &processes) != noErr { return false }
  for process in processes where process != own {
    var running = AudioObjectPropertyAddress(
      mSelector: kAudioProcessPropertyIsRunningOutput,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain)
    var value: UInt32 = 0
    var valueSize = UInt32(MemoryLayout<UInt32>.size)
    if AudioObjectGetPropertyData(process, &running, 0, nil, &valueSize, &value) == noErr && value != 0 {
      return true
    }
  }
  return false
}

/// Starts hearing what every other app plays, through a private tap in a private aggregate
/// device, as Apple's "Capturing system audio with Core Audio taps" describes. Says why not
/// when it can't; Varys then works as before, without taking the Mac's sound out.
@available(macOS 14.2, *)
func hearTheMac() {
  var own = ownProcess()
  var tries = 0
  while own == AudioObjectID(kAudioObjectUnknown) && tries < 20 {
    Thread.sleep(forTimeInterval: 0.1)
    own = ownProcess()
    tries += 1
  }
  if own == AudioObjectID(kAudioObjectUnknown) {
    say("can't hear what the Mac plays: Core Audio doesn't list this program yet")
    return
  }
  let tapDescription = CATapDescription(monoGlobalTapButExcludeProcesses: [own])
  tapDescription.name = "Varys"
  tapDescription.isPrivate = true
  tapDescription.muteBehavior = .unmuted
  var tap = AudioObjectID(kAudioObjectUnknown)
  var status = AudioHardwareCreateProcessTap(tapDescription, &tap)
  if status != noErr {
    say("can't hear what the Mac plays: making the tap failed (\(status))")
    return
  }

  var formatAddress = AudioObjectPropertyAddress(
    mSelector: kAudioTapPropertyFormat,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var tapFormat = AudioStreamBasicDescription()
  var formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
  status = AudioObjectGetPropertyData(tap, &formatAddress, 0, nil, &formatSize, &tapFormat)
  let isFloat = (tapFormat.mFormatFlags & kAudioFormatFlagIsFloat) != 0
  if status != noErr || tapFormat.mFormatID != kAudioFormatLinearPCM || !isFloat
    || tapFormat.mBitsPerChannel != 32 || tapFormat.mSampleRate < 16_000
  {
    say("can't hear what the Mac plays: its sound comes in a form Varys doesn't read")
    AudioHardwareDestroyProcessTap(tap)
    return
  }
  tapRate = tapFormat.mSampleRate

  let aggregate: [String: Any] = [
    kAudioAggregateDeviceNameKey: "Varys hears the Mac",
    kAudioAggregateDeviceUIDKey: UUID().uuidString,
    kAudioAggregateDeviceSubDeviceListKey: [] as CFArray,
    kAudioAggregateDeviceIsPrivateKey: true,
    kAudioAggregateDeviceIsStackedKey: false,
  ]
  var device = AudioObjectID(kAudioObjectUnknown)
  status = AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &device)
  if status != noErr {
    say("can't hear what the Mac plays: making its device failed (\(status))")
    AudioHardwareDestroyProcessTap(tap)
    return
  }

  var uidAddress = AudioObjectPropertyAddress(
    mSelector: kAudioTapPropertyUID,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var uidSize = UInt32(MemoryLayout<CFString>.stride)
  var uid: CFString = tapDescription.uuid.uuidString as CFString
  _ = withUnsafeMutablePointer(to: &uid) { pointer in
    AudioObjectGetPropertyData(tap, &uidAddress, 0, nil, &uidSize, pointer)
  }
  var listAddress = AudioObjectPropertyAddress(
    mSelector: kAudioAggregateDevicePropertyTapList,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  let taps = [uid] as CFArray
  status = withUnsafePointer(to: taps) { pointer in
    AudioObjectSetPropertyData(
      device, &listAddress, 0, nil, UInt32(MemoryLayout<CFArray>.stride), pointer)
  }
  if status != noErr {
    say("can't hear what the Mac plays: adding the tap failed (\(status))")
    AudioHardwareDestroyAggregateDevice(device)
    AudioHardwareDestroyProcessTap(tap)
    return
  }

  // Small pieces, so the Mac's sound arrives about as often as the microphone's.
  var bufferAddress = AudioObjectPropertyAddress(
    mSelector: kAudioDevicePropertyBufferFrameSize,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var bufferFrames: UInt32 = 256
  _ = AudioObjectSetPropertyData(
    device, &bufferAddress, 0, nil, UInt32(MemoryLayout<UInt32>.size), &bufferFrames)

  var procedure: AudioDeviceIOProcID?
  status = AudioDeviceCreateIOProcID(
    device,
    { _, _, input, _, _, _, _ -> OSStatus in
      tapHeard(input)
      return noErr
    },
    nil, &procedure)
  if status == noErr {
    // The first time, macOS asks whether this may record the Mac's sound.
    status = AudioDeviceStart(device, procedure)
  }
  if status != noErr {
    say("can't hear what the Mac plays: starting the tap failed (\(status))")
    AudioHardwareDestroyAggregateDevice(device)
    AudioHardwareDestroyProcessTap(tap)
    return
  }
  say("hearing what the Mac plays, to keep it out of what Varys hears")

  // Without System Audio Recording allowed, the tap only ever sends silence. Say so once if
  // other apps play for a while and none of it arrives.
  var silentSeconds = 0
  while !tapHeardSound {
    Thread.sleep(forTimeInterval: 1)
    silentSeconds = othersPlaying(except: own) ? silentSeconds + 1 : 0
    if silentSeconds == 30 {
      say(
        "other apps are playing but Varys hears none of it: if music or a video is on, allow "
          + "System Audio Recording for your terminal app in System Settings, Privacy & Security, "
          + "Screen & System Audio Recording, and start Varys again")
      return
    }
  }
}

if #available(macOS 14.2, *) {
  Thread.detachNewThread { hearTheMac() }
}
#endif

// What the microphone heard, out to Varys.
let writer = Thread {
  let output = FileHandle.standardOutput
  let chunk = UnsafeMutablePointer<Int16>.allocate(capacity: heardCapacity * 2)
  while true {
    heardReady.wait()
    while true {
      let got = heardRing.take(into: chunk, heardCapacity * 2)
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
