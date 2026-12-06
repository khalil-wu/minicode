import AppKit
import ApplicationServices
import CoreGraphics
import Darwin

struct DictationShortcut: Decodable {
    let keyCode: CGKeyCode
    let modifiers: UInt
    let bare: Bool
    let sideSpecific: Bool?
}

struct DictationTargetReference: Decodable { let id: String }

struct DictationFailure: Error, CustomStringConvertible {
    let description: String
    let code: String
    init(_ message: String, code: String) { description = message; self.code = code }
}

struct DictationRequest: Decodable {
    let id: String
    let op: String
    let hold: DictationShortcut?
    let toggle: DictationShortcut?
    let value: Bool?
    let hotkey: String?
    let permission: String?
    let target: DictationTargetReference?
    let text: String?
}

struct DictationNativeTarget {
    let id: String
    let application: NSRunningApplication
    let window: AXUIElement
    let element: AXUIElement
    let windowNumber: UInt32

    var metadata: [String: Any] {
        ["id": id, "pid": application.processIdentifier, "windowNumber": windowNumber]
    }
}

func dictationEmit(_ value: [String: Any]) {
    do {
        let bytes = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        FileHandle.standardOutput.write(bytes)
        FileHandle.standardOutput.write(Data([10]))
    } catch {
        FileHandle.standardError.write(Data("Dictation event encoding failed: \(error)\n".utf8))
        exit(EXIT_FAILURE)
    }
}

final class DictationRuntime {
    private var eventTap: CFMachPort?
    private var eventSource: CFRunLoopSource?
    private var shortcuts: [String: DictationShortcut] = [:]
    private var pressed: Set<String> = []
    private var ignoreUntilUp: Set<String> = []
    private var nonModifierKeys: Set<CGKeyCode> = []
    private var fnPressed = false
    private var suspended = false
    private var capturing = false
    private var capturedModifiers: UInt = 0
    private var setupFocused = false
    private var setupFnPressed = false
    private var targets: [String: DictationNativeTarget] = [:]
    private var activeTarget: DictationNativeTarget?
    private var clipboardAtStop: Int?
    private var stoppedAt: TimeInterval?
    private var insertionTask: Task<Void, Never>?

    private func permissions() -> [String: Any] {
        ["inputMonitoring": CGPreflightListenEventAccess() ? "granted" : "denied",
         "accessibility": AXIsProcessTrusted(), "listenerStatus": listenerStatus()]
    }

    private func listenerStatus() -> String {
        if shortcuts.isEmpty { return "disabled" }
        if !CGPreflightListenEventAccess() || !AXIsProcessTrusted() { return "permission-denied" }
        return eventTap.map { CGEvent.tapIsEnabled(tap: $0) } == true ? "ready" : "stopped"
    }

    private func modifierBit(_ key: CGKeyCode) -> UInt {
        switch key {
        case 58, 61: return 1
        case 59, 62: return 2
        case 56, 60: return 4
        case 55, 54: return 8
        case 63: return 16
        default: return 0
        }
    }

    private func modifierMask(_ flags: CGEventFlags, functionDown: Bool) -> UInt {
        return (flags.contains(.maskAlternate) ? 1 : 0)
            | (flags.contains(.maskControl) ? 2 : 0)
            | (flags.contains(.maskShift) ? 4 : 0)
            | (flags.contains(.maskCommand) ? 8 : 0)
            | (functionDown ? 16 : 0)
    }

    private func keyIsDown(_ key: CGKeyCode, sideSpecific: Bool = false) -> Bool {
        if key == 63 { return fnPressed }
        if sideSpecific {
            return CGEventSource.keyState(.combinedSessionState, key: key)
        }
        let pair: [CGKeyCode]
        switch modifierBit(key) {
        case 1: pair = [58, 61]
        case 2: pair = [59, 62]
        case 4: pair = [56, 60]
        case 8: pair = [55, 54]
        default: pair = [key]
        }
        return pair.contains { CGEventSource.keyState(.combinedSessionState, key: $0) }
    }

    private func cancelPressed() {
        for hotkey in pressed { dictationEmit(["kind": "key", "hotkey": hotkey, "phase": "cancel"]) }
        pressed.removeAll()
        if setupFnPressed { dictationEmit(["kind": "setup-key", "phase": "cancel"]) }
        setupFnPressed = false
    }

    private func removeMonitor() {
        cancelPressed()
        if let tap = eventTap { CGEvent.tapEnable(tap: tap, enable: false); CFMachPortInvalidate(tap) }
        if let source = eventSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        eventTap = nil; eventSource = nil
    }

    private func ensureMonitor() throws {
        if eventTap.map({ CGEvent.tapIsEnabled(tap: $0) }) == true { return }
        removeMonitor()
        guard CGPreflightListenEventAccess() else {
            throw DictationFailure("Allow Input Monitoring for MiniCode in System Settings to use dictation shortcuts.", code: "permissions-required")
        }
        let mask = CGEventMask((1 << CGEventType.flagsChanged.rawValue)
                              | (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue))
        let callback: CGEventTapCallBack = { _, type, event, pointer in
            guard let pointer else { return Unmanaged.passUnretained(event) }
            Unmanaged<DictationRuntime>.fromOpaque(pointer).takeUnretainedValue().receive(type, event)
            return Unmanaged.passUnretained(event)
        }
        guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                          options: .listenOnly, eventsOfInterest: mask, callback: callback,
                                          userInfo: Unmanaged.passUnretained(self).toOpaque()) else {
            throw CaptureFailure("macOS could not register the dictation shortcut monitor.")
        }
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
            CFMachPortInvalidate(tap)
            throw CaptureFailure("macOS could not attach the dictation shortcut monitor to the run loop.")
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        eventTap = tap; eventSource = source
        guard CGEvent.tapIsEnabled(tap: tap) else { throw CaptureFailure("The dictation shortcut monitor did not become ready.") }
        fnPressed = CGEventSource.keyState(.combinedSessionState, key: 63)
    }

    private func frontmostTarget() throws -> DictationNativeTarget {
        guard AXIsProcessTrusted() else { throw CaptureFailure("Accessibility permission is required to retain the dictation input target.") }
        guard let app = NSWorkspace.shared.frontmostApplication, !app.isTerminated else {
            throw CaptureFailure("The dictation input application is no longer available.")
        }
        let application = AXUIElementCreateApplication(app.processIdentifier)
        configureAxTimeout(application, seconds: 1.5)
        guard let windowRef = try attribute(application, kAXFocusedWindowAttribute),
              let focusedWindow = asAXUIElement(windowRef),
              let elementRef = try attribute(application, kAXFocusedUIElementAttribute),
              let focusedElement = asAXUIElement(elementRef) else {
            throw CaptureFailure("The dictation input application did not expose its focused window and input.")
        }
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            throw CaptureFailure("macOS did not return the focused dictation window.")
        }
        let appWindows = windows.filter {
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == app.processIdentifier
                && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
        }
        var resolvedNumber: UInt32? = axWindowNumber(focusedWindow)
        if resolvedNumber == nil, let frame = try accessibilityWindowFrame(focusedWindow) {
            let rawTitle = (optionalAttribute(focusedWindow, kAXTitleAttribute) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (rawTitle?.isEmpty == false) ? rawTitle : nil
            let matching = appWindows.filter { candidate in
                guard let candidateFrame = try? nativeWindowFrame(candidate),
                      framesApproximatelyEqual(candidateFrame, frame, tolerance: 4.0) else { return false }
                let rawCandidate = (candidate[kCGWindowName as String] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let candidateTitle = (rawCandidate?.isEmpty == false) ? rawCandidate : nil
                return title == nil || candidateTitle == nil || candidateTitle == title
            }
            if let num = (matching.first ?? appWindows.first)?[kCGWindowNumber as String] as? NSNumber {
                resolvedNumber = num.uint32Value
            }
        }
        if resolvedNumber == nil, let num = appWindows.first?[kCGWindowNumber as String] as? NSNumber {
            resolvedNumber = num.uint32Value
        }
        guard let number = resolvedNumber else {
            throw CaptureFailure("macOS could not identify the focused dictation window.")
        }
        let target = DictationNativeTarget(id: UUID().uuidString, application: app, window: focusedWindow,
                                           element: focusedElement, windowNumber: number)
        targets[target.id] = target
        return target
    }

    private func press(_ hotkey: String, matchesEvent: Bool = false) throws -> Bool {
        guard !suspended, !capturing, !setupFocused, !pressed.contains(hotkey),
              let shortcut = shortcuts[hotkey] else { return false }
        if !matchesEvent {
            let flags = CGEventSource.flagsState(.combinedSessionState)
            let functionDown = flags.contains(.maskSecondaryFn)
            let sideSpecific = shortcut.sideSpecific == true
            let down = shortcut.keyCode == 63 ? functionDown : keyIsDown(shortcut.keyCode, sideSpecific: sideSpecific)
            let expected = shortcut.modifiers | (shortcut.bare ? modifierBit(shortcut.keyCode) : 0)
            guard down, modifierMask(flags, functionDown: functionDown) == expected else { return false }
        }
        let target = try activeTarget ?? frontmostTarget()
        pressed.insert(hotkey)
        dictationEmit(["kind": "key", "hotkey": hotkey, "phase": "down", "target": target.metadata])
        return true
    }

    private func receive(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            cancelPressed()
            let hasPermission = CGPreflightListenEventAccess()
            // NAT-12: Immediately re-enable the CGEventTap when macOS disables it due to
            // sleep/wake or transient timeout so global dictation hotkeys never die permanently.
            if hasPermission, let tap = eventTap {
                CGEvent.tapEnable(tap: tap, enable: true)
                if CGEvent.tapIsEnabled(tap: tap) {
                    dictationEmit(["kind": "listener", "status": "ready", "error": ""])
                    return
                }
            }
            dictationEmit(["kind": "listener", "status": hasPermission ? "stopped" : "permission-denied",
                           "error": hasPermission ? "The dictation shortcut monitor was stopped by macOS." : "Input Monitoring permission was revoked."])
            return
        }
        let key = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
        let bit = modifierBit(key)
        if type == .flagsChanged && key == 63 { fnPressed = event.flags.contains(.maskSecondaryFn) }
        if type == .keyDown && bit == 0 { nonModifierKeys.insert(key) }
        if type == .keyUp { nonModifierKeys.remove(key) }
        let modifiers = modifierMask(event.flags, functionDown: fnPressed)
        if capturing {
            if key == 53 && type == .keyDown { dictationEmit(["kind": "capture", "cancelled": true]); return }
            if type == .flagsChanged {
                if modifiers > 0 { capturedModifiers |= modifiers }
                if capturedModifiers > 0 && (modifiers & bit) == 0 {
                    dictationEmit(["kind": "capture", "keyCode": key, "modifiers": capturedModifiers & ~bit, "bare": true])
                    capturedModifiers = 0
                }
            } else if type == .keyDown && event.getIntegerValueField(.keyboardEventAutorepeat) == 0 {
                dictationEmit(["kind": "capture", "keyCode": key, "modifiers": modifiers, "bare": false])
            }
            return
        }
        if setupFocused {
            let matches = fnPressed && modifiers == 16 && nonModifierKeys.isEmpty
            if matches && !setupFnPressed { setupFnPressed = true; dictationEmit(["kind": "setup-key", "phase": "down"]) }
            else if setupFnPressed && !matches {
                setupFnPressed = false
                dictationEmit(["kind": "setup-key", "phase": fnPressed ? "cancel" : "up"])
            }
            return
        }
        if activeTarget != nil && key == 53 && type == .keyDown { dictationEmit(["kind": "escape"]); return }
        for (hotkey, shortcut) in shortcuts {
            let down = keyIsDown(shortcut.keyCode, sideSpecific: shortcut.sideSpecific == true)
            if !down { ignoreUntilUp.remove(hotkey) }
            let expected = shortcut.modifiers | (shortcut.bare ? modifierBit(shortcut.keyCode) : 0)
            let matches = down && modifiers == expected && (!shortcut.bare || nonModifierKeys.isEmpty)
            if pressed.contains(hotkey) && !matches {
                pressed.remove(hotkey)
                if down { ignoreUntilUp.insert(hotkey) }
                dictationEmit(["kind": "key", "hotkey": hotkey, "phase": down ? "cancel" : "up"])
            } else if (shortcut.bare || shortcut.modifiers & 16 != 0) && matches && !pressed.contains(hotkey) && !ignoreUntilUp.contains(hotkey) && !suspended {
                do { _ = try press(hotkey, matchesEvent: true) }
                catch { dictationEmit(["kind": "input-error", "error": String(describing: error)]) }
            }
        }
    }

    private func configure(_ request: DictationRequest) throws -> [String: Any] {
        var next: [String: DictationShortcut] = [:]
        if let hold = request.hold { next["hold"] = hold }
        if let toggle = request.toggle { next["toggle"] = toggle }
        cancelPressed()
        shortcuts = next
        if !next.isEmpty {
            guard AXIsProcessTrusted() else {
                removeMonitor()
                throw DictationFailure("Allow Accessibility for MiniCode in System Settings to insert dictation text.", code: "permissions-required")
            }
            try ensureMonitor()
        }
        ignoreUntilUp = Set(next.compactMap { keyIsDown($0.value.keyCode, sideSpecific: $0.value.sideSpecific == true) ? $0.key : nil })
        if next.isEmpty && !capturing && !setupFocused { removeMonitor() }
        return ["listenerStatus": listenerStatus()]
    }

    private func ownsTarget(_ target: DictationNativeTarget) throws -> Bool {
        guard !target.application.isTerminated, activeTarget?.id == target.id,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == target.application.processIdentifier else { return false }
        let application = AXUIElementCreateApplication(target.application.processIdentifier)
        configureAxTimeout(application, seconds: 1.5)
        guard let window = try attribute(application, kAXFocusedWindowAttribute),
              let element = try attribute(application, kAXFocusedUIElementAttribute) else { return false }
        return CFEqual(window, target.window) && CFEqual(element, target.element)
    }

    private func pasteCommand(_ application: AXUIElement) throws -> AXUIElement {
        configureAxTimeout(application, seconds: 1.5)
        guard let menuBarRef = optionalAttribute(application, kAXMenuBarAttribute),
              let menuBar = asAXUIElement(menuBarRef) else {
            throw CaptureFailure("The dictation input application did not expose its menu bar.")
        }
        let localizedPaste = Bundle(identifier: "com.apple.AppKit")?.localizedString(forKey: "Paste", value: "Paste", table: "MenuCommands") ?? "Paste"
        var stack: [AXUIElement] = [menuBar]
        var commands: [AXUIElement] = []
        var visited: [CFHashCode: [AXUIElement]] = [:]
        var inspected = 0
        while let element = stack.popLast(), inspected < 600 {
            inspected += 1
            let hash = CFHash(element)
            if visited[hash]?.contains(where: { CFEqual($0, element) }) == true { continue }
            visited[hash, default: []].append(element)
            if optionalAttribute(element, kAXRoleAttribute) as? String == kAXMenuItemRole,
               optionalAttribute(element, kAXEnabledAttribute) as? Bool == true {
                let title = optionalAttribute(element, kAXTitleAttribute) as? String
                if title == "Paste" || title == localizedPaste { return element }
                let character = optionalAttribute(element, kAXMenuItemCmdCharAttribute) as? String
                let modifiers = optionalAttribute(element, kAXMenuItemCmdModifiersAttribute) as? NSNumber
                if character?.lowercased() == "v" && modifiers?.intValue == 0 { commands.append(element) }
            }
            if let children = optionalAttribute(element, kAXChildrenAttribute) as? [AXUIElement] { stack.append(contentsOf: children.reversed()) }
        }
        guard commands.count == 1 else { throw CaptureFailure("The dictation input application did not expose an enabled Paste command.") }
        return commands[0]
    }

    private func synthesizeCommandV(to pid: Int32) -> Bool {
        guard CGPreflightPostEventAccess(),
              let source = CGEventSource(stateID: .privateState) ?? CGEventSource(stateID: .hidSystemState),
              let cmdDown = CGEvent(keyboardEventSource: source, virtualKey: 55, keyDown: true),
              let vDown = CGEvent(keyboardEventSource: source, virtualKey: 9, keyDown: true),
              let vUp = CGEvent(keyboardEventSource: source, virtualKey: 9, keyDown: false),
              let cmdUp = CGEvent(keyboardEventSource: source, virtualKey: 55, keyDown: false) else {
            return false
        }
        cmdDown.type = .flagsChanged
        cmdDown.flags = .maskCommand
        vDown.flags = .maskCommand
        vUp.flags = .maskCommand
        cmdUp.type = .flagsChanged
        cmdUp.flags = []
        cmdDown.postToPid(pid)
        vDown.postToPid(pid)
        vUp.postToPid(pid)
        cmdUp.postToPid(pid)
        return true
    }

    private func clipboardSnapshot(_ clipboard: NSPasteboard) -> [[NSPasteboard.PasteboardType: Data]] {
        // NAT-12: Skip lazy/promised UTIs (Finder files, screenshots, Figma, Chrome) where
        // item.data(forType:) legitimately returns nil instead of failing external dictation.
        return (clipboard.pasteboardItems ?? []).compactMap { item in
            var formats: [NSPasteboard.PasteboardType: Data] = [:]
            for type in item.types {
                if let data = item.data(forType: type) {
                    formats[type] = data
                }
            }
            return formats.isEmpty ? nil : formats
        }
    }

    private func restoreClipboard(_ clipboard: NSPasteboard, snapshot: [[NSPasteboard.PasteboardType: Data]], ownChangeCount: Int) throws {
        guard clipboard.changeCount == ownChangeCount else { return }
        let items: [NSPasteboardItem] = snapshot.compactMap { formats in
            let item = NSPasteboardItem()
            var wroteAny = false
            for (type, data) in formats {
                if item.setData(data, forType: type) { wroteAny = true }
            }
            return wroteAny ? item : nil
        }
        clipboard.clearContents()
        if !items.isEmpty && !clipboard.writeObjects(items) { throw CaptureFailure("macOS could not restore the previous clipboard contents.") }
    }

    private func insert(_ request: DictationRequest) async throws -> Bool {
        guard let target = activeTarget, request.target?.id == target.id,
              let atStop = clipboardAtStop, let stoppedAt else { return false }
        guard let text = request.text else {
            throw CaptureFailure("Dictation insert requires text.")
        }
        guard AXIsProcessTrusted() else { throw CaptureFailure("Accessibility permission was revoked before dictation text could be inserted.") }
        guard try ownsTarget(target) else { return false }
        let clipboard = NSPasteboard.general
        guard clipboard.changeCount == atStop else { throw CaptureFailure("The clipboard changed after dictation stopped. The transcript remains in recent recordings.") }
        let snapshot = clipboardSnapshot(clipboard)
        guard clipboard.changeCount == atStop else { throw CaptureFailure("The clipboard changed while its contents were being preserved.") }
        clipboard.clearContents()
        var ownChangeCount = clipboard.changeCount
        do {
            guard clipboard.setString(text, forType: .string) else { throw CaptureFailure("macOS could not put the dictation transcript on the clipboard.") }
            ownChangeCount = clipboard.changeCount
            let remaining = max(0, 0.150 - (ProcessInfo.processInfo.systemUptime - stoppedAt))
            if remaining > 0 { try await Task.sleep(nanoseconds: UInt64(remaining * 1_000_000_000)) }
            try Task.checkCancellation()
            guard clipboard.changeCount == ownChangeCount else { throw CaptureFailure("The clipboard changed before the dictation transcript was pasted.") }
            guard try ownsTarget(target) else {
                try restoreClipboard(clipboard, snapshot: snapshot, ownChangeCount: ownChangeCount)
                return false
            }
            var inserted = false
            // 1) Primary path: AX MenuBar Paste command
            if let command = try? pasteCommand(AXUIElementCreateApplication(target.application.processIdentifier)),
               AXUIElementPerformAction(command, kAXPressAction as CFString) == .success {
                inserted = true
            }
            // 2) Fallback path A: Direct AX selected-text replacement for floating inputs without menu bars
            if !inserted {
                var settable = DarwinBoolean(false)
                if AXUIElementIsAttributeSettable(target.element, kAXSelectedTextAttribute as CFString, &settable) == .success,
                   settable.boolValue,
                   AXUIElementSetAttributeValue(target.element, kAXSelectedTextAttribute as CFString, text as CFTypeRef) == .success {
                    inserted = true
                }
            }
            // 3) Fallback path B: Synthesized Cmd+V to target PID when menu bar Paste & direct AX write are unavailable
            if !inserted && synthesizeCommandV(to: target.application.processIdentifier) {
                inserted = true
            }
            guard inserted else {
                throw CaptureFailure("macOS could not paste dictation text via menu bar, Accessibility, or Cmd+V.")
            }
            await withCheckedContinuation { continuation in
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.700) { continuation.resume() }
            }
            try restoreClipboard(clipboard, snapshot: snapshot, ownChangeCount: ownChangeCount)
            return true
        } catch {
            do { try restoreClipboard(clipboard, snapshot: snapshot, ownChangeCount: ownChangeCount) }
            catch let restoreError { throw CaptureFailure("\(error) Clipboard restoration also failed: \(restoreError)") }
            throw error
        }
    }

    func handle(_ request: DictationRequest) {
        let task = Task { @MainActor in
            do {
                let value: Any
                switch request.op {
                case "permissions": value = permissions()
                case "requestPermission":
                    if request.permission == "inputMonitoring" { _ = CGRequestListenEventAccess() }
                    else if request.permission == "accessibility" {
                        _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
                    } else { throw CaptureFailure("Unsupported dictation permission: \(request.permission ?? "nil").") }
                    if setupFocused && CGPreflightListenEventAccess() { try ensureMonitor() }
                    value = permissions()
                case "configure": value = try configure(request)
                case "press":
                    guard let hotkey = request.hotkey, !hotkey.isEmpty else {
                        throw CaptureFailure("Dictation press requires a hotkey name.")
                    }
                    value = try press(hotkey)
                case "discard":
                    if let target = request.target, activeTarget?.id != target.id { targets.removeValue(forKey: target.id) }
                    value = true
                case "suspend":
                    guard let flag = request.value else { throw CaptureFailure("Dictation suspend requires a boolean value.") }
                    suspended = flag; cancelPressed()
                    ignoreUntilUp = Set(shortcuts.compactMap { keyIsDown($0.value.keyCode, sideSpecific: $0.value.sideSpecific == true) ? $0.key : nil })
                    value = true
                case "capture":
                    guard let flag = request.value else { throw CaptureFailure("Dictation capture requires a boolean value.") }
                    if flag { try ensureMonitor() }
                    capturing = flag; capturedModifiers = 0; cancelPressed()
                    if !capturing && shortcuts.isEmpty && !setupFocused { removeMonitor() }
                    value = true
                case "setup":
                    guard let flag = request.value else { throw CaptureFailure("Dictation setup requires a boolean value.") }
                    setupFocused = flag; cancelPressed()
                    if setupFocused && CGPreflightListenEventAccess() { try ensureMonitor() }
                    else if !setupFocused && shortcuts.isEmpty && !capturing { removeMonitor() }
                    value = true
                case "active":
                    guard let flag = request.value else { throw CaptureFailure("Dictation active requires a boolean value.") }
                    if flag {
                        guard let targetRef = request.target, let target = targets[targetRef.id] else {
                            throw CaptureFailure("The initiating dictation input target is no longer available.")
                        }
                        insertionTask?.cancel(); await insertionTask?.value
                        activeTarget = target; clipboardAtStop = nil; stoppedAt = nil
                    } else if activeTarget?.id == request.target?.id {
                        insertionTask?.cancel(); await insertionTask?.value
                        if activeTarget?.id == request.target?.id { activeTarget = nil; clipboardAtStop = nil; stoppedAt = nil }
                    }
                    if !flag, let target = request.target { targets.removeValue(forKey: target.id) }
                    value = true
                case "stopped":
                    if activeTarget?.id == request.target?.id { clipboardAtStop = NSPasteboard.general.changeCount; stoppedAt = ProcessInfo.processInfo.systemUptime }
                    value = true
                case "insert": value = try await insert(request)
                case "shutdown":
                    insertionTask?.cancel(); await insertionTask?.value
                    removeMonitor(); targets.removeAll()
                    dictationEmit(["id": request.id, "ok": true, "value": true])
                    NSApplication.shared.terminate(nil)
                    return
                default: throw CaptureFailure("Unknown dictation command: \(request.op).")
                }
                dictationEmit(["id": request.id, "ok": true, "value": value])
            } catch {
                var response: [String: Any] = ["id": request.id, "ok": false, "error": String(describing: error), "listenerStatus": listenerStatus()]
                if let failure = error as? DictationFailure { response["code"] = failure.code }
                dictationEmit(response)
            }
        }
        if request.op == "insert" { insertionTask = task }
    }
}

@main
struct DictationMain {
    static func main() {
        if CommandLine.arguments.contains("--check-permissions") {
            dictationEmit(["inputMonitoring": CGPreflightListenEventAccess() ? "granted" : "denied", "accessibility": AXIsProcessTrusted()])
            return
        }
        let application = NSApplication.shared
        application.setActivationPolicy(.prohibited)
        let runtime = DictationRuntime()
        dictationEmit(["kind": "ready", "listenerStatus": "disabled"])
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                do {
                    let request = try JSONDecoder().decode(DictationRequest.self, from: Data(line.utf8))
                    DispatchQueue.main.async { runtime.handle(request) }
                } catch {
                    FileHandle.standardError.write(Data("Dictation request decoding failed: \(error)\n".utf8))
                    exit(EXIT_FAILURE)
                }
            }
            DispatchQueue.main.async { application.terminate(nil) }
        }
        application.run()
    }
}
