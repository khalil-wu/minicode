import AppKit
import ApplicationServices
import CoreGraphics
import ScreenCaptureKit

struct CaptureFailure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

func accessibilityWindowFrame(_ window: AXUIElement) throws -> CGRect? {
    guard let position = try attribute(window, kAXPositionAttribute),
          let size = try attribute(window, kAXSizeAttribute) else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
          AXValueGetValue(size as! AXValue, .cgSize, &dimensions) else {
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
    case .noValue, .attributeUnsupported, .notImplemented: return nil
    default: throw CaptureFailure("Accessibility could not read \(name) (\(result.rawValue)).")
    }
}

final class AccessibilityTree {
    private var visited: [CFHashCode: [AXUIElement]] = [:]
    private var nextIndex: Int = 0
    private(set) var elementsByIndex: [Int: AXUIElement] = [:]

    func read(_ element: AXUIElement) throws -> [String: Any]? {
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
            if let value = try attribute(element, name) {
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
        var children: [[String: Any]] = []
        // Rows and contents can expose logical children outside a scroll view.
        // AXParent/AXWindow would introduce back edges into this native graph.
        for name in [kAXChildrenAttribute, kAXContentsAttribute, kAXRowsAttribute] {
            if let elements = try attribute(element, name) as? [AXUIElement] {
                for child in elements { if let result = try read(child) { children.append(result) } }
            }
        }
        if !children.isEmpty { node["children"] = children }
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
    guard let windows = try attribute(application, kAXWindowsAttribute) as? [AXUIElement] else {
        throw CaptureFailure("The application did not expose accessible windows.")
    }
    guard let metadata = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowNumber) as? [[String: Any]],
          let capturedWindow = metadata.first(where: {
              ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowNumber
                && ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == processId
          }) else { throw CaptureFailure("The captured application window is no longer available.") }
    let capturedFrame = try nativeWindowFrame(capturedWindow)
    let capturedTitle = capturedWindow[kCGWindowName as String] as? String
    let matchingWindows = try windows.filter { window in
        guard try accessibilityWindowFrame(window) == capturedFrame else { return false }
        let title = try attribute(window, kAXTitleAttribute) as? String
        return capturedTitle == nil || title == capturedTitle
    }
    guard matchingWindows.count == 1, let window = matchingWindows.first else {
        throw CaptureFailure("Accessibility could not identify the captured application window uniquely.")
    }
    return ResolvedNativeWindow(application: app, window: window, frame: capturedFrame)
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
