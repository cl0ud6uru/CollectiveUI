import XCTest
@testable import CollectiveKit

final class HomeSuggestionTests: XCTestCase {
    func testReplacesAnUntouchedSuggestionAndKeepsTypedText() {
        let email = HomeSuggestion.all[0], plan = HomeSuggestion.all[3]
        XCTAssertEqual(HomeSuggestion.draft(byAdding: email, to: "  "), email.text)
        XCTAssertEqual(HomeSuggestion.draft(byAdding: plan, to: email.text), plan.text)
        XCTAssertEqual(HomeSuggestion.draft(byAdding: plan, to: "Hello"), "Hello " + plan.text)
    }
}
