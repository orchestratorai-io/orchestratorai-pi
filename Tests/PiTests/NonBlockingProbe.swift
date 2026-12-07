import XCTest

/// Holds a probe's work and its result behind a lock, so the background
/// queue and the waiting test never share unsynchronized state.
private final class LockedProbe<T>: @unchecked Sendable {
    private let lock = NSLock()
    private let work: () -> T
    private var result: T?

    init(_ work: @escaping () -> T) { self.work = work }

    func run() {
        let value = work()
        lock.withLock { result = value }
    }

    var value: T? { lock.withLock { result } }
}

extension XCTestCase {
    /// Runs `work` off the main thread. If it is still blocked on `fifo` after a
    /// few seconds, a writer is opened and closed to release it, and the test fails.
    func withoutBlocking<T>(on fifo: URL, file: StaticString = #filePath, line: UInt = #line,
                            _ work: @escaping () -> T) -> T? {
        let done = expectation(description: "returned without waiting for a writer")
        let probe = LockedProbe(work)
        DispatchQueue.global().async {
            probe.run()
            done.fulfill()
        }
        if XCTWaiter().wait(for: [done], timeout: 3) != .completed {
            XCTFail("blocked waiting on a pipe", file: file, line: line)
            let writer = open(fifo.path, O_WRONLY | O_NONBLOCK)
            if writer >= 0 { close(writer) }
            _ = XCTWaiter().wait(for: [done], timeout: 5)
        }
        return probe.value
    }
}
