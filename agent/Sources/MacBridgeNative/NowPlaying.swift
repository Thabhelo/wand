import AppKit
import Carbon
import MacBridgeCore

public enum NowPlayingReader {
    private static let reader = BoundedRead<JSON>()
    public static func normalized(title: String?, artist: String?, source: String) -> JSON {
        guard ["Music", "Spotify"].contains(source), let title, !title.isEmpty,
              let artist, !artist.isEmpty else { return .null }
        return .object(["title": .string(String(title.prefix(500))),
                        "artist": .string(String(artist.prefix(500))), "source_app": .string(source)])
    }
    /// Read only already-running, already-authorized apps. A state request never
    /// launches a media app or opens an Automation permission prompt.
    @MainActor public static func read() async -> JSON {
        let targets = [("com.apple.Music", "Music"), ("com.spotify.client", "Spotify")].filter {
            !NSRunningApplication.runningApplications(withBundleIdentifier: $0.0).isEmpty
        }
        guard !targets.isEmpty else { return .null }
        return await reader.read(timeout: .seconds(2)) { collect(targets) } ?? .null
    }
    private static func collect(_ targets: [(String, String)]) -> JSON {
        for (bundle, name) in targets {
            let permitted: Bool = {
                guard let address = NSAppleEventDescriptor(descriptorType: typeApplicationBundleID, data: Data(bundle.utf8)) else { return false }
                return AEDeterminePermissionToAutomateTarget(address.aeDesc, typeWildCard, typeWildCard, false) == noErr
            }()
            guard permitted else { continue }
            let source = """
            with timeout of 1 seconds
                tell application id "\(bundle)"
                    if player state is stopped then return {}
                    return (name of current track) & (ASCII character 31) & (artist of current track) & (ASCII character 31) & ((player state is playing) as text)
                end tell
            end timeout
            """
            // Isolate AppleScript in a bounded child process: an unresponsive media
            // service cannot block Wand's main actor or its other native reads.
            let task = Process(), output = Pipe()
            task.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            task.arguments = ["-e", source]
            task.standardOutput = output; task.standardError = FileHandle.nullDevice
            do { try task.run() } catch { continue }
            let deadline = ContinuousClock.now + .milliseconds(1500)
            while task.isRunning && ContinuousClock.now < deadline { Thread.sleep(forTimeInterval: 0.01) }
            if task.isRunning { task.terminate(); continue }
            guard task.terminationStatus == 0 else { continue }
            let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                .trimmingCharacters(in: .newlines)
            let fields = text.components(separatedBy: String(UnicodeScalar(31)))
            guard fields.count == 3 else { continue }
            let state = normalized(title: fields[0], artist: fields[1], source: name)
            if var value = state.object { value["playing"] = .bool(fields[2] == "true"); return .object(value) }
        }
        return .null
    }
}
