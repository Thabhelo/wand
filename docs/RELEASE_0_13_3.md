# Wand 0.13.3 — read and connection reliability

Build 38 passed signing, Apple notarization and artifact verification in [release run 50695881646](https://github.com/Thabhelo/wand/actions/runs/50695881646). Public download and SHA-256 matched the verified artifact after website deployment `29122b92-7f77-4d60-bff7-407bab6d290a`. SHA-256: `1ce879041d03bef9f242de2bc22e5d917048981fb1584862732c7ee562da3bab`. Gatekeeper accepted the DMG as Notarized Developer ID; team `58XWD3LBSS` matches the existing owner-signed release.

## Problem and limits of the evidence

One customer's retained build-34/macOS-27 records contain twelve read commands that reached the 15-second timeout and one read interrupted by a disconnection. These are terminal outcomes, not OS stack traces; they do not establish which OS service or network event caused each historical failure.

Source inspection identified unbounded optional OS reads in the serial command path. A live read probe also stalled when AppleScript was moved to a background thread, so that approach was replaced rather than released. A separate regression reproduced how a rejected relay handler left its promise chain rejected and prevented subsequent messages from being processed.

## Fixes

- Volume/mute reads use Core Audio rather than Standard Additions AppleScript.
- Optional audio, playback and system reads run independently with two-second budgets. Missing data stays unknown; Wand does not manufacture a volume or a successful playback result.
- Playback AppleScript is isolated in a bounded helper process, restricted to closed, already-running media targets with an existing Automation grant. No user-provided script is executed.
- App discovery has a three-second budget and coalesces concurrent work. If Spotlight or a volume stalls, callers receive the previous catalog plus current running apps; discovery can finish in the background. A fallback is best effort, not a guarantee that every installed app was discovered.
- Each service has at most one in-flight worker. Repeated requests cannot spawn unlimited hung reads.
- A failed relay message handler cannot poison later heartbeat/result/hello processing.
- A WebSocket send that stalls for ten seconds cancels that socket so the existing reconnect loop can recover. Commands are never replayed on reconnect.

The relay's 15-second command timeout, permission boundaries and fail-fast offline policy remain unchanged.

## Verification

- 73 Cloudflare relay tests passed, including recovery after a rejected socket handler.
- Native modules compiled with Swift 6 using the direct build fallback on the owner's Mac; the local SwiftPM ManifestAPI installation remains mismatched.
- 58 shared protocol fixtures and the standalone core policy checks passed.
- Live native probe: 20 status reads and two app-list reads returned contract-valid results. Audio was available on all 20 status reads; the slowest command took 0.373 seconds. This was a read-only native probe, not a Muse or customer-device test.
- New bounded-read regression tests exercise stalled-service deadlines, one-worker coalescing, independent services and recovery after late completion. All 64 Swift tests passed on the Mac release runner, including these regressions.
- No customer Mac was controlled or changed. Customers on older builds need the new Mac release for native-read and send-watchdog changes; the relay correction is already deployed as version `55d40901-76c9-48d5-9065-998871bf075b`.
