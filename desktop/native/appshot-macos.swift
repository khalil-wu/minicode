import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import ScreenCaptureKit

struct AppshotTarget: Codable {
    let processId: Int32
    let windowNumber: UInt32
    let appName: String
    let bundleIdentifier: String
    let windowTitle: String?
}

struct NativeRequest: Decodable {
    let id: String
    let method: String
    let hotkey: String?
    let ownerProcessId: Int32?
    let target: AppshotTarget?
    let soundEnabled: Bool?
}

func emit(_ value: [String: Any]) {
    do {
        let bytes = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        FileHandle.standardOutput.write(bytes)
        FileHandle.standardOutput.write(Data([10]))
    } catch {
        FileHandle.standardError.write(Data("Appshot event encoding failed: \(error)\n".utf8))
        exit(EXIT_FAILURE)
    }
}

final class AppshotRuntime {
    private var ownerProcessId: Int32 = 0
    private var previousExternalProcessId: Int32?
    private var activationObserver: NSObjectProtocol?
    private var eventTap: CFMachPort?
    private var eventSource: CFRunLoopSource?
    private var configuredHotkey: String?
    private var activeKeyPair: (CGKeyCode, CGKeyCode, CGEventFlags)?
    private var chordPressed = false
    private var chordInterrupted = false
    private var nonModifierKeys: Set<CGKeyCode> = []
    private var captures: [String: Task<Void, Never>] = [:]

    init() {
        activationObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { [weak self] notification in
            if let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
                self?.rememberExternal(app)
            }
        }
    }

    private func rememberExternal(_ app: NSRunningApplication) {
        if app.processIdentifier != ownerProcessId && app.processIdentifier != getpid()
            && app.activationPolicy == .regular {
            previousExternalProcessId = app.processIdentifier
        }
    }

    private func frontmostTarget() throws -> AppshotTarget? {
        if let app = NSWorkspace.shared.frontmostApplication { rememberExternal(app) }
        guard let pid = previousExternalProcessId,
              let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else { return nil }
        guard let bundleIdentifier = app.bundleIdentifier, let appName = app.localizedName else {
            throw CaptureFailure("The frontmost application has no application identity.")
        }
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                       kCGNullWindowID) as? [[String: Any]] else {
            throw CaptureFailure("macOS did not return its frontmost windows.")
        }
        let applicationWindows = windows.filter {
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
                && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
        }
        let focusedTitle: String?
        let focusedFrame: CGRect?
        let focusedWindowId: CGWindowID?
        if AXIsProcessTrusted() {
            let axApp = AXUIElementCreateApplication(pid)
            configureAxTimeout(axApp, seconds: 1.5)
            if let windowRef = optionalAttribute(axApp, kAXFocusedWindowAttribute),
               let axWindow = asAXUIElement(windowRef) {
                let rawTitle = (optionalAttribute(axWindow, kAXTitleAttribute) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                focusedTitle = (rawTitle?.isEmpty == false) ? rawTitle : nil
                focusedFrame = try? accessibilityWindowFrame(axWindow)
                focusedWindowId = axWindowNumber(axWindow)
            } else {
                focusedTitle = nil; focusedFrame = nil; focusedWindowId = nil
            }
        } else {
            focusedTitle = nil; focusedFrame = nil; focusedWindowId = nil
        }

        let selectedWindow: [String: Any]?
        if let wid = focusedWindowId,
           let byId = applicationWindows.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == wid }) {
            selectedWindow = byId
        } else if let focusedFrame {
            let matchingWindows = applicationWindows.filter { window in
                guard let frame = try? nativeWindowFrame(window) else { return false }
                guard framesApproximatelyEqual(frame, focusedFrame, tolerance: 4.0) else { return false }
                let rawTitle = (window[kCGWindowName as String] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let title = (rawTitle?.isEmpty == false) ? rawTitle : nil
                return focusedTitle == nil || title == nil || title == focusedTitle
            }
            selectedWindow = matchingWindows.first ?? applicationWindows.first
        } else {
            selectedWindow = applicationWindows.first
        }
        guard let window = selectedWindow else { return nil }
        guard let number = window[kCGWindowNumber as String] as? NSNumber else {
            throw CaptureFailure("macOS did not return the frontmost window number.")
        }
        return AppshotTarget(processId: pid, windowNumber: number.uint32Value, appName: appName,
                             bundleIdentifier: bundleIdentifier,
                             windowTitle: focusedTitle ?? window[kCGWindowName as String] as? String)
    }

    private func dictionary(_ target: AppshotTarget) -> [String: Any] {
        ["processId": target.processId, "windowNumber": target.windowNumber,
         "appName": target.appName, "bundleIdentifier": target.bundleIdentifier,
         "windowTitle": target.windowTitle as Any? ?? NSNull()]
    }

    private func state() -> [String: Any] {
        ["supported": true, "configuredHotkey": configuredHotkey as Any? ?? NSNull(),
         "isActive": configuredHotkey != nil && CGPreflightListenEventAccess()
            && eventTap.map { CGEvent.tapIsEnabled(tap: $0) } == true]
    }

    private func keyPair(_ hotkey: String) throws -> (CGKeyCode, CGKeyCode, CGEventFlags) {
        switch hotkey {
        case "DoubleCommand": return (55, 54, .maskCommand)
        case "DoubleOption": return (58, 61, .maskAlternate)
        case "DoubleShift": return (56, 60, .maskShift)
        default: throw CaptureFailure("Unsupported macOS Appshot shortcut: \(hotkey).")
        }
    }

    private func receive(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = eventTap, CGPreflightListenEventAccess() { CGEvent.tapEnable(tap: tap, enable: true) }
            var current = state()
            if !CGPreflightListenEventAccess() { current["error"] = "Input Monitoring permission was revoked." }
            emit(["type": "hotkeyState", "state": current])
            return
        }
        guard let (left, right, flag) = activeKeyPair else { return }
        let key = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
        if type == .keyDown { nonModifierKeys.insert(key) }
        if type == .keyUp { nonModifierKeys.remove(key) }
        let leftDown = CGEventSource.keyState(.combinedSessionState, key: left)
        let rightDown = CGEventSource.keyState(.combinedSessionState, key: right)
        if !leftDown && !rightDown { chordPressed = false; chordInterrupted = false; return }
        let modifiers = event.flags.intersection([.maskCommand, .maskAlternate, .maskShift, .maskControl, .maskSecondaryFn])
        if !nonModifierKeys.isEmpty || modifiers != flag { chordInterrupted = true }
        if !leftDown || !rightDown { chordPressed = false; return }
        if !chordPressed && !chordInterrupted && type == .flagsChanged {
            chordPressed = true
            emit(["type": "shortcutPressed"])
        }
    }

    private func configure(_ hotkey: String?) throws {
        guard let hotkey else {
            if let tap = eventTap { CGEvent.tapEnable(tap: tap, enable: false); CFMachPortInvalidate(tap) }
            if let source = eventSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
            eventTap = nil; eventSource = nil; configuredHotkey = nil; activeKeyPair = nil
            chordPressed = false; chordInterrupted = false; nonModifierKeys.removeAll()
            emit(["type": "hotkeyState", "state": state()])
            return
        }
        let pair = try keyPair(hotkey)
        if eventTap == nil || !CGPreflightListenEventAccess() {
            if let tap = eventTap {
                CGEvent.tapEnable(tap: tap, enable: false)
                CFMachPortInvalidate(tap)
                if let source = eventSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
                eventTap = nil; eventSource = nil
                emit(["type": "hotkeyState", "state": state()])
            }
            if !CGPreflightListenEventAccess() {
                throw CaptureFailure("Allow Input Monitoring for MiniCode in System Settings to use the Appshot shortcut.")
            }
            let mask = CGEventMask((1 << CGEventType.flagsChanged.rawValue)
                                   | (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue))
            let callback: CGEventTapCallBack = { _, type, event, pointer in
                guard let pointer else { return Unmanaged.passUnretained(event) }
                let runtime = Unmanaged<AppshotRuntime>.fromOpaque(pointer).takeUnretainedValue()
                runtime.receive(type, event)
                return Unmanaged.passUnretained(event)
            }
            guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                              options: .listenOnly, eventsOfInterest: mask, callback: callback,
                                              userInfo: Unmanaged.passUnretained(self).toOpaque()) else {
                throw CaptureFailure("macOS could not register the Appshot shortcut monitor.")
            }
            guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
                CFMachPortInvalidate(tap)
                throw CaptureFailure("macOS could not attach the Appshot shortcut monitor to the run loop.")
            }
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            eventTap = tap; eventSource = source
        }
        configuredHotkey = hotkey
        activeKeyPair = pair
        chordPressed = false; chordInterrupted = false; nonModifierKeys.removeAll()
        emit(["type": "hotkeyState", "state": state()])
    }

    private func permissionGrantState(accessibility: Bool, screenCapture: Bool) -> String {
        switch (accessibility, screenCapture) {
        case (true, true): return "both_granted"
        case (true, false): return "accessibility_granted"
        case (false, true): return "screen_recording_granted"
        case (false, false): return "none_granted"
        }
    }

    private func capture(_ request: NativeRequest) async throws -> [String: Any] {
        try Task.checkCancellation()
        let resolvedTarget = try request.target ?? frontmostTarget()
        guard let target = resolvedTarget else {
            throw CaptureFailure("There is no frontmost application window to capture.")
        }
        var context = dictionary(target)
        emit(["type": "captureEvent", "id": request.id, "phase": "metadata", "context": context])
        let started = ProcessInfo.processInfo.systemUptime
        if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
        // NAT-10: Do not hard-bind Accessibility to Screen Recording; wait only on
        // Screen Recording and gracefully degrade to screenshot-only when AX is absent.
        var permissionState: [Bool] = []
        while !CGPreflightScreenCaptureAccess() {
            let axGranted = AXIsProcessTrusted()
            let screenGranted = CGPreflightScreenCaptureAccess()
            let permissions = [axGranted, screenGranted]
            if permissions != permissionState {
                permissionState = permissions
                emit(["type": "captureEvent", "id": request.id, "phase": "permissionRequired",
                      "accessibility": axGranted, "screenCapture": screenGranted,
                      "permissionGrantState": permissionGrantState(accessibility: axGranted, screenCapture: screenGranted)])
            }
            try Task.checkCancellation()
            if ProcessInfo.processInfo.systemUptime - started >= 120 {
                throw CaptureFailure("Screen Recording permission was not granted.")
            }
            try await Task.sleep(nanoseconds: 500_000_000)
        }
        try Task.checkCancellation()
        let axGranted = AXIsProcessTrusted()
        context["permissionGrantState"] = permissionGrantState(accessibility: axGranted, screenCapture: true)
        var resolvedApp = NSRunningApplication(processIdentifier: target.processId)
        if axGranted {
            if let resolved = try? resolveNativeWindow(processId: target.processId, windowNumber: target.windowNumber) {
                resolvedApp = resolved.application
                if let title = optionalAttribute(resolved.window, kAXTitleAttribute) as? String, !title.isEmpty {
                    context["windowTitle"] = title
                }
                if let outcome = try? await readAccessibilityTreeOffMain(resolved.window),
                   let tree = outcome.tree,
                   let treeBytes = try? JSONSerialization.data(withJSONObject: tree, options: [.prettyPrinted, .sortedKeys]),
                   let treeJson = String(data: treeBytes, encoding: .utf8) {
                    context["axTree"] = treeJson
                    if outcome.truncated { context["axTreeTruncated"] = true }
                } else {
                    context["axTree"] = NSNull()
                }
            } else {
                context["axTree"] = NSNull()
            }
        } else {
            context["axTree"] = NSNull()
            context["accessibilityUnavailable"] = true
        }
        emit(["type": "captureEvent", "id": request.id, "phase": "accessibility", "context": context])
        let image = try await captureNativeWindow(processId: target.processId, windowNumber: target.windowNumber)
        context["imageName"] = "\(target.appName)-\(request.id).png"
        context["imageDataUrl"] = "data:image/png;base64,\(image.png.base64EncodedString())"
        if let app = resolvedApp, let icon = nativeApplicationIcon(app) { context["appIconDataUrl"] = icon }
        emit(["type": "captureEvent", "id": request.id, "phase": "screenshot", "context": context])
        if request.soundEnabled == true {
            NSSound(contentsOfFile: "/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/Grab.aif", byReference: true)?.play()
        }
        return context
    }

    func handle(_ request: NativeRequest) {
        if request.method == "cancelCapture" {
            captures[request.id]?.cancel()
            return
        }
        let task = Task { @MainActor in
            do {
                let result: Any
                switch request.method {
                case "initialize":
                    guard let pid = request.ownerProcessId else {
                        throw CaptureFailure("Appshot initialize requires ownerProcessId.")
                    }
                    ownerProcessId = pid
                    if let app = NSWorkspace.shared.frontmostApplication { rememberExternal(app) }
                    result = state()
                case "configure":
                    try configure(request.hotkey)
                    result = state()
                case "frontmostWindow": result = try frontmostTarget().map(dictionary) as Any? ?? NSNull()
                case "capture": result = try await capture(request)
                case "dispose":
                    for capture in captures.values { capture.cancel() }
                    try configure(nil)
                    emit(["type": "response", "id": request.id, "result": NSNull()])
                    NSApplication.shared.terminate(nil)
                    return
                default: throw CaptureFailure("Unknown Appshot native request: \(request.method).")
                }
                emit(["type": "response", "id": request.id, "result": result])
            } catch is CancellationError {
                emit(["type": "captureEvent", "id": request.id, "phase": "abandoned"])
                emit(["type": "response", "id": request.id, "error": "Appshot capture was cancelled.", "abandoned": true])
            } catch {
                if request.method == "capture" {
                    emit(["type": "captureEvent", "id": request.id, "phase": "failed", "error": String(describing: error)])
                }
                emit(["type": "response", "id": request.id, "error": String(describing: error)])
            }
            captures.removeValue(forKey: request.id)
        }
        if request.method == "capture" { captures[request.id] = task }
    }
}

@main
struct AppshotMain {
    static func main() {
        let application = NSApplication.shared
        application.setActivationPolicy(.prohibited)
        let runtime = AppshotRuntime()
        emit(["type": "ready", "supported": true])
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
                do {
                    let request = try JSONDecoder().decode(NativeRequest.self, from: Data(line.utf8))
                    DispatchQueue.main.async { runtime.handle(request) }
                } catch {
                    FileHandle.standardError.write(Data("Appshot request decoding failed: \(error)\n".utf8))
                    emit(["type": "response", "id": NSNull(), "error": "Appshot request decoding failed: \(error)"])
                }
            }
            DispatchQueue.main.async { NSApplication.shared.terminate(nil) }
        }
        application.run()
    }
}
