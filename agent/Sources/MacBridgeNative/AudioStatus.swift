import CoreAudio
import MacBridgeCore

/// Read the output device directly. AppleScript's Standard Additions can wait on
/// an OS service and must not run on the command receiver's main thread.
enum AudioStatus {
    private static let reader = BoundedRead<JSON>()
    static func readBounded() async -> JSON {
        await reader.read(timeout: .seconds(2)) { read() } ?? .null
    }
    static func read() -> JSON {
        var device = AudioDeviceID(0)
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr,
              device != kAudioObjectUnknown else { return .null }
        func scalar(_ channel: UInt32) -> Float32? {
            var property = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeScalar,
                                                      mScope: kAudioDevicePropertyScopeOutput, mElement: channel)
            var result: Float32 = 0, bytes = UInt32(MemoryLayout<Float32>.size)
            guard AudioObjectGetPropertyData(device, &property, 0, nil, &bytes, &result) == noErr,
                  result.isFinite else { return nil }
            return result
        }
        let volume: Float32?
        if let main = scalar(kAudioObjectPropertyElementMain) { volume = main }
        else {
            let channels = [scalar(1), scalar(2)].compactMap { $0 }
            volume = channels.isEmpty ? nil : channels.reduce(0, +) / Float32(channels.count)
        }
        var mute = UInt32(0)
        address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyMute,
                                              mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        size = UInt32(MemoryLayout<UInt32>.size)
        guard let volume, AudioObjectGetPropertyData(device, &address, 0, nil, &size, &mute) == noErr else { return .null }
        return .object(["volume": .number(Double(max(0, min(100, (volume * 100).rounded())))), "muted": .bool(mute != 0)])
    }
}
