import XCTest
@testable import MacBridgeCore

private actor SlowReadFixture {
    private var gate: CheckedContinuation<Int, Never>?
    private(set) var starts = 0
    func read() async -> Int {
        starts += 1
        return await withCheckedContinuation { gate = $0 }
    }
    func release() { gate?.resume(returning: 42); gate = nil }
}

@MainActor final class BoundedReadTests: XCTestCase {
    func testStalledServiceReturnsByDeadlineAndSharesOneWorker() async {
        let reader = BoundedRead<Int>(), fixture = SlowReadFixture()
        let clock = ContinuousClock()
        let start = clock.now
        let first = await reader.read(timeout: .milliseconds(30)) { await fixture.read() }
        let second = await reader.read(timeout: .milliseconds(30)) { await fixture.read() }
        XCTAssertNil(first); XCTAssertNil(second)
        XCTAssertLessThan(start.duration(to: clock.now), .seconds(1))
        let starts = await fixture.starts
        XCTAssertEqual(starts, 1, "A stalled service must not spawn a worker on every retry")
        let unrelated = BoundedRead<Int>()
        let value = await unrelated.read(timeout: .seconds(1)) { 7 }
        XCTAssertEqual(value, 7, "One stuck service cannot block unrelated reads")
        await fixture.release()
    }
    func testLateCompletionDoesNotResumeExpiredCallerAndFutureReadsRecover() async {
        let reader = BoundedRead<Int>(), fixture = SlowReadFixture()
        let expired = await reader.read(timeout: .milliseconds(20)) { await fixture.read() }
        XCTAssertNil(expired)
        let waiting = Task { await reader.read(timeout: .seconds(1)) { await fixture.read() } }
        for _ in 0..<1000 {
            if await reader.pendingCallerCount == 1 { break }
            await Task.yield()
        }
        let pending = await reader.pendingCallerCount
        XCTAssertEqual(pending, 1)
        await fixture.release()
        let recovered = await waiting.value
        XCTAssertEqual(recovered, 42)
        let fresh = await reader.read(timeout: .seconds(1)) { 99 }
        XCTAssertEqual(fresh, 99)
    }
}
