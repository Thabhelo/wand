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
                    return {name of current track, artist of current track, player state is playing}
                end tell
            end timeout
            """
            var error: NSDictionary?
            guard let script = NSAppleScript(source: source) else { continue }
            let result = script.executeAndReturnError(&error)
            guard error == nil, result.numberOfItems == 3 else { continue }
            let state = normalized(title: result.atIndex(1)?.stringValue, artist: result.atIndex(2)?.stringValue, source: name)
            if var value = state.object { value["playing"] = .bool(result.atIndex(3)?.booleanValue ?? false); return .object(value) }
        }
        return .null
    }
}
