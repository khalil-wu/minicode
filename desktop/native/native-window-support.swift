import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import ScreenCaptureKit

struct CaptureFailure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

final class UncheckedSendableBox<Value>: @unchecked Sendable {
    let value: Value
    init(_ value: Value) { self.value = value }
}

private typealias AXUIElementGetWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private let axGetWindowSymbol: AXUIElementGetWindowFn? = {
    guard let handle = UnsafeMutableRawPointer(bitPattern: -2),
          let sym = dlsym(handle, "_AXUIElementGetWindow") else { return nil }
    return unsafeBitCast(sym, to: AXUIElementGetWindowFn.self)
}()

func axWindowNumber(_ element: AXUIElement) -> CGWindowID? {
    guard let fn = axGetWindowSymbol else { return nil }
    var wid: CGWindowID = 0
    return fn(element, &wid) == .success && wid != 0 ? wid : nil
}

func configureAxTimeout(_ element: AXUIElement, seconds: Float = 1.5) {
    _ = AXUIElementSetMessagingTimeout(element, seconds)
}

func asAXUIElement(_ ref: CFTypeRef) -> AXUIElement? {
    guard CFGetTypeID(ref) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(ref, to: AXUIElement.self)
}

func asAXValue(_ ref: CFTypeRef) -> AXValue? {
    guard CFGetTypeID(ref) == AXValueGetTypeID() else { return nil }
    return unsafeBitCast(ref, to: AXValue.self)
}

func framesApproximatelyEqual(_ lhs: CGRect, _ rhs: CGRect, tolerance: CGFloat = 4.0) -> Bool {
    return abs(lhs.origin.x - rhs.origin.x) <= tolerance
        && abs(lhs.origin.y - rhs.origin.y) <= tolerance
        && abs(lhs.size.width - rhs.size.width) <= tolerance
        && abs(lhs.size.height - rhs.size.height) <= tolerance
}

func accessibilityWindowFrame(_ window: AXUIElement) throws -> CGRect? {
    guard let positionRef = optionalAttribute(window, kAXPositionAttribute),
          let sizeRef = optionalAttribute(window, kAXSizeAttribute),
          let positionValue = asAXValue(positionRef),
          let sizeValue = asAXValue(sizeRef) else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(positionValue, .cgPoint, &point),
          AXValueGetValue(sizeValue, .cgSize, &dimensions) else {
        throw CaptureFailure("Accessibility did not return the window's position and size.")
    }
    return CGRect(origin: point, size: dimensions)
}

func nativeWindowFrame(_ window: [String: Any]) throws -> CGRect {
    guard let bounds = window[kCGWindowBounds as String] as? [String: Any],
          let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else {
        throw CaptureFailure("macOS did not return the window's position and size.")
    }
    return frame
}

func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    switch result {
    case .success: return value
    case .noValue, .attributeUnsupported, .notImplemented, .cannotComplete, .invalidUIElement, .notEnoughPrecision:
        return nil
    default: throw CaptureFailure("Accessibility could not read \(name) (\(result.rawValue)).")
    }
}

func optionalAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return result == .success ? value : nil
}

final class AccessibilityTree {
    static let defaultMaxDepth: Int = 24
    static let defaultMaxNodes: Int = 1500
    static let defaultMaxDurationSeconds: TimeInterval = 5.0

    private let maxDepth: Int
    private let maxNodes: Int
    private let deadlineUptime: TimeInterval
    private let checkCancelled: () -> Bool
    private var visited: [CFHashCode: [AXUIElement]] = [:]
    private var nextIndex: Int = 0
    private(set) var truncated: Bool = false
    private(set) var timedOut: Bool = false
    private(set) var elementsByIndex: [Int: AXUIElement] = [:]

    init(maxDepth: Int = AccessibilityTree.defaultMaxDepth,
         maxNodes: Int = AccessibilityTree.defaultMaxNodes,
         maxDurationSeconds: TimeInterval = AccessibilityTree.defaultMaxDurationSeconds,
         checkCancelled: @escaping () -> Bool = { false }) {
        self.maxDepth = max(1, maxDepth)
        self.maxNodes = max(1, maxNodes)
        let boundedDuration = max(0.05, maxDurationSeconds)
        self.deadlineUptime = ProcessInfo.processInfo.systemUptime + boundedDuration
        self.checkCancelled = checkCancelled
    }

    private func exceededDeadline() -> Bool {
        if ProcessInfo.processInfo.systemUptime >= deadlineUptime {
            timedOut = true
            truncated = true
            return true
        }
        return false
    }

    func read(_ element: AXUIElement, depth: Int = 0) throws -> [String: Any]? {
        if checkCancelled() { throw CancellationError() }
        let remaining = deadlineUptime - ProcessInfo.processInfo.systemUptime
        if depth > maxDepth || nextIndex >= maxNodes || remaining <= 0 {
            if remaining <= 0 { timedOut = true }
            truncated = true
            return nil
        }
        // AXUIElementSetMessagingTimeout is per-element (not inherited by children), so bound
        // every visited node's IPC timeout by the remaining overall wall-clock budget.
        configureAxTimeout(element, seconds: Float(min(1.5, max(0.05, remaining))))
        let hash = CFHash(element)
        if visited[hash]?.contains(where: { CFEqual($0, element) }) == true { return nil }
        visited[hash, default: []].append(element)
        let index = nextIndex
        nextIndex += 1
        elementsByIndex[index] = element
        var node: [String: Any] = ["element_index": index]
        for (key, name) in [("role", kAXRoleAttribute), ("subrole", kAXSubroleAttribute),
                            ("title", kAXTitleAttribute), ("description", kAXDescriptionAttribute),
                            ("value", kAXValueAttribute), ("help", kAXHelpAttribute),
                            ("document", kAXDocumentAttribute)] {
            if let value = optionalAttribute(element, name) {
                if let string = value as? String { node[key] = string }
                else if let number = value as? NSNumber { node[key] = number }
                else if let url = value as? URL { node[key] = url.absoluteString }
                else if let strings = value as? [String] { node[key] = strings }
            }
        }
        var actionNamesRef: CFArray?
        if AXUIElementCopyActionNames(element, &actionNamesRef) == .success,
           let actionNames = actionNamesRef as? [String], !actionNames.isEmpty {
            node["actions"] = actionNames
        }
        if depth < maxDepth && nextIndex < maxNodes {
            var children: [[String: Any]] = []
            // Rows and contents can expose logical children outside a scroll view.
            // AXParent/AXWindow would introduce back edges into this native graph.
            for name in [kAXChildrenAttribute, kAXContentsAttribute, kAXRowsAttribute] {
                if nextIndex >= maxNodes || exceededDeadline() {
                    truncated = true
                    break
                }
                if let elements = optionalAttribute(element, name) as? [AXUIElement] {
                    for child in elements {
                        if checkCancelled() { throw CancellationError() }
                        if nextIndex >= maxNodes || exceededDeadline() {
                            truncated = true
                            break
                        }
                        if let result = try read(child, depth: depth + 1) {
                            children.append(result)
                        }
                    }
                }
            }
            if !children.isEmpty { node["children"] = children }
        } else if depth >= maxDepth {
            truncated = true
        }
        if depth == 0 && truncated {
            node["truncated"] = true
            if timedOut {
                node["timedOut"] = true
            }
        }
        return node
    }

    func formatText(_ node: [String: Any], depth: Int = 0) -> String {
        var lines: [String] = []
        appendFormatted(node, depth: depth, into: &lines)
        return lines.joined(separator: "\n")
    }

    private func appendFormatted(_ node: [String: Any], depth: Int, into lines: inout [String]) {
        let indent = String(repeating: "  ", count: depth)
        let idx = node["element_index"] as? Int ?? 0
        let role = node["role"] as? String ?? "AXElement"
        let subrole = (node["subrole"] as? String).map { "(\($0))" } ?? ""
        var parts = ["\(indent)[\(idx)] \(role)\(subrole)"]
        if let title = node["title"] as? String, !title.isEmpty { parts.append("title=\(title.debugDescription)") }
        if let desc = node["description"] as? String, !desc.isEmpty { parts.append("desc=\(desc.debugDescription)") }
        if let val = node["value"] {
            let text = String(describing: val)
            if !text.isEmpty { parts.append("value=\(text.debugDescription)") }
        }
        if let actions = node["actions"] as? [String], !actions.isEmpty {
            parts.append("actions=[\(actions.joined(separator: ","))]")
        }
        lines.append(parts.joined(separator: " "))
        if let children = node["children"] as? [[String: Any]] {
            for child in children { appendFormatted(child, depth: depth + 1, into: &lines) }
        }
    }
}

struct AccessibilityReadOutcome {
    let tree: [String: Any]?
    let elementsByIndex: [Int: AXUIElement]
    let truncated: Bool
    let formattedText: String
}

final class AtomicCancelFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false

    func cancel() {
        lock.lock()
        cancelled = true
        lock.unlock()
    }

    var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled
    }
}

func readAccessibilityTreeOffMain(_ window: AXUIElement,
                                  maxDepth: Int = AccessibilityTree.defaultMaxDepth,
                                  maxNodes: Int = AccessibilityTree.defaultMaxNodes,
                                  maxDurationSeconds: TimeInterval = AccessibilityTree.defaultMaxDurationSeconds) async throws -> AccessibilityReadOutcome {
    let boxedWindow = UncheckedSendableBox(window)
    let cancelFlag = AtomicCancelFlag()
    return try await withTaskCancellationHandler {
        let boxedResult: UncheckedSendableBox<AccessibilityReadOutcome> = try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let reader = AccessibilityTree(maxDepth: maxDepth, maxNodes: maxNodes, maxDurationSeconds: maxDurationSeconds, checkCancelled: {
                    cancelFlag.isCancelled
                })
                do {
                    let parsed = try reader.read(boxedWindow.value)
                    let text = parsed.map { reader.formatText($0) } ?? ""
                    let outcome = AccessibilityReadOutcome(
                        tree: parsed,
                        elementsByIndex: reader.elementsByIndex,
                        truncated: reader.truncated,
                        formattedText: text
                    )
                    continuation.resume(returning: UncheckedSendableBox(outcome))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
        return boxedResult.value
    } onCancel: {
        cancelFlag.cancel()
    }
}

struct ResolvedNativeWindow {
    let application: NSRunningApplication
    let window: AXUIElement
    let frame: CGRect
}

func resolveNativeWindow(processId: Int32, windowNumber: UInt32) throws -> ResolvedNativeWindow {
    guard let app = NSRunningApplication(processIdentifier: processId), !app.isTerminated else {
        throw CaptureFailure("The application closed before its window was captured.")
    }
    let application = AXUIElementCreateApplication(processId)
    configureAxTimeout(application, seconds: 1.5)
    guard let metadata = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowNumber) as? [[String: Any]],
          let capturedWindow = metadata.first(where: {
              ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowNumber
                && ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == processId
          }) else { throw CaptureFailure("The captured application window is no longer available.") }
    let capturedFrame = try nativeWindowFrame(capturedWindow)
    let rawCapturedTitle = (capturedWindow[kCGWindowName as String] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let capturedTitle = (rawCapturedTitle?.isEmpty == false) ? rawCapturedTitle : nil

    let windows = (optionalAttribute(application, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    let focusedWindow = optionalAttribute(application, kAXFocusedWindowAttribute).flatMap(asAXUIElement)
    let mainWindow = optionalAttribute(application, kAXMainWindowAttribute).flatMap(asAXUIElement)

    var candidates = windows
    if let focused = focusedWindow, !candidates.contains(where: { CFEqual($0, focused) }) {
        candidates.insert(focused, at: 0)
    }
    if let main = mainWindow, !candidates.contains(where: { CFEqual($0, main) }) {
        candidates.append(main)
    }
    guard !candidates.isEmpty else {
        throw CaptureFailure("The application did not expose accessible windows.")
    }

    // 1) Exact CGWindowID match via _AXUIElementGetWindow (immune to tabbed/overlapping same-size windows).
    if let exactIdMatch = candidates.first(where: { axWindowNumber($0) == windowNumber }) {
        return ResolvedNativeWindow(application: app, window: exactIdMatch, frame: capturedFrame)
    }

    // 2) Tolerant CGRect match (handles Retina sub-pixel rounding and empty CGWindowName).
    let frameMatches = candidates.filter { window in
        guard let axFrame = try? accessibilityWindowFrame(window) else { return false }
        return framesApproximatelyEqual(axFrame, capturedFrame, tolerance: 4.0)
    }
    if !frameMatches.isEmpty {
        let titleMatches: [AXUIElement]
        if let targetTitle = capturedTitle {
            let narrowed = frameMatches.filter { window in
                let title = (optionalAttribute(window, kAXTitleAttribute) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                return title == targetTitle
            }
            titleMatches = narrowed.isEmpty ? frameMatches : narrowed
        } else {
            titleMatches = frameMatches
        }
        if titleMatches.count == 1, let only = titleMatches.first {
            return ResolvedNativeWindow(application: app, window: only, frame: capturedFrame)
        }
        if let focused = focusedWindow, titleMatches.contains(where: { CFEqual($0, focused) }) {
            return ResolvedNativeWindow(application: app, window: focused, frame: capturedFrame)
        }
        if let main = mainWindow, titleMatches.contains(where: { CFEqual($0, main) }) {
            return ResolvedNativeWindow(application: app, window: main, frame: capturedFrame)
        }
        if let first = titleMatches.first {
            return ResolvedNativeWindow(application: app, window: first, frame: capturedFrame)
        }
    }

    // 3) Title or single-window fallback when AX frame reporting lags behind CGWindowList.
    if let targetTitle = capturedTitle,
       let byTitle = candidates.first(where: {
           (optionalAttribute($0, kAXTitleAttribute) as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) == targetTitle
       }) {
        return ResolvedNativeWindow(application: app, window: byTitle, frame: capturedFrame)
    }
    if candidates.count == 1, let single = candidates.first {
        return ResolvedNativeWindow(application: app, window: single, frame: capturedFrame)
    }
    if let focused = focusedWindow {
        return ResolvedNativeWindow(application: app, window: focused, frame: capturedFrame)
    }
    throw CaptureFailure("Accessibility could not identify the captured application window.")
}

struct NativeWindowCapture {
    let png: Data
    let width: Int
    let height: Int
    let frame: CGRect
}

func captureNativeWindow(processId: Int32, windowNumber: UInt32) async throws -> NativeWindowCapture {
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    try Task.checkCancellation()
    guard let nativeWindow = content.windows.first(where: {
        $0.windowID == windowNumber && $0.owningApplication?.processID == processId
    }) else { throw CaptureFailure("The application window closed before its screenshot was taken.") }
    let filter = SCContentFilter(desktopIndependentWindow: nativeWindow)
    let configuration = SCStreamConfiguration()
    configuration.width = Int((nativeWindow.frame.width * CGFloat(filter.pointPixelScale)).rounded())
    configuration.height = Int((nativeWindow.frame.height * CGFloat(filter.pointPixelScale)).rounded())
    configuration.showsCursor = false
    configuration.capturesAudio = false
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    try Task.checkCancellation()
    let bitmap = NSBitmapImageRep(cgImage: image)
    guard let png = bitmap.representation(using: .png, properties: [:]) else {
        throw CaptureFailure("macOS could not encode the captured window image.")
    }
    return NativeWindowCapture(png: png, width: image.width, height: image.height, frame: nativeWindow.frame)
}

func nativeApplicationIcon(_ app: NSRunningApplication) -> String? {
    if let icon = app.icon, let bytes = icon.tiffRepresentation,
       let bitmap = NSBitmapImageRep(data: bytes),
       let png = bitmap.representation(using: .png, properties: [:]) {
        return "data:image/png;base64,\(png.base64EncodedString())"
    }
    return nil
}
