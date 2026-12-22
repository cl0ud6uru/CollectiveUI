import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ApprovalInput } from "@/components/chat/approval-input";
import { approvalFields } from "@/lib/chat/approval-fields";

it("labels every argument and keeps its full value", () => {
  const long = "x".repeat(5000);
  expect(approvalFields({ url: "https://example.com/a", maxResults: 5, dry_run: false, body: long, to: ["a@x.test", "b@x.test"], none: null, empty: "" })).toEqual([
    { label: "Web page", value: "https://example.com/a", code: false },
    { label: "Max results", value: "5", code: false },
    { label: "Dry run", value: "No", code: false },
    { label: "Body", value: long, code: false },
    { label: "To", value: "a@x.test\nb@x.test", code: false },
    { label: "None", value: "None", code: false },
    { label: "Empty", value: "(empty)", code: false },
  ]);
});

it("keeps nested values exact and never merges two arguments under one label", () => {
  expect(approvalFields({ filter: { a: [1] } })).toEqual([{ label: "Filter", value: '{\n  "a": [\n    1\n  ]\n}', code: true }]);
  expect(approvalFields({ query: "a", q: "b" })?.map((f) => f.label)).toEqual(["query", "q"]);
  expect(approvalFields({ constructor: "x" })?.[0].label).toBe("Constructor");
  expect(approvalFields("raw")).toBeNull();
  expect(approvalFields([1])).toBeNull();
});

it("shows readable rows with the exact JSON still available, and escapes values", () => {
  const html = renderToStaticMarkup(createElement(ApprovalInput, { value: { url: "https://example.com/<b>" } }));
  expect(html).toContain("Web page");
  expect(html).toContain("Technical details");
  expect(html).toContain("https://example.com/&lt;b&gt;");
  expect(html).not.toContain("<b>");
});
