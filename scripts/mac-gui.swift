import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func jsonOut(_ obj: Any) {
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
     let str = String(data: data, encoding: .utf8) {
    print(str)
  }
}

func fail(_ msg: String) -> Never {
  fputs("\(msg)\n", stderr)
  exit(1)
}

func mainScreenSize() -> (Int, Int) {
  let bounds = CGDisplayBounds(CGMainDisplayID())
  return (Int(bounds.width), Int(bounds.height))
}

func keyCodeFor(_ key: String) -> CGKeyCode? {
  let map: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
    "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
    "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36,
    "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45,
    "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51, "delete": 51,
    "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126,
    "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "forwarddelete": 117,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  ]
  return map[key.lowercased()]
}

func postKey(code: CGKeyCode, flags: CGEventFlags = []) {
  guard let src = CGEventSource(stateID: .hidSystemState),
        let down = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: true),
        let up = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) else {
    fail("Failed to create keyboard CGEvent")
  }
  down.flags = flags
  up.flags = flags
  down.post(tap: .cghidEventTap)
  usleep(20_000)
  up.post(tap: .cghidEventTap)
}

func postClick(x: Double, y: Double, button: String) {
  let pt = CGPoint(x: x, y: y)
  guard let src = CGEventSource(stateID: .hidSystemState) else {
    fail("Failed to create mouse CGEventSource")
  }
  if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
    move.post(tap: .cghidEventTap)
    usleep(25_000)
  }

  let isRight = button == "right"
  let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
  let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
  let btn: CGMouseButton = isRight ? .right : .left
  let clicks = button == "double" ? 2 : 1

  for i in 1...clicks {
    if let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: btn),
       let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: btn) {
      down.setIntegerValueField(.mouseEventClickState, value: Int64(i))
      up.setIntegerValueField(.mouseEventClickState, value: Int64(i))
      down.post(tap: .cghidEventTap)
      usleep(20_000)
      up.post(tap: .cghidEventTap)
      if i < clicks { usleep(35_000) }
    }
  }
}

let args = CommandLine.arguments
if args.count < 2 {
  fail("Usage: mac-gui <status|windows|screenshot|click|move|scroll|type|key|activate> [args...]")
}

let cmd = args[1]

switch cmd {
case "status":
  let (w, h) = mainScreenSize()
  jsonOut([
    "accessibility": AXIsProcessTrusted(),
    "screenRecording": CGPreflightScreenCaptureAccess(),
    "screenWidth": w,
    "screenHeight": h,
  ])

case "windows":
  let (sw, sh) = mainScreenSize()
  let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
  let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
  var out: [[String: Any]] = []
  for info in list {
    let layer = info[kCGWindowLayer as String] as? Int ?? 0
    if layer != 0 { continue }
    let owner = info[kCGWindowOwnerName as String] as? String ?? ""
    let title = info[kCGWindowName as String] as? String ?? ""
    guard let bounds = info[kCGWindowBounds as String] as? [String: Any] else { continue }
    let w = Int(bounds["Width"] as? Double ?? 0)
    let h = Int(bounds["Height"] as? Double ?? 0)
    if w < 60 || h < 40 { continue }
    out.append([
      "app": owner,
      "title": title,
      "x": Int(bounds["X"] as? Double ?? 0),
      "y": Int(bounds["Y"] as? Double ?? 0),
      "width": w,
      "height": h,
    ])
    if out.count >= 25 { break }
  }
  jsonOut([
    "screenWidth": sw,
    "screenHeight": sh,
    "frontmostApp": frontApp,
    "accessibility": AXIsProcessTrusted(),
    "screenRecording": CGPreflightScreenCaptureAccess(),
    "windows": out,
  ])

case "screenshot":
  let outPath = args.count > 2 ? args[2] : "/tmp/bridge-screen-\(Int(Date().timeIntervalSince1970)).jpg"
  let maxWidth = args.count > 3 ? (Int(args[3]) ?? 1280) : 1280
  let tmpPng = outPath + ".raw.png"

  let cap = Process()
  cap.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  cap.arguments = ["-x", tmpPng]
  try? cap.run()
  cap.waitUntilExit()
  if cap.terminationStatus != 0 || !FileManager.default.fileExists(atPath: tmpPng) {
    fail("screencapture failed (check macOS Screen Recording permission)")
  }

  let sips = Process()
  sips.executableURL = URL(fileURLWithPath: "/usr/bin/sips")
  sips.arguments = ["-s", "format", "jpeg", "-s", "formatOptions", "78", "-Z", String(maxWidth), tmpPng, "--out", outPath]
  sips.standardOutput = Pipe()
  sips.standardError = Pipe()
  try? sips.run()
  sips.waitUntilExit()
  try? FileManager.default.removeItem(atPath: tmpPng)

  guard let img = NSImage(contentsOfFile: outPath),
        let rep = img.representations.first else {
    fail("Failed to inspect captured screenshot")
  }
  let (sw, sh) = mainScreenSize()
  let iw = rep.pixelsWide
  let ih = rep.pixelsHigh
  jsonOut([
    "ok": true,
    "path": outPath,
    "imageWidth": iw,
    "imageHeight": ih,
    "screenWidth": sw,
    "screenHeight": sh,
    "note": "Use logical screen coordinates (0..\(sw), 0..\(sh)) when calling computer_click or computer_scroll.",
  ])

case "click":
  guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else {
    fail("Usage: mac-gui click <x> <y> [left|right|double]")
  }
  let btn = args.count > 4 ? args[4] : "left"
  postClick(x: x, y: y, button: btn)
  jsonOut(["ok": true, "action": "click", "x": x, "y": y, "button": btn])

case "move":
  guard args.count >= 4, let x = Double(args[2]), let y = Double(args[3]) else {
    fail("Usage: mac-gui move <x> <y>")
  }
  let pt = CGPoint(x: x, y: y)
  if let src = CGEventSource(stateID: .hidSystemState),
     let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
    ev.post(tap: .cghidEventTap)
  }
  jsonOut(["ok": true, "action": "move", "x": x, "y": y])

case "scroll":
  guard args.count >= 5, let x = Double(args[2]), let y = Double(args[3]), let dy = Int32(args[4]) else {
    fail("Usage: mac-gui scroll <x> <y> <deltaY>")
  }
  let pt = CGPoint(x: x, y: y)
  if let src = CGEventSource(stateID: .hidSystemState) {
    if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
      move.post(tap: .cghidEventTap)
      usleep(20_000)
    }
    if let scroll = CGEvent(scrollWheelEvent2Source: src, units: .line, wheelCount: 1, wheel1: dy, wheel2: 0, wheel3: 0) {
      scroll.post(tap: .cghidEventTap)
    }
  }
  jsonOut(["ok": true, "action": "scroll", "x": x, "y": y, "deltaY": Int(dy)])

case "type":
  guard args.count >= 3 else { fail("Usage: mac-gui type <text>") }
  let text = args[2]
  let isSimpleAscii = text.unicodeScalars.allSatisfy { $0.isASCII && $0.value >= 32 && $0.value < 127 } && text.count <= 40
  if isSimpleAscii {
    guard let src = CGEventSource(stateID: .hidSystemState) else { fail("CGEventSource failed") }
    for ch in text.utf16 {
      var u = ch
      if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
         let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
        down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
        up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
        down.post(tap: .cghidEventTap)
        usleep(8_000)
        up.post(tap: .cghidEventTap)
      }
    }
  } else {
    // Clipboard paste preserves Korean/Unicode/newlines reliably
    let pb = NSPasteboard.general
    let prev = pb.string(forType: .string)
    pb.clearContents()
    pb.setString(text, forType: .string)
    usleep(30_000)
    postKey(code: 9, flags: .maskCommand) // Cmd+V
    usleep(120_000)
    if let prev {
      pb.clearContents()
      pb.setString(prev, forType: .string)
    }
  }
  jsonOut(["ok": true, "action": "type", "length": text.count])

case "key":
  guard args.count >= 3 else { fail("Usage: mac-gui key <combo>") }
  let parts = args[2].lowercased().split(separator: "+").map(String.init)
  var flags: CGEventFlags = []
  var mainKey = ""
  for p in parts {
    switch p {
    case "cmd", "command", "meta": flags.insert(.maskCommand)
    case "ctrl", "control": flags.insert(.maskControl)
    case "alt", "opt", "option": flags.insert(.maskAlternate)
    case "shift": flags.insert(.maskShift)
    default: mainKey = p
    }
  }
  guard let code = keyCodeFor(mainKey) else { fail("Unknown key: \(mainKey)") }
  postKey(code: code, flags: flags)
  jsonOut(["ok": true, "action": "key", "combo": args[2]])

case "activate":
  guard args.count >= 3 else { fail("Usage: mac-gui activate <appName>") }
  let appName = args[2]
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  p.arguments = ["-a", appName]
  try? p.run()
  p.waitUntilExit()
  jsonOut(["ok": p.terminationStatus == 0, "app": appName])

default:
  fail("Unknown command: \(cmd)")
}
