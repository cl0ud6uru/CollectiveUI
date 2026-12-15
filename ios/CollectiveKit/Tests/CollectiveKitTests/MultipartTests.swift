import Foundation
import XCTest
@testable import CollectiveKit

final class MultipartTests: XCTestCase {
    func testFileBackedBodyPreservesBytesAndCanBeRemoved() throws {
        let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".pdf")
        let bytes = Data(repeating: 0x48, count: 200_000)
        try bytes.write(to: source)
        defer { try? FileManager.default.removeItem(at: source) }
        let body = try Multipart.prepare(fileAt: source, mimeType: "application/pdf")
        defer { body.remove() }
        let expected = Multipart.body(boundary: body.boundary, fieldName: "file", filename: source.lastPathComponent, mimeType: "application/pdf", data: bytes)
        XCTAssertEqual(try Data(contentsOf: body.url), expected)
        body.remove()
        XCTAssertFalse(FileManager.default.fileExists(atPath: body.url.path))
    }

    func testOversizedSparseFileIsRejectedBeforeCreatingAnUpload() throws {
        let source = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        XCTAssertTrue(FileManager.default.createFile(atPath: source.path, contents: nil))
        defer { try? FileManager.default.removeItem(at: source) }
        let handle = try FileHandle(forWritingTo: source)
        try handle.truncate(atOffset: UInt64(Multipart.maximumFileBytes) + 1)
        try handle.close()
        XCTAssertThrowsError(try Multipart.prepare(fileAt: source, mimeType: "application/octet-stream")) { error in
            XCTAssertTrue(error is AttachmentSizeError)
        }
    }
}
