// Varys's eyes on a Mac: the Mac's own camera, without a browser tab.
//
// stdout: JPEG pictures, one after the other, as an MJPEG stream sends them: a few a second,
//         scaled down to look at, as a phone's page sends them.
// stderr: "devices <json>" with the Mac's cameras at the start, "ready" once pictures come,
//         then anything worth logging.
//
// `--camera <name or id>` uses that camera rather than the Mac's default one; a name may be
// part of the camera's name ("FaceTime", "iPhone"). `--fps <n>` sets how many pictures a second
// (3 unless said), `--width <px>` how wide at most (640). `--list` says the cameras on stdout,
// as one JSON line, and exits without asking for the camera. `--ask` only asks for the camera,
// as `varys camera on` does while the user is at the terminal, and exits.
//
// It uses AVFoundation, as OBS's Mac camera source does, rather than ffmpeg's avfoundation
// input, which needs ffmpeg installed and a frame rate the camera supports exactly.
//
// Exits with code 2 without camera access, 3 when there is no camera or the one it uses goes
// away, so Varys starts it again, and when Varys stops reading its pictures.

import AVFoundation
import CoreImage
import ImageIO
import Foundation

func say(_ line: String) {
  FileHandle.standardError.write("\(line)\n".data(using: .utf8)!)
}

var cameraWanted: String?
var picturesPerSecond = 3.0
var widest = 640.0
var listOnly = false
var askOnly = false
var arguments = CommandLine.arguments.dropFirst().makeIterator()
while let argument = arguments.next() {
  switch argument {
  case "--camera": cameraWanted = arguments.next()
  case "--fps": picturesPerSecond = max(0.2, min(15, Double(arguments.next() ?? "") ?? 3))
  case "--width": widest = max(160, min(1920, Double(arguments.next() ?? "") ?? 640))
  case "--list": listOnly = true
  case "--ask": askOnly = true
  default:
    say("unknown argument \(argument)")
    exit(64)
  }
}

/// The Mac's cameras: the built-in one, USB and other external ones, and an iPhone nearby.
func cameras() -> [AVCaptureDevice] {
  var types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera]
  if #available(macOS 14.0, *) {
    types += [.external, .continuityCamera]
  } else {
    types += [.externalUnknown]
  }
  return AVCaptureDevice.DiscoverySession(
    deviceTypes: types, mediaType: .video, position: .unspecified
  ).devices
}

func camerasJson() -> String {
  let list = cameras().map { ["id": $0.uniqueID, "name": $0.localizedName] }
  guard let data = try? JSONSerialization.data(withJSONObject: list),
    let text = String(data: data, encoding: .utf8)
  else { return "[]" }
  return text
}

if listOnly {
  print(camerasJson())
  exit(0)
}

/// Asks for the camera the first time; macOS remembers the answer for the terminal app.
func cameraAllowed() -> Bool {
  switch AVCaptureDevice.authorizationStatus(for: .video) {
  case .authorized: return true
  case .notDetermined:
    let answered = DispatchSemaphore(value: 0)
    var granted = false
    AVCaptureDevice.requestAccess(for: .video) { yes in
      granted = yes
      answered.signal()
    }
    answered.wait()
    return granted
  default: return false
  }
}

if !cameraAllowed() {
  say("camera access denied: allow it for your terminal in System Settings, Privacy & Security, Camera")
  exit(2)
}
if askOnly { exit(0) }

say("devices \(camerasJson())")

/// The camera asked for, by id or by (part of) its name, or else the Mac's default one.
func pickCamera() -> AVCaptureDevice? {
  let all = cameras()
  if let wanted = cameraWanted?.lowercased(), !wanted.isEmpty {
    if let exact = all.first(where: { $0.uniqueID.lowercased() == wanted || $0.localizedName.lowercased() == wanted }) {
      return exact
    }
    if let near = all.first(where: { $0.localizedName.lowercased().contains(wanted) }) { return near }
    say("no camera called \(cameraWanted!) here; using the default one")
  }
  return AVCaptureDevice.default(for: .video) ?? all.first
}

guard let camera = pickCamera() else {
  say("no camera found on this Mac")
  exit(3)
}

let session = AVCaptureSession()
session.beginConfiguration()
for preset in [AVCaptureSession.Preset.hd1280x720, .high] where session.canSetSessionPreset(preset) {
  session.sessionPreset = preset
  break
}
guard let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input) else {
  say("could not open \(camera.localizedName); another app may be using it")
  exit(3)
}
session.addInput(input)

/// Turns frames into JPEG pictures, at most `picturesPerSecond` of them, and writes them out.
final class Pictures: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
  let context = CIContext(options: [.cacheIntermediates: false])
  let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
  let output = FileHandle.standardOutput
  var lastAt = 0.0
  var ready = false

  func captureOutput(
    _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
    from connection: AVCaptureConnection
  ) {
    let now = ProcessInfo.processInfo.systemUptime
    if now - lastAt < 1 / picturesPerSecond { return }
    // Varys went away: nobody reads the pictures any more.
    if getppid() == 1 { exit(0) }
    guard let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    lastAt = now
    var image = CIImage(cvPixelBuffer: pixels)
    let scale = min(1, widest / image.extent.width)
    if scale < 1 {
      image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    }
    let options = [
      CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.7
    ]
    guard let jpeg = context.jpegRepresentation(of: image, colorSpace: colorSpace, options: options)
    else { return }
    self.output.write(jpeg)
    if !ready {
      ready = true
      say("ready")
    }
  }
}

let pictures = Pictures()
let frames = AVCaptureVideoDataOutput()
frames.alwaysDiscardsLateVideoFrames = true
frames.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
frames.setSampleBufferDelegate(pictures, queue: DispatchQueue(label: "varys.camera.frames"))
guard session.canAddOutput(frames) else {
  say("could not take pictures from \(camera.localizedName)")
  exit(3)
}
session.addOutput(frames)
session.commitConfiguration()

NotificationCenter.default.addObserver(
  forName: .AVCaptureDeviceWasDisconnected, object: camera, queue: nil
) { _ in
  say("\(camera.localizedName) went away")
  exit(3)
}
NotificationCenter.default.addObserver(
  forName: .AVCaptureSessionRuntimeError, object: session, queue: nil
) { note in
  let error = note.userInfo?[AVCaptureSessionErrorKey] as? NSError
  say("the camera stopped: \(error?.localizedDescription ?? "unknown error")")
  exit(3)
}
// Writing to Varys after it went away ends the helper, rather than a signal it can't catch.
signal(SIGPIPE, SIG_DFL)

session.startRunning()
say("using \(camera.localizedName)")
RunLoop.main.run()
