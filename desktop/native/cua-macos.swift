import AppKit
import ApplicationServices
import CoreGraphics
import Darwin

private let cuaImplementation = "minicode-macos"

private func cuaEmit(_ value: [String: Any]) {
    do {
        let bytes = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        FileHandle.standardOutput.write(bytes)
        FileHandle.standardOutput.write(Data([10]))
    } catch {
        FileHandle.standardError.write(Data("Native Computer Use response encoding failed: \(error)\n".utf8))
        exit(EXIT_FAILURE)
    }
}

private func cuaReady() -> [String: Any] {
    #if arch(arm64)
    let architecture = "arm64"
    #else
    let architecture = "x86_64"
    #endif
    return ["ready": true, "implementation": cuaImplementation, "platform": "darwin",
            "pid": getpid(), "parentPid": getppid(), "architecture": architecture]
}

private struct CuaArguments: Decodable {
    let window_id: String?
    let target: String?
    let text: String?
    let keys: [String]?
    let key: String?
    let x: Double?
    let y: Double?
    let from_x: Double?
    let from_y: Double?
    let to_x: Double?
    let to_y: Double?
    let button: String?
    let mouse_button: String?
    let click_count: Int?
    let delta: Int32?
    let direction: String?
    let pages: Double?
    let duration: Double?
    let element_index: Int?
    let value: String?
    let format: String?
    let prefix: String?
    let suffix: String?
    let selection_type: String?
    let action: String?

    var windowNumber: UInt32 {
        get throws {
            guard let value = window_id.flatMap({ UInt32($0) }) else {
                throw CaptureFailure("Computer Use requires an exact returned window_id.")
            }
            return value
        }
    }
}

private struct CuaRequest: Decodable {
    let id: Int
    let method: String
    let args: CuaArguments
}

private struct ProcessIdentity: Equatable {
    let processId: Int32
    let created: TimeInterval
    let executable: String
    let bundleIdentifier: String
    let name: String

    var dictionary: [String: Any] {
        ["pid": processId, "created": created, "executable": executable,
         "bundle_id": bundleIdentifier, "app_id": bundleIdentifier, "name": name]
    }
}

private struct CoordinateSpace {
    let frame: CGRect
    let width: Int
    let height: Int
}

private final class PinnedWindow {
    let windowNumber: UInt32
    let identity: ProcessIdentity
    var accessibilityWindow: AXUIElement?
    var coordinates: CoordinateSpace?
    var axElements: [Int: AXUIElement] = [:]

    init(_ windowNumber: UInt32, _ identity: ProcessIdentity) {
        self.windowNumber = windowNumber
        self.identity = identity
    }
}

private final class CuaRuntime {
    private var pins: [String: PinnedWindow] = [:]
    private var requests: [Int: Task<Void, Never>] = [:]
    private var pressedKeys: [CGKeyCode: (Int32, CGEvent)] = [:]
    private var pressedButtons: [CGMouseButton: (Int32, CGEvent)] = [:]
    private let eventSource: CGEventSource? = CGEventSource(stateID: .privateState)
    private var closed = false

    private func requireEventSource() throws -> CGEventSource {
        guard let source = eventSource ?? CGEventSource(stateID: .hidSystemState) else {
            throw CaptureFailure("macOS could not initialize a CoreGraphics input event source.")
        }
        return source
    }

    private func makeKeyboardEvent(virtualKey: CGKeyCode, keyDown: Bool) throws -> CGEvent {
        let source = try requireEventSource()
        guard let event = CGEvent(keyboardEventSource: source, virtualKey: virtualKey, keyDown: keyDown) else {
            throw CaptureFailure("macOS could not construct a keyboard event for keyCode \(virtualKey).")
        }
        return event
    }

    private func makeMouseEvent(type: CGEventType, position: CGPoint, button: CGMouseButton) throws -> CGEvent {
        let source = try requireEventSource()
        guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: position, mouseButton: button) else {
            throw CaptureFailure("macOS could not construct a mouse event.")
        }
        return event
    }

    private func makeScrollEvent(wheel1: Int32, wheel2: Int32) throws -> CGEvent {
        let source = try requireEventSource()
        guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                  wheel1: wheel1, wheel2: wheel2, wheel3: 0) else {
            throw CaptureFailure("macOS could not construct a scroll wheel event.")
        }
        return event
    }

    private func windowRecord(_ windowNumber: UInt32) throws -> [String: Any] {
        guard let records = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowNumber) as? [[String: Any]],
              let record = records.first(where: {
                  ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowNumber
              }) else { throw CaptureFailure("The selected macOS window no longer exists.") }
        return record
    }

    private func identity(_ record: [String: Any]) throws -> ProcessIdentity {
        guard let pid = (record[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              let executable = app.executableURL?.path,
              let bundleIdentifier = app.bundleIdentifier,
              let name = app.localizedName else {
            throw CaptureFailure("The selected window has no live macOS application identity.")
        }
        var processInfo = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &processInfo, size) == size else {
            throw CaptureFailure("macOS did not return the original application's kernel process identity (errno \(errno)).")
        }
        let created = Double(processInfo.pbi_start_tvsec) + Double(processInfo.pbi_start_tvusec) / 1_000_000
        return ProcessIdentity(processId: pid, created: created, executable: executable,
                               bundleIdentifier: bundleIdentifier, name: name)
    }

    private func bounds(_ frame: CGRect) -> [String: Double] {
        ["x": Double(frame.minX), "y": Double(frame.minY),
         "width": Double(frame.width), "height": Double(frame.height)]
    }

    private func summary(_ windowNumber: UInt32) throws -> [String: Any] {
        let record = try windowRecord(windowNumber)
        let current = try identity(record)
        var value: [String: Any] = ["title": record[kCGWindowName as String] as Any? ?? NSNull(),
                                   "bounds": bounds(try nativeWindowFrame(record))]
        if let app = NSRunningApplication(processIdentifier: current.processId),
           let icon = nativeApplicationIcon(app) { value["icon_data_url"] = icon }
        return value
    }

    private func windows() throws -> [[String: Any]] {
        guard let records = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                        kCGNullWindowID) as? [[String: Any]] else {
            throw CaptureFailure("macOS did not return its visible application windows.")
        }
        var result: [[String: Any]] = []
        for record in records where (record[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 {
            guard let pid = (record[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular,
                  let bundleIdentifier = app.bundleIdentifier,
                  let number = (record[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { continue }
            result.append(["window_id": String(number), "pid": pid, "bundle_id": bundleIdentifier,
                           "app": app.localizedName as Any? ?? NSNull(),
                           "title": record[kCGWindowName as String] as Any? ?? NSNull(),
                           "bounds": bounds(try nativeWindowFrame(record))])
        }
        return result
    }

    private func checkTarget(_ args: CuaArguments) throws -> PinnedWindow {
        guard let token = args.target, let pin = pins[token], pin.windowNumber == (try args.windowNumber) else {
            throw CaptureFailure("The original macOS window target was destroyed or replaced.")
        }
        let record = try windowRecord(pin.windowNumber)
        guard try identity(record) == pin.identity else {
            throw CaptureFailure("The original macOS window or process identity has changed.")
        }
        if let original = pin.accessibilityWindow {
            guard AXIsProcessTrusted() else { throw CaptureFailure("macOS Accessibility permission was revoked.") }
            let current = try resolveNativeWindow(processId: pin.identity.processId, windowNumber: pin.windowNumber)
            guard CFEqual(current.window, original) else {
                throw CaptureFailure("The original Accessibility window was destroyed or replaced.")
            }
        }
        return pin
    }

    private func accessibilityPermission() async throws {
        if !AXIsProcessTrusted() {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(options)
        }
        if !CGPreflightPostEventAccess() { _ = CGRequestPostEventAccess() }
        let started = ProcessInfo.processInfo.systemUptime
        while !AXIsProcessTrusted() || !CGPreflightPostEventAccess() {
            try Task.checkCancellation()
            if ProcessInfo.processInfo.systemUptime - started >= 120 {
                throw CaptureFailure("Allow Accessibility for MiniCode's native Computer Use receiver in System Settings.")
            }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
    }

    private func screenPermission() async throws {
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        let started = ProcessInfo.processInfo.systemUptime
        while !CGPreflightScreenCaptureAccess() {
            try Task.checkCancellation()
            if ProcessInfo.processInfo.systemUptime - started >= 120 {
                throw CaptureFailure("Allow Screen Recording for MiniCode's native Computer Use receiver in System Settings.")
            }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
    }

    private func approvedWindow(_ args: CuaArguments) throws -> (PinnedWindow, AXUIElement) {
        let pin = try checkTarget(args)
        guard let window = pin.accessibilityWindow else {
            throw CaptureFailure("The selected macOS window has not been authorized.")
        }
        return (pin, window)
    }

    private func isFocused(_ pin: PinnedWindow, _ window: AXUIElement) throws -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pin.identity.processId else { return false }
        guard let focused = try attribute(AXUIElementCreateApplication(pin.identity.processId), kAXFocusedWindowAttribute) else {
            return false
        }
        return CFEqual(focused, window)
    }

    private func focus(_ args: CuaArguments) async throws {
        let (pin, window) = try approvedWindow(args)
        if try isFocused(pin, window) { return }
        guard let app = NSRunningApplication(processIdentifier: pin.identity.processId), !app.isTerminated else {
            throw CaptureFailure("The selected macOS application is no longer running.")
        }
        // This helper targets macOS 14+, where AppKit ignores the legacy activation flag.
        guard app.activate(options: []) else {
            throw CaptureFailure("macOS did not activate the selected application.")
        }
        let raised = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        guard raised == .success else {
            throw CaptureFailure("macOS could not raise the selected window (\(raised.rawValue)).")
        }
        let started = ProcessInfo.processInfo.systemUptime
        while !(try isFocused(pin, window)) {
            try Task.checkCancellation()
            _ = try checkTarget(args)
            if ProcessInfo.processInfo.systemUptime - started >= 2 {
                throw CaptureFailure("macOS did not grant foreground input to the exact selected window.")
            }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
    }

    private func checkInputTarget(_ args: CuaArguments) throws -> PinnedWindow {
        try Task.checkCancellation()
        let (pin, window) = try approvedWindow(args)
        guard CGPreflightPostEventAccess() else { throw CaptureFailure("macOS input permission was revoked.") }
        guard try isFocused(pin, window) else {
            throw CaptureFailure("Foreground changed before the selected macOS window's input could be sent.")
        }
        return pin
    }

    private func mapPoint(x: Double?, y: Double?, _ pin: PinnedWindow) throws -> CGPoint {
        guard let coordinates = pin.coordinates else {
            throw CaptureFailure("Take a screenshot of the selected window before using image coordinates.")
        }
        let currentFrame = try nativeWindowFrame(windowRecord(pin.windowNumber))
        guard framesApproximatelyEqual(currentFrame, coordinates.frame, tolerance: 2.0) else {
            throw CaptureFailure("The selected window moved or resized; take another screenshot before sending coordinates.")
        }
        guard let x = x, let y = y, x >= 0, y >= 0,
              x < Double(coordinates.width), y < Double(coordinates.height) else {
            throw CaptureFailure("Input coordinates must remain inside the selected window image.")
        }
        return CGPoint(x: coordinates.frame.minX + CGFloat(x) * coordinates.frame.width / CGFloat(coordinates.width),
                       y: coordinates.frame.minY + CGFloat(y) * coordinates.frame.height / CGFloat(coordinates.height))
    }

    private func point(_ args: CuaArguments, _ pin: PinnedWindow) throws -> CGPoint {
        return try mapPoint(x: args.x, y: args.y, pin)
    }

    private func resolveAxElement(_ index: Int?, _ pin: PinnedWindow) throws -> AXUIElement {
        guard let index = index else {
            throw CaptureFailure("This accessibility action requires an element_index.")
        }
        guard let element = pin.axElements[index] else {
            throw CaptureFailure("Accessibility element index \(index) was not found; call getAXState() first.")
        }
        return element
    }

    private func axElementCenter(_ element: AXUIElement, within approvedFrame: CGRect) throws -> CGPoint {
        guard let frame = try accessibilityWindowFrame(element) else {
            throw CaptureFailure("Accessibility element does not expose a screen position and size.")
        }
        let center = CGPoint(x: frame.midX, y: frame.midY)
        // NAT-11: Enforce strict approved window boundary check on element_index input
        // so scrolled-out or floating elements can never click outside the approved window.
        guard center.x >= approvedFrame.minX, center.x < approvedFrame.maxX,
              center.y >= approvedFrame.minY, center.y < approvedFrame.maxY else {
            throw CaptureFailure("Input coordinates must remain inside the selected window image.")
        }
        return center
    }

    private func sleepDuration(_ seconds: Double?) async throws {
        guard let seconds = seconds, seconds > 0 else { return }
        let clamped = min(seconds, 30.0)
        try await Task.sleep(nanoseconds: UInt64((clamped * 1_000_000_000.0).rounded()))
    }

    private func post(_ event: CGEvent, _ args: CuaArguments) throws {
        let pin = try checkInputTarget(args)
        event.postToPid(pin.identity.processId)
    }

    @discardableResult
    private func releasePressedInput() -> Int {
        let count = pressedKeys.count + pressedButtons.count
        for (_, (pid, event)) in pressedKeys { event.postToPid(pid) }
        for (_, (pid, event)) in pressedButtons { event.postToPid(pid) }
        pressedKeys.removeAll()
        pressedButtons.removeAll()
        return count
    }

    private func typeText(_ text: String, _ args: CuaArguments) async throws {
        let units = Array(text.utf16)
        var position = 0
        while position < units.count {
            var end = min(position + 20, units.count)
            if end < units.count && (0xD800...0xDBFF).contains(units[end - 1]) { end -= 1 }
            let segment = Array(units[position..<end])
            let down = try makeKeyboardEvent(virtualKey: 0, keyDown: true)
            let up = try makeKeyboardEvent(virtualKey: 0, keyDown: false)
            for event in [down, up] {
                event.flags = []
                segment.withUnsafeBufferPointer {
                    event.keyboardSetUnicodeString(stringLength: $0.count, unicodeString: $0.baseAddress)
                }
            }
            let pid = try checkInputTarget(args).identity.processId
            pressedKeys[0] = (pid, up)
            try post(down, args)
            try post(up, args)
            pressedKeys.removeValue(forKey: 0)
            position = end
            await Task.yield()
        }
    }

    private func keyCodeTable() -> [String: CGKeyCode] {
        return ["A":0,"S":1,"D":2,"F":3,"H":4,"G":5,"Z":6,"X":7,"C":8,"V":9,
            "B":11,"Q":12,"W":13,"E":14,"R":15,"Y":16,"T":17,"1":18,"2":19,"3":20,"4":21,"6":22,"5":23,
            "EQUAL":24,"=":24,"PLUS":24,"+":24,"9":25,"7":26,"MINUS":27,"-":27,"8":28,"0":29,"]":30,"O":31,"U":32,"[":33,
            "I":34,"P":35,"ENTER":36,"RETURN":36,"L":37,"J":38,"'":39,"K":40,";":41,"\\":42,",":43,"/":44,
            "N":45,"M":46,".":47,"TAB":48,"SPACE":49,"`":50,"BACKSPACE":51,"ESC":53,"ESCAPE":53,
            "CMD_R":54,"COMMAND_R":54,"SUPER_R":54,"META_R":54,
            "META":55,"CMD":55,"COMMAND":55,"SUPER":55,"SUPER_L":55,"CMD_L":55,"COMMAND_L":55,
            "SHIFT":56,"SHIFT_L":56,"CAPS_LOCK":57,"CAPSLOCK":57,
            "ALT":58,"OPTION":58,"ALT_L":58,"OPTION_L":58,
            "CTRL":59,"CONTROL":59,"CONTROL_L":59,"CTRL_L":59,
            "SHIFT_R":60,"ALT_R":61,"OPTION_R":61,"CTRL_R":62,"CONTROL_R":62,"FN":63,
            "F17":64,"F18":79,"F19":80,"F20":90,
            "KP_0":82,"KP_1":83,"KP_2":84,"KP_3":85,"KP_4":86,"KP_5":87,"KP_6":88,"KP_7":89,"KP_8":91,"KP_9":92,
            "F5":96,"F6":97,"F7":98,"F3":99,"F8":100,"F9":101,"F11":103,"F13":105,"F16":106,"F14":107,"F10":109,"F12":111,"F15":113,
            "HOME":115,"PAGEUP":116,"PAGE_UP":116,"PRIOR":116,"DELETE":117,"F4":118,"END":119,"F2":120,
            "PAGEDOWN":121,"PAGE_DOWN":121,"NEXT":121,"F1":122,"LEFT":123,"RIGHT":124,"DOWN":125,"UP":126]
    }

    private func modifierFlagsTable() -> [CGKeyCode: CGEventFlags] {
        return [
            55: .maskCommand, 54: .maskCommand,
            56: .maskShift, 60: .maskShift,
            58: .maskAlternate, 61: .maskAlternate,
            59: .maskControl, 62: .maskControl,
            63: .maskSecondaryFn,
        ]
    }

    private func parseKeyChord(_ keySpec: String) -> [String] {
        let trimmed = keySpec.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        if trimmed == "+" { return ["SHIFT", "="] }
        // NAT-11: Preserve literal '+' key in chords like "Cmd++", "Ctrl++", "Cmd+Shift++".
        var tokens: [String] = []
        var working = trimmed
        var trailingPlus = false
        if working.hasSuffix("++") {
            trailingPlus = true
            working = String(working.dropLast(2))
        }
        for part in working.split(separator: "+") {
            let token = String(part).trimmingCharacters(in: .whitespaces)
            if !token.isEmpty { tokens.append(token) }
        }
        if trailingPlus {
            tokens.append("+")
        }
        var expanded: [String] = []
        var hasShift = tokens.contains { ["SHIFT", "SHIFT_L", "SHIFT_R"].contains($0.uppercased()) }
        for token in tokens {
            let upper = token.uppercased()
            if upper == "+" || upper == "PLUS" {
                if !hasShift {
                    expanded.append("SHIFT")
                    hasShift = true
                }
                expanded.append("=")
            } else {
                expanded.append(token)
            }
        }
        return expanded
    }

    private func keypress(_ names: [String], _ args: CuaArguments, holdSeconds: Double? = nil) async throws {
        let codes = keyCodeTable()
        let modifiers = modifierFlagsTable()
        let keys = try names.map { name -> CGKeyCode in
            guard let code = codes[name.uppercased()] else { throw CaptureFailure("Unsupported macOS key: \(name).") }
            return code
        }
        guard Set(keys).count == keys.count else { throw CaptureFailure("A macOS key chord must use each key once.") }
        var flags: CGEventFlags = []
        for code in keys {
            if let modifier = modifiers[code] { flags.insert(modifier) }
            let down = try makeKeyboardEvent(virtualKey: code, keyDown: true)
            let up = try makeKeyboardEvent(virtualKey: code, keyDown: false)
            down.flags = flags
            up.flags = modifiers[code].map { flags.subtracting($0) } ?? flags
            if modifiers[code] != nil { down.type = .flagsChanged; up.type = .flagsChanged }
            pressedKeys[code] = (try checkInputTarget(args).identity.processId, up)
            try post(down, args)
            await Task.yield()
        }
        try await sleepDuration(holdSeconds)
        for code in keys.reversed() {
            if let modifier = modifiers[code] { flags.subtract(modifier) }
            if let (_, up) = pressedKeys[code] {
                up.flags = flags
                try post(up, args)
                pressedKeys.removeValue(forKey: code)
            }
            await Task.yield()
        }
    }

    private func modifierFlagForKey(_ keyName: String?) throws -> (CGKeyCode, CGEventFlags)? {
        guard let keyName = keyName?.trimmingCharacters(in: .whitespacesAndNewlines), !keyName.isEmpty else { return nil }
        let codes = keyCodeTable()
        let modifiers = modifierFlagsTable()
        guard let code = codes[keyName.uppercased()], let flag = modifiers[code] else {
            throw CaptureFailure("Unsupported macOS click modifier key: \(keyName).")
        }
        return (code, flag)
    }

    private func pasteText(_ text: String, format: String, _ args: CuaArguments) async throws {
        let pasteboard = NSPasteboard.general
        let savedItems: [[(NSPasteboard.PasteboardType, Data)]] = (pasteboard.pasteboardItems ?? []).map { item in
            item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
        }
        pasteboard.clearContents()
        if format.lowercased() == "html" {
            pasteboard.setString(text, forType: .html)
        }
        pasteboard.setString(text, forType: .string)
        let ownChangeCount = pasteboard.changeCount
        defer {
            // NAT-11: Only restore prior clipboard if nobody else modified the clipboard
            // while paste was executing (prevents clobbering concurrent user copies).
            if pasteboard.changeCount == ownChangeCount {
                pasteboard.clearContents()
                if !savedItems.isEmpty {
                    let restored: [NSPasteboardItem] = savedItems.compactMap { pairs in
                        guard !pairs.isEmpty else { return nil }
                        let item = NSPasteboardItem()
                        for (type, data) in pairs { item.setData(data, forType: type) }
                        return item
                    }
                    if !restored.isEmpty { pasteboard.writeObjects(restored) }
                }
            }
        }
        try await keypress(["CMD", "V"], args)
        // Wait 350ms so async Electron/Chrome/IDE targets consume the clipboard before restore.
        try await Task.sleep(nanoseconds: 350_000_000)
    }

    private func setAxValue(_ args: CuaArguments, _ pin: PinnedWindow) throws {
        let element = try resolveAxElement(args.element_index, pin)
        guard let value = args.value else { throw CaptureFailure("The set_value operation requires value.") }
        let status = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFTypeRef)
        guard status == .success else {
            throw CaptureFailure("Accessibility set_value failed (\(status.rawValue)).")
        }
    }

    private func selectAxText(_ args: CuaArguments, _ pin: PinnedWindow) throws {
        let element = try resolveAxElement(args.element_index, pin)
        guard let targetText = args.text else { throw CaptureFailure("The select_text operation requires text.") }
        guard let current = try attribute(element, kAXValueAttribute) as? String else {
            throw CaptureFailure("Accessibility element does not expose an editable string value.")
        }
        let prefix = args.prefix ?? ""
        let suffix = args.suffix ?? ""
        let pattern = prefix + targetText + suffix
        let nsCurrent = current as NSString
        let found = nsCurrent.range(of: pattern)
        guard found.location != NSNotFound else {
            throw CaptureFailure("Target text was not found in the accessibility element.")
        }
        let prefixLen = (prefix as NSString).length
        let textLen = (targetText as NSString).length
        let matchLoc = found.location + prefixLen
        let selectionType = args.selection_type ?? "text"
        var range: CFRange
        switch selectionType {
        case "cursor_before": range = CFRange(location: matchLoc, length: 0)
        case "cursor_after": range = CFRange(location: matchLoc + textLen, length: 0)
        default: range = CFRange(location: matchLoc, length: textLen)
        }
        guard let axRange = AXValueCreate(.cfRange, &range) else {
            throw CaptureFailure("Could not encode CFRange for select_text.")
        }
        let status = AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, axRange)
        guard status == .success else {
            throw CaptureFailure("Accessibility select_text failed (\(status.rawValue)).")
        }
    }

    private func performSecondaryAxAction(_ args: CuaArguments, _ pin: PinnedWindow) throws {
        let element = try resolveAxElement(args.element_index, pin)
        guard let requested = args.action, !requested.isEmpty else {
            throw CaptureFailure("The perform_secondary_action operation requires action.")
        }
        var namesRef: CFArray?
        let available = (AXUIElementCopyActionNames(element, &namesRef) == .success ? (namesRef as? [String]) : nil) ?? []
        let resolved = available.first(where: { $0 == requested })
            ?? available.first(where: { $0.caseInsensitiveCompare(requested) == .orderedSame })
            ?? available.first(where: { $0.caseInsensitiveCompare("AX" + requested) == .orderedSame })
            ?? requested
        let status = AXUIElementPerformAction(element, resolved as CFString)
        guard status == .success else {
            throw CaptureFailure("Accessibility action \(resolved) failed (\(status.rawValue)).")
        }
    }

    private func input(_ request: CuaRequest) async throws {
        let args = request.args
        try await focus(args)
        defer { releasePressedInput() }
        switch request.method {
        case "focus": _ = try checkInputTarget(args)
        case "type_text":
            guard let text = args.text else { throw CaptureFailure("The type operation requires text.") }
            try await typeText(text, args)
        case "keypress":
            guard let keys = args.keys else { throw CaptureFailure("The keypress operation requires keys.") }
            try await keypress(keys, args, holdSeconds: args.duration)
        case "press_key":
            guard let keySpec = args.key else { throw CaptureFailure("The press_key operation requires key.") }
            let chord = parseKeyChord(keySpec)
            guard !chord.isEmpty else { throw CaptureFailure("The press_key operation requires a non-empty key.") }
            try await keypress(chord, args, holdSeconds: args.duration)
        case "paste":
            guard let text = args.text else { throw CaptureFailure("The paste operation requires text.") }
            try await pasteText(text, format: args.format ?? "text", args)
        case "set_value":
            let pin = try checkInputTarget(args)
            try setAxValue(args, pin)
        case "select_text":
            let pin = try checkInputTarget(args)
            try selectAxText(args, pin)
        case "perform_secondary_action":
            let pin = try checkInputTarget(args)
            try performSecondaryAxAction(args, pin)
        case "drag":
            let pin = try checkInputTarget(args)
            let start = try mapPoint(x: args.from_x, y: args.from_y, pin)
            let end = try mapPoint(x: args.to_x, y: args.to_y, pin)
            let move = try makeMouseEvent(type: .mouseMoved, position: start, button: .left)
            move.flags = []
            try post(move, args)
            let down = try makeMouseEvent(type: .leftMouseDown, position: start, button: .left)
            let up = try makeMouseEvent(type: .leftMouseUp, position: end, button: .left)
            down.flags = []; up.flags = []
            pressedButtons[.left] = (pin.identity.processId, up)
            try post(down, args)
            for step in 1...8 {
                let t = CGFloat(step) / 8.0
                let pos = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
                let dragged = try makeMouseEvent(type: .leftMouseDragged, position: pos, button: .left)
                dragged.flags = []
                try post(dragged, args)
                await Task.yield()
            }
            try post(up, args)
            pressedButtons.removeValue(forKey: .left)
        case "move", "click", "scroll":
            let pin = try checkInputTarget(args)
            let clickCount = args.click_count ?? 1
            let buttonName: String = {
                let raw = (args.mouse_button ?? args.button ?? "left").lowercased()
                switch raw {
                case "l": return "left"
                case "r": return "right"
                case "m": return "middle"
                default: return raw
                }
            }()
            if request.method == "click", let elemIdx = args.element_index,
               buttonName == "left", clickCount == 1, args.key == nil, (args.duration ?? 0) == 0 {
                let element = try resolveAxElement(elemIdx, pin)
                if AXUIElementPerformAction(element, kAXPressAction as CFString) == .success {
                    return
                }
            }
            let location: CGPoint
            if let elemIdx = args.element_index {
                let element = try resolveAxElement(elemIdx, pin)
                let approvedFrame = try nativeWindowFrame(windowRecord(pin.windowNumber))
                location = try axElementCenter(element, within: approvedFrame)
            } else {
                location = try point(args, pin)
            }
            let move = try makeMouseEvent(type: .mouseMoved, position: location, button: .left)
            move.flags = []
            try post(move, args)
            if request.method == "click" {
                guard clickCount > 0 else { throw CaptureFailure("The click operation requires a positive click_count.") }
                let buttons: [String: (CGMouseButton, CGEventType, CGEventType)] = [
                    "left": (.left, .leftMouseDown, .leftMouseUp), "right": (.right, .rightMouseDown, .rightMouseUp),
                    "middle": (.center, .otherMouseDown, .otherMouseUp)]
                guard let (button, downType, upType) = buttons[buttonName] else {
                    throw CaptureFailure("Unsupported macOS mouse button.")
                }
                let modifier = try modifierFlagForKey(args.key)
                var eventFlags: CGEventFlags = []
                if let (modCode, modFlag) = modifier {
                    eventFlags.insert(modFlag)
                    let modDown = try makeKeyboardEvent(virtualKey: modCode, keyDown: true)
                    let modUp = try makeKeyboardEvent(virtualKey: modCode, keyDown: false)
                    modDown.type = .flagsChanged; modUp.type = .flagsChanged
                    modDown.flags = eventFlags; modUp.flags = []
                    pressedKeys[modCode] = (pin.identity.processId, modUp)
                    try post(modDown, args)
                    await Task.yield()
                }
                for count in 1...clickCount {
                    let down = try makeMouseEvent(type: downType, position: location, button: button)
                    let up = try makeMouseEvent(type: upType, position: location, button: button)
                    down.flags = eventFlags; up.flags = eventFlags
                    down.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                    up.setIntegerValueField(.mouseEventClickState, value: Int64(count))
                    pressedButtons[button] = (pin.identity.processId, up)
                    try post(down, args)
                    try await sleepDuration(args.duration)
                    try post(up, args)
                    pressedButtons.removeValue(forKey: button)
                    await Task.yield()
                }
                if let (modCode, _) = modifier, let (_, modUp) = pressedKeys[modCode] {
                    try post(modUp, args)
                    pressedKeys.removeValue(forKey: modCode)
                }
            } else if request.method == "scroll" {
                let wheel1: Int32
                let wheel2: Int32
                if let delta = args.delta {
                    wheel1 = delta
                    wheel2 = 0
                } else if let dir = args.direction?.lowercased() {
                    let pixels = Int32(((args.pages ?? 1.0) * 480.0).rounded())
                    switch dir {
                    case "up", "u": wheel1 = pixels; wheel2 = 0
                    case "down", "d": wheel1 = -pixels; wheel2 = 0
                    case "left", "l": wheel1 = 0; wheel2 = pixels
                    case "right", "r": wheel1 = 0; wheel2 = -pixels
                    default: throw CaptureFailure("Unsupported macOS scroll direction: \(dir).")
                    }
                } else {
                    throw CaptureFailure("The scroll operation requires delta or direction.")
                }
                let event = try makeScrollEvent(wheel1: wheel1, wheel2: wheel2)
                event.location = location
                event.flags = []
                try post(event, args)
            }
        default: throw CaptureFailure("Unsupported native input operation: \(request.method).")
        }
    }

    private func dispatch(_ request: CuaRequest) async throws -> Any {
        let args = request.args
        switch request.method {
        case "list_windows": return try windows()
        case "identity": return try identity(windowRecord(args.windowNumber)).dictionary
        case "summary": return try summary(args.windowNumber)
        case "pin":
            let number = try args.windowNumber
            guard let token = args.target, !token.isEmpty else {
                throw CaptureFailure("The pin operation requires a non-empty target token.")
            }
            pins[token] = PinnedWindow(number, try identity(windowRecord(number)))
        case "check_pin": _ = try checkTarget(args)
        case "unpin":
            guard let token = args.target, pins[token]?.windowNumber == (try args.windowNumber) else {
                throw CaptureFailure("The original macOS target nonce does not belong to this window.")
            }
            pins.removeValue(forKey: token)
        case "authorize":
            let pin = try checkTarget(args)
            try await accessibilityPermission()
            _ = try checkTarget(args)
            pin.accessibilityWindow = try resolveNativeWindow(processId: pin.identity.processId,
                                                              windowNumber: pin.windowNumber).window
        case "get_state":
            let (pin, window) = try approvedWindow(args)
            let outcome = try await readAccessibilityTreeOffMain(window)
            pin.axElements = outcome.elementsByIndex
            return ["title": optionalAttribute(window, kAXTitleAttribute) as Any? ?? NSNull(),
                    "bounds": bounds(try nativeWindowFrame(windowRecord(pin.windowNumber))),
                    "axTree": outcome.tree as Any? ?? NSNull(),
                    "text": outcome.formattedText,
                    "truncated": outcome.truncated]
        case "screenshot":
            let (pin, _) = try approvedWindow(args)
            try await screenPermission()
            _ = try checkTarget(args)
            let image = try await captureNativeWindow(processId: pin.identity.processId, windowNumber: pin.windowNumber)
            _ = try checkTarget(args)
            pin.coordinates = CoordinateSpace(frame: image.frame, width: image.width, height: image.height)
            return ["mimeType": "image/png", "data": image.png.base64EncodedString(),
                    "width": image.width, "height": image.height]
        default: try await input(request)
        }
        return NSNull()
    }

    func handle(_ request: CuaRequest) {
        if closed { return }
        let task = Task { @MainActor in
            do {
                let result = try await dispatch(request)
                if !closed { cuaEmit(["id": request.id, "result": result]) }
            } catch {
                if !closed { cuaEmit(["id": request.id, "error": String(describing: error)]) }
            }
            requests.removeValue(forKey: request.id)
        }
        requests[request.id] = task
    }

    func close(_ reason: String) {
        if closed { return }
        closed = true
        let cancelled = requests.count
        for (id, task) in requests {
            task.cancel()
            cuaEmit(["id": id, "error": "Original native receiving process closed: \(reason)."])
        }
        requests.removeAll()
        let releaseEvents = releasePressedInput()
        pins.removeAll()
        cuaEmit(["nativeClosed": true, "implementation": cuaImplementation, "pid": getpid(),
                 "parentPid": getppid(), "reason": reason, "cancelledRequestCount": cancelled,
                 "releaseEventCount": releaseEvents, "remainingTargetCount": pins.count])
        NSApplication.shared.terminate(nil)
    }
}

@main
private struct CuaMain {
    static func main() {
        if CommandLine.arguments == [CommandLine.arguments[0], "--probe"] {
            cuaEmit(cuaReady())
            return
        }
        let application = NSApplication.shared
        application.setActivationPolicy(.prohibited)
        let runtime = CuaRuntime()
        let originalParent = getppid()
        let parentWatch = DispatchSource.makeTimerSource(queue: .main)
        parentWatch.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250))
        parentWatch.setEventHandler {
            if getppid() != originalParent { runtime.close("original parent process exited") }
        }
        parentWatch.resume()
        var signals: [DispatchSourceSignal] = []
        let signalQueue = DispatchQueue.global(qos: .userInteractive)
        for number in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: signalQueue)
            source.setEventHandler {
                DispatchQueue.main.async { runtime.close("original receiving process terminated") }
                // Watchdog so SIGTERM/SIGINT can never hang indefinitely if main RunLoop is stalled.
                signalQueue.asyncAfter(deadline: .now() + 2.0) { _exit(0) }
            }
            source.resume()
            signals.append(source)
        }
        cuaEmit(cuaReady())
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                do {
                    let request = try JSONDecoder().decode(CuaRequest.self, from: Data(line.utf8))
                    DispatchQueue.main.async { runtime.handle(request) }
                } catch {
                    FileHandle.standardError.write(Data("Native Computer Use request decoding failed: \(error)\n".utf8))
                    DispatchQueue.main.async { runtime.close("native request decoding failed") }
                    return
                }
            }
            DispatchQueue.main.async { runtime.close("original receiving input closed") }
        }
        application.run()
        parentWatch.cancel()
        for source in signals { source.cancel() }
    }
}
