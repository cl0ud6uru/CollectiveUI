import XCTest
@testable import CollectiveKit

final class SidebarSearchTests: XCTestCase {
    @MainActor
    func testExplicitSearchFindsAccessibleBotsByNameOrLabel() async {
        let search = SidebarSearch()
        var assistant = TargetOption(kind: "bot", id: "one", name: "Research")
        assistant.hidden = true
        assistant.label = "Reports"
        let bots = [assistant, TargetOption(kind: "bot", id: "two", name: "Editor")]
        XCTAssertTrue(search.matchingBots(in: bots).isEmpty)
        search.text = " REsearch "
        XCTAssertEqual(search.matchingBots(in: bots), [assistant])
        search.text = "Research Rep"
        XCTAssertEqual(search.matchingBots(in: bots), [assistant])
        search.text = "report"
        await search.load(after: .zero) { _ in throw URLError(.notConnectedToInternet) }
        XCTAssertEqual(search.history, .failed)
        XCTAssertEqual(search.matchingBots(in: bots), [assistant])
    }

    func testMalformedHistoryIsNotReportedAsNoMatches() throws {
        let decoder = JSONDecoder()
        XCTAssertThrowsError(try decoder.decode(SearchResponse.self, from: Data("{}".utf8)))
        XCTAssertThrowsError(try decoder.decode(SearchResponse.self, from: Data(#"{"results":false}"#.utf8)))
        XCTAssertTrue(try decoder.decode(SearchResponse.self, from: Data(#"{"results":[]}"#.utf8)).results.isEmpty)
    }

    @MainActor
    func testRetryDistinguishesFailureFromEmptyResults() async {
        let search = SidebarSearch()
        search.text = " Launch  "
        let request = search.requestID
        await search.load(after: .zero) { _ in throw APIError.invalidResponse }
        XCTAssertEqual(search.history, .failed)
        search.reload()
        XCTAssertNotEqual(search.requestID, request)
        XCTAssertEqual(search.history, .loading)
        await search.load(after: .zero) { query in
            XCTAssertEqual(query, "Launch")
            return []
        }
        XCTAssertEqual(search.history, .matches([]))
        search.text = "   "
        await search.load(after: .zero) { _ in
            XCTFail("Blank queries should stay local")
            return []
        }
        XCTAssertEqual(search.history, .idle)
    }

    @MainActor
    func testLatestQueryWinsEvenAfterRetypingAndLateErrors() async throws {
        let results = try JSONDecoder().decode([SearchResult].self, from: Data(
            #"[{"conversationId":"1"},{"conversationId":"1"},{"conversationId":"2"}]"#.utf8
        ))
        let search = SidebarSearch()
        search.text = "plan"
        await search.load(after: .zero) { _ in
            search.text = "planning"
            search.text = "plan"
            await search.load(after: .zero) { _ in results }
            throw APIError.invalidResponse
        }
        XCTAssertEqual(search.history, .matches([results[0], results[2]]))
        search.text = "project"
        XCTAssertEqual(search.history, .loading)
        await search.load(after: .zero) { _ in
            search.text = ""
            return results
        }
        XCTAssertEqual(search.history, .idle)
    }
}
