// Varys's hands on a Mac: reads what the app in front shows and presses, scrolls and types in
// it, the way Voice Control and screen readers do, through the Mac's accessibility interface
// rather than pictures of the screen.
//
// stdin:  one JSON request a line, e.g. {"id":1,"do":"elements","max":120}.
// stdout: one JSON answer a line, with the request's id, e.g. {"id":1,"ok":true,...}, or
//         {"id":1,"ok":false,"error":"..."}.
//
// Requests:
//   trusted                       whether macOS lets it read and press things (Accessibility)
//   front                         the app in front, its window and the focused field
//   elements {max}                what can be pressed, typed in or read in the front window,
//                                 numbered from 1 in the answer; the numbers are kept until the
//                                 next `elements`
//   press {index}                 presses element `index`: a button is pressed, a field gets
//                                 the cursor, a row is chosen
//   scroll {dx, dy, index?}       scrolls by pages (most of what shows), over element `index`
//                                 or the front window; dy > 0 scrolls up, toward the top
//   keys {key, mods, repeat}      presses a key, e.g. "l" with ["cmd"], or "pagedown"
//   type {text}                   types text where the cursor is
//   activate {app}                brings a running app to the front by its name
//   aim {app}                     finds a running app by its name, for its pid
//
// elements, press, scroll, keys and type with a pid act in that app where it is, behind the
// window in front, without bringing it forward; each request says it, so a helper started again
// mid-run never acts in the user's window instead.
//
// It runs until stdin closes. It needs Accessibility for the app Varys runs in, which macOS
// asks about once; without it, every request but `trusted` answers with the error "untrusted".

import AppKit
import ApplicationServices
import Carbon.HIToolbox
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func answer(_ fields: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: fields),
    let line = String(data: data, encoding: .utf8)
  else { return }
  print(line)
}

// MARK: Reading the accessibility tree

/// A hung app answers no question for this long, rather than macOS's own 6 seconds.
AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.75)

let fieldNames = [
  "AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXValue", "AXEnabled", "AXFocused",
  "AXPosition", "AXSize", "AXChildren", "AXPlaceholderValue",
]

/// One element's attributes, read in one go, as screen readers do: each question is a round
/// trip to the app.
func attributes(_ element: AXUIElement) -> [String: AnyObject] {
  var values: CFArray?
  let status = AXUIElementCopyMultipleAttributeValues(
    element, fieldNames as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values)
  guard status == .success, let list = values as? [AnyObject] else { return [:] }
  var read: [String: AnyObject] = [:]
  for (name, value) in zip(fieldNames, list) {
    // A value it couldn't read comes back as an error value.
    if CFGetTypeID(value) == AXValueGetTypeID() && AXValueGetType(value as! AXValue) == .axError {
      continue
    }
    read[name] = value
  }
  return read
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func text(_ value: AnyObject?) -> String? {
  guard let string = value as? String else { return nil }
  let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : trimmed
}

func frame(_ read: [String: AnyObject]) -> CGRect? {
  guard let position = read["AXPosition"], let size = read["AXSize"],
    CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
  else { return nil }
  var point = CGPoint.zero
  var extent = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
    AXValueGetValue(size as! AXValue, .cgSize, &extent)
  else { return nil }
  return CGRect(origin: point, size: extent)
}

func frameOf(_ element: AXUIElement) -> CGRect? {
  var read: [String: AnyObject] = [:]
  read["AXPosition"] = attribute(element, "AXPosition")
  read["AXSize"] = attribute(element, "AXSize")
  return frame(read)
}

/// Roles a user presses, types in or picks.
let actionable: Set<String> = [
  "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
  "AXPopUpButton", "AXMenuButton", "AXComboBox", "AXSlider", "AXMenuItem", "AXTab",
  "AXDisclosureTriangle", "AXRow", "AXIncrementor", "AXSearchField", "AXCell",
]
/// Roles that clip what is inside them: what is scrolled out of them isn't on screen.
let clipping: Set<String> = ["AXScrollArea", "AXWebArea"]
/// Roles a user types in: pressing one puts the cursor there.
let typedIn: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]

/// The words in an element when it has no title of its own, as a link or a row shows them.
func innerText(_ element: AXUIElement, depth: Int = 0) -> String? {
  guard depth < 4, let children = attribute(element, "AXChildren") as? [AXUIElement] else {
    return nil
  }
  var words: [String] = []
  for child in children.prefix(8) {
    let role = text(attribute(child, "AXRole"))
    if role == "AXStaticText" || role == "AXHeading" {
      if let value = text(attribute(child, "AXValue")) ?? text(attribute(child, "AXTitle")) {
        words.append(value)
      }
    } else if let inner = innerText(child, depth: depth + 1) {
      words.append(inner)
    }
    if words.joined(separator: " ").count > 80 { break }
  }
  let joined = words.joined(separator: " ")
  return joined.isEmpty ? nil : String(joined.prefix(100))
}

struct Found {
  let element: AXUIElement
  let fields: [String: Any]
}

/// What the last `elements` listed, so `press` and `scroll` can name one by its number.
var listed: [AXUIElement] = []

func appElement(_ pid: pid_t) -> AXUIElement {
  let app = AXUIElementCreateApplication(pid)
  // Electron apps build their tree only for assistive apps that ask this way.
  AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  return app
}

func frontPid() -> pid_t? {
  if let focused = attribute(AXUIElementCreateSystemWide(), "AXFocusedApplication"),
    CFGetTypeID(focused) == AXUIElementGetTypeID()
  {
    var pid: pid_t = 0
    if AXUIElementGetPid(focused as! AXUIElement, &pid) == .success { return pid }
  }
  return NSWorkspace.shared.frontmostApplication?.processIdentifier
}

func frontWindow(_ app: AXUIElement) -> AXUIElement? {
  for name in ["AXFocusedWindow", "AXMainWindow"] {
    if let window = attribute(app, name), CFGetTypeID(window) == AXUIElementGetTypeID() {
      return (window as! AXUIElement)
    }
  }
  return (attribute(app, "AXWindows") as? [AXUIElement])?.first
}

/// The app the request being handled acts in behind the user's window, if it names one.
var aimed: pid_t?

/// The app the moves go to: the one aimed at, else the one in front.
func targetPid() -> pid_t? {
  if let pid = aimed {
    // An app that quit leaves nothing to act in, never the window in front instead.
    return NSRunningApplication(processIdentifier: pid) == nil ? nil : pid
  }
  return frontPid()
}

func describeFront() -> [String: Any] {
  guard let pid = frontPid() else { return [:] }
  return describe(pid)
}

func describe(_ pid: pid_t) -> [String: Any] {
  var fields: [String: Any] = [:]
  let running = NSRunningApplication(processIdentifier: pid)
  fields["app"] = running?.localizedName ?? "pid \(pid)"
  let app = appElement(pid)
  if let window = frontWindow(app) {
    fields["window"] = text(attribute(window, "AXTitle")) ?? ""
  }
  if let focused = attribute(app, "AXFocusedUIElement"),
    CFGetTypeID(focused) == AXUIElementGetTypeID()
  {
    let element = focused as! AXUIElement
    let read = attributes(element)
    if let role = text(read["AXRole"]), typedIn.contains(role) {
      fields["focused"] =
        text(read["AXTitle"]) ?? text(read["AXDescription"]) ?? text(read["AXPlaceholderValue"])
        ?? role
    }
  }
  return fields
}

/// Lists what can be pressed, typed in or picked in the front window, or the window of the app
/// aimed at, top to bottom as it is laid out, only what is on screen, and at most `max`.
func elements(max: Int) -> [String: Any] {
  listed = []
  guard let pid = targetPid() else { return ["elements": []] }
  var fields = describe(pid)
  guard let window = frontWindow(appElement(pid)) else {
    fields["elements"] = []
    return fields
  }
  let started = Date()
  var found: [Found] = []
  var visited = 0
  let screen = frameOf(window) ?? CGRect(x: -1e6, y: -1e6, width: 2e6, height: 2e6)

  func visit(_ element: AXUIElement, clip: CGRect, depth: Int) {
    if found.count >= max || visited >= 6000 || depth > 60 { return }
    if Date().timeIntervalSince(started) > 2.0 { return }
    visited += 1
    let read = attributes(element)
    let role = text(read["AXRole"]) ?? ""
    let subrole = text(read["AXSubrole"])
    let box = frame(read)
    var inner = clip
    if let box = box, box.width > 0, box.height > 0 {
      // Whatever is outside what is shown is scrolled away, and so is all that it holds.
      if !box.intersects(clip) && role != "AXWindow" { return }
      if clipping.contains(role) { inner = clip.intersection(box) }
    }
    let kind = subrole == "AXSearchField" ? "AXSearchField" : role
    if actionable.contains(kind), let box = box, box.width > 1, box.height > 1,
      box.intersects(clip)
    {
      var name =
        text(read["AXTitle"]) ?? text(read["AXDescription"]) ?? text(read["AXPlaceholderValue"])
      if name == nil && !typedIn.contains(kind) { name = innerText(element) }
      var item: [String: Any] = [
        "role": kind, "x": Int(box.midX), "y": Int(box.midY), "w": Int(box.width),
        "h": Int(box.height),
      ]
      if let name = name { item["name"] = String(name.prefix(100)) }
      // A password field's value is never read, even as the dots it shows.
      if subrole != "AXSecureTextField", let value = read["AXValue"] {
        if let string = text(value) {
          item["value"] = String(string.prefix(80))
        } else if let number = value as? NSNumber, kind != "AXRow", kind != "AXCell" {
          item["value"] = number.stringValue
        }
      }
      if (read["AXEnabled"] as? Bool) == false { item["disabled"] = true }
      if (read["AXFocused"] as? Bool) == true { item["focused"] = true }
      // A row or a cell with nothing to read in it is only layout.
      if !((kind == "AXRow" || kind == "AXCell") && name == nil) {
        found.append(Found(element: element, fields: item))
      }
      // A button's insides are its label, not more buttons.
      if kind != "AXRow" && kind != "AXCell" { return }
    }
    if let children = read["AXChildren"] as? [AXUIElement] {
      for child in children { visit(child, clip: inner, depth: depth + 1) }
    }
  }

  visit(window, clip: screen, depth: 0)
  listed = found.map { $0.element }
  fields["elements"] = found.map { $0.fields }
  if found.count >= max { fields["more"] = true }
  return fields
}

// MARK: Acting

let source = CGEventSource(stateID: .hidSystemState)

/// Sends a key event to the app aimed at, where it is, or to whatever is in front.
func post(_ event: CGEvent?) {
  if let pid = aimed {
    event?.postToPid(pid)
  } else {
    event?.post(tap: .cghidEventTap)
  }
}

func moveMouse(to point: CGPoint) {
  CGWarpMouseCursorPosition(point)
  CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point,
    mouseButton: .left)?.post(tap: .cghidEventTap)
}

func click(at point: CGPoint) {
  moveMouse(to: point)
  CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point,
    mouseButton: .left)?.post(tap: .cghidEventTap)
  usleep(40_000)
  CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point,
    mouseButton: .left)?.post(tap: .cghidEventTap)
}

func element(_ index: Int?) -> AXUIElement? {
  guard let index = index, index >= 1, index <= listed.count else { return nil }
  return listed[index - 1]
}

/// Presses the way the element itself is meant to be used, and clicks it only when it has no
/// such way: a press moves neither the pointer nor the focus.
func press(_ index: Int) -> [String: Any] {
  guard let target = element(index) else { return ["ok": false, "error": "no such element"] }
  let role = text(attribute(target, "AXRole")) ?? ""
  let subrole = text(attribute(target, "AXSubrole"))
  if typedIn.contains(role) || subrole == "AXSearchField" {
    if AXUIElementSetAttributeValue(target, "AXFocused" as CFString, kCFBooleanTrue) == .success {
      return ["ok": true, "how": "focused"]
    }
  } else if role == "AXRow" || role == "AXCell" {
    if AXUIElementSetAttributeValue(target, "AXSelected" as CFString, kCFBooleanTrue) == .success {
      return ["ok": true, "how": "selected"]
    }
  } else if AXUIElementPerformAction(target, "AXPress" as CFString) == .success {
    return ["ok": true, "how": "pressed"]
  }
  // A click lands on whatever is on top there, which behind the user's window is their own.
  if aimed != nil {
    return ["ok": false, "error": "it can't be pressed without bringing its app forward"]
  }
  guard let box = frameOf(target), box.width > 0 else {
    return ["ok": false, "error": "it can't be pressed"]
  }
  click(at: CGPoint(x: box.midX, y: box.midY))
  return ["ok": true, "how": "clicked"]
}

/// Scrolls with the wheel over the element or the middle of the front window, where the wheel
/// takes effect: macOS scrolls what is under the pointer. Small steps, as a trackpad sends them,
/// so pages that animate scrolling follow.
func scroll(pagesX: Double, pagesY: Double, index: Int?) -> [String: Any] {
  if aimed != nil {
    return ["ok": false, "error": "scrolling needs its app in front"]
  }
  var over: CGRect?
  if let target = element(index) {
    over = frameOf(target)
  } else if let pid = frontPid(), let window = frontWindow(appElement(pid)) {
    over = frameOf(window)
  }
  guard let box = over else { return ["ok": false, "error": "no window in front"] }
  moveMouse(to: CGPoint(x: box.midX, y: box.midY))
  usleep(20_000)
  // A page is most of what shows, so a line or two stays in view to read on from.
  let dx = Int(pagesX * 0.8 * Double(box.width))
  let dy = Int(pagesY * 0.8 * Double(box.height))
  let steps = max(1, (max(abs(dx), abs(dy)) + 59) / 60)
  for step in 0..<steps {
    let partY = dy / steps + (step < abs(dy % steps) ? (dy < 0 ? -1 : 1) : 0)
    let partX = dx / steps + (step < abs(dx % steps) ? (dx < 0 ? -1 : 1) : 0)
    CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
      wheel1: Int32(partY), wheel2: Int32(partX), wheel3: 0)?.post(tap: .cghidEventTap)
    usleep(6_000)
  }
  return ["ok": true]
}

let namedKeys: [String: Int] = [
  "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "space": kVK_Space,
  "delete": kVK_Delete, "backspace": kVK_Delete, "escape": kVK_Escape, "esc": kVK_Escape,
  "forwarddelete": kVK_ForwardDelete, "home": kVK_Home, "end": kVK_End,
  "pageup": kVK_PageUp, "pagedown": kVK_PageDown, "left": kVK_LeftArrow,
  "right": kVK_RightArrow, "up": kVK_UpArrow, "down": kVK_DownArrow,
  "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3, "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6,
  "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9, "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12,
]

/// The key that types each character on the keyboard layout in use, so "cmd+l" presses the
/// key that says "l" on this keyboard, whichever language it is in.
func layoutKeys() -> [String: (CGKeyCode, Bool)] {
  var keys: [String: (CGKeyCode, Bool)] = [:]
  guard let layoutSource = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
    let pointer = TISGetInputSourceProperty(layoutSource, kTISPropertyUnicodeKeyLayoutData)
  else { return keys }
  let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
  data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
    guard let layout = raw.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else {
      return
    }
    for shifted in [false, true] {
      for code in 0..<128 {
        var dead: UInt32 = 0
        var length = 0
        var characters = [UniChar](repeating: 0, count: 4)
        let modifiers: UInt32 = shifted ? UInt32((shiftKey >> 8) & 0xFF) : 0
        let status = UCKeyTranslate(
          layout, UInt16(code), UInt16(kUCKeyActionDisplay), modifiers, UInt32(LMGetKbdType()),
          OptionBits(1 << kUCKeyTranslateNoDeadKeysBit), &dead, 4, &length, &characters)
        guard status == noErr, length > 0 else { continue }
        let character = String(utf16CodeUnits: characters, count: length)
        if keys[character] == nil { keys[character] = (CGKeyCode(code), shifted) }
      }
    }
  }
  return keys
}

func keys(_ key: String, mods: [String], times: Int) -> [String: Any] {
  var flags: CGEventFlags = []
  for mod in mods {
    switch mod {
    case "cmd", "command": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "alt", "option", "opt": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    case "fn": flags.insert(.maskSecondaryFn)
    default: return ["ok": false, "error": "unknown modifier \(mod)"]
    }
  }
  let code: CGKeyCode
  if let named = namedKeys[key.lowercased()] {
    code = CGKeyCode(named)
  } else {
    let layout = layoutKeys()
    guard let hit = layout[key] ?? layout[key.lowercased()] else {
      return ["ok": false, "error": "no key types \(key) on this keyboard"]
    }
    code = hit.0
    if hit.1 { flags.insert(.maskShift) }
  }
  for _ in 0..<max(1, min(times, 50)) {
    let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)
    down?.flags = flags
    post(down)
    let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
    up?.flags = flags
    post(up)
    usleep(15_000)
  }
  return ["ok": true]
}

/// Types text as characters rather than keys, so any language and symbol types as written.
func type(_ words: String) -> [String: Any] {
  // Typed characters reach only the app that has the keyboard, as the projects that work behind
  // the user's window found; keys sent to an app where it is do.
  if aimed != nil {
    return ["ok": false, "error": "typing needs its app in front"]
  }
  let lines = words.components(separatedBy: "\n")
  for (number, line) in lines.enumerated() {
    if number > 0 { _ = keys("return", mods: [], times: 1) }
    let units = Array(line.utf16)
    var start = 0
    while start < units.count {
      var chunk = Array(units[start..<min(start + 16, units.count)])
      // Never split a character made of two halves between two events.
      if chunk.count == 16, UTF16.isLeadSurrogate(chunk[15]) { chunk.removeLast() }
      for keyDown in [true, false] {
        let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown)
        event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
        post(event)
      }
      start += chunk.count
      usleep(8_000)
    }
  }
  return ["ok": true]
}

/// A running app found by its name the way a person says it: "safari", "chrome" for Google
/// Chrome.
func runningApp(_ name: String) -> NSRunningApplication? {
  let wanted = name.lowercased()
  let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
  let named = { (app: NSRunningApplication) in (app.localizedName ?? "").lowercased() }
  return apps.first { named($0) == wanted } ?? apps.first { named($0).hasPrefix(wanted) }
    ?? apps.first { named($0).contains(wanted) }
}

/// Brings a running app to the front.
func activate(_ name: String) -> [String: Any] {
  guard let app = runningApp(name) else { return ["ok": false, "error": "not running"] }
  app.unhide()
  // Through accessibility, which macOS lets an assistive app do even when it isn't in front.
  let element = AXUIElementCreateApplication(app.processIdentifier)
  AXUIElementSetAttributeValue(element, "AXFrontmost" as CFString, kCFBooleanTrue)
  app.activate(options: [.activateAllWindows])
  return ["ok": true, "app": app.localizedName ?? name]
}

/// A running app found by name as `activate` finds it, for requests to act in it where it is.
func aim(_ name: String) -> [String: Any] {
  guard let app = runningApp(name) else { return ["ok": false, "error": "not running"] }
  return ["ok": true, "app": app.localizedName ?? name, "pid": Int(app.processIdentifier)]
}

// MARK: Requests

func handle(_ line: String) {
  guard let data = line.data(using: .utf8),
    let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  else { return }
  let id = request["id"] ?? NSNull()
  let action = request["do"] as? String ?? ""
  aimed = (request["pid"] as? NSNumber).map { pid_t($0.int32Value) }
  var result: [String: Any]
  if action == "trusted" {
    result = ["ok": true, "trusted": AXIsProcessTrusted()]
  } else if !AXIsProcessTrusted() {
    result = ["ok": false, "error": "untrusted"]
  } else {
    switch action {
    case "front":
      result = describeFront()
      result["ok"] = true
    case "elements":
      result = elements(max: min(400, max(1, request["max"] as? Int ?? 150)))
      result["ok"] = true
    case "press":
      result = press(request["index"] as? Int ?? 0)
    case "scroll":
      result = scroll(
        pagesX: (request["dx"] as? NSNumber)?.doubleValue ?? 0,
        pagesY: (request["dy"] as? NSNumber)?.doubleValue ?? 0,
        index: request["index"] as? Int)
    case "keys":
      result = keys(
        request["key"] as? String ?? "", mods: request["mods"] as? [String] ?? [],
        times: request["repeat"] as? Int ?? 1)
    case "type":
      result = type(request["text"] as? String ?? "")
    case "activate":
      result = activate(request["app"] as? String ?? "")
    case "aim":
      result = aim(request["app"] as? String ?? "")
    default:
      result = ["ok": false, "error": "unknown request \(action)"]
    }
  }
  result["id"] = id
  answer(result)
}

// Requests are read on their own thread and handled one at a time on the main one, whose run
// loop keeps what AppKit knows about running apps up to date.
Thread {
  while let line = readLine() {
    DispatchQueue.main.async { handle(line) }
  }
  DispatchQueue.main.async { exit(0) }
}.start()

RunLoop.main.run()
