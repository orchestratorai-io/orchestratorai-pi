import Darwin
import XCTest
@testable import Pi

/// `DurableFile.retryingInterrupts` repeats a call only while it fails with
/// `EINTR`, and returns any success or any other failure from the first call
/// that produces it, leaving that call's `errno` in place.
final class DurableFileRetryTests: XCTestCase {
    func testRetriesAnInterruptedCallUntilItSucceeds() {
        var calls = 0
        let result = DurableFile.retryingInterrupts {
            calls += 1
            if calls < 3 { errno = EINTR; return -1 }
            return 7
        }
        XCTAssertEqual(result, 7)
        XCTAssertEqual(calls, 3)
    }

    func testReturnsAnotherFailureAtOnceWithItsErrno() {
        var calls = 0
        let result = DurableFile.retryingInterrupts {
            calls += 1
            errno = ENOENT
            return -1
        }
        XCTAssertEqual(result, -1)
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(errno, ENOENT)
        XCTAssertEqual(DurableFile.fileError().code, .ENOENT)
    }

    func testStopsRetryingWhenAnInterruptGivesWayToAnotherFailure() {
        var calls = 0
        let result = DurableFile.retryingInterrupts {
            calls += 1
            errno = calls == 1 ? EINTR : EACCES
            return -1
        }
        XCTAssertEqual(result, -1)
        XCTAssertEqual(calls, 2)
        XCTAssertEqual(errno, EACCES)
    }

    func testReturnsSuccessAtOnceEvenWhenErrnoIsStale() {
        var calls = 0
        errno = EINTR
        let result = DurableFile.retryingInterrupts {
            calls += 1
            return 0
        }
        XCTAssertEqual(result, 0)
        XCTAssertEqual(calls, 1)
    }

    func testRetriesARealInterruptedOpenOfAMissingFile() {
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
        var calls = 0
        let descriptor = DurableFile.retryingInterrupts {
            calls += 1
            if calls == 1 { errno = EINTR; return -1 }
            return open(missing, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        }
        XCTAssertEqual(descriptor, -1)
        XCTAssertEqual(errno, ENOENT)
        XCTAssertEqual(calls, 2)
    }
}
