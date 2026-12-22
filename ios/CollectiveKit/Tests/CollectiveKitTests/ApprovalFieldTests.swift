import XCTest
@testable import CollectiveKit

final class ApprovalFieldTests: XCTestCase {
    func testLabelsEveryArgumentAndKeepsItsFullValue() {
        let long = String(repeating: "x", count: 5000)
        let input = JSONValue.object([
            "url": .string("https://example.com/a"), "dryRun": .bool(false), "max_results": .number(5),
            "body": .string(long), "note": .null, "empty": .string(""),
        ])
        XCTAssertEqual(ApprovalField.fields(for: input), [
            ApprovalField(label: "Body", value: long),
            ApprovalField(label: "Dry run", value: "No"),
            ApprovalField(label: "Empty", value: "(empty)"),
            ApprovalField(label: "Max results", value: "5"),
            ApprovalField(label: "Note", value: "None"),
            ApprovalField(label: "Web page", value: "https://example.com/a"),
        ])
    }

    func testNeverMergesTwoArgumentsUnderOneLabel() {
        let fields = ApprovalField.fields(for: .object(["q": .string("b"), "query": .string("a")]))
        XCTAssertEqual(fields?.map(\.label), ["q", "query"])
        XCTAssertNil(ApprovalField.fields(for: .string("raw")))
    }
}
