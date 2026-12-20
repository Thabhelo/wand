import Foundation

/// A slow OS service must not hold the command receiver or create an unbounded
/// number of stuck workers. Callers share one read; their deadlines are independent.
public actor BoundedRead<Value: Sendable> {
    private var running = false
    private var waiters: [UUID: CheckedContinuation<Value?, Never>] = [:]
    public init() {}
    var pendingCallerCount: Int { waiters.count }

    public func read(timeout: Duration, operation: @escaping @Sendable () async -> Value) async -> Value? {
        let id = UUID()
        return await withCheckedContinuation { continuation in
            waiters[id] = continuation
            if !running {
                running = true
                Task {
                    let value = await Task.detached(priority: .userInitiated, operation: operation).value
                    complete(value)
                }
            }
            Task {
                try? await Task.sleep(for: timeout)
                expire(id)
            }
        }
    }
    private func complete(_ value: Value) {
        running = false
        let current = Array(waiters.values)
        waiters.removeAll()
        for waiter in current { waiter.resume(returning: value) }
    }
    private func expire(_ id: UUID) {
        waiters.removeValue(forKey: id)?.resume(returning: nil)
    }
}
