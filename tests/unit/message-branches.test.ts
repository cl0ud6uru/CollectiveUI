import { expect, it } from "vitest";
import { indexMessageBranches } from "@/lib/chat/branches";

it("indexes long paths once and follows the newest child at each fork", () => {
  let traversals = 0;
  function* history() {
    traversals++;
    yield { id: "old-root", parentId: null, createdAt: 0 };
    for (let i = 0; i < 3000; i++) yield { id: String(i), parentId: i ? String(i - 1) : null, createdAt: i + 1 };
    yield { id: "older-branch", parentId: "1", createdAt: 1 };
    yield { id: "latest-branch", parentId: "2998", createdAt: 4000 };
  }
  const branches = indexMessageBranches({ [Symbol.iterator]: history });
  expect(branches.siblings(null).map(row => row.id)).toEqual(["old-root", "0"]);
  expect(branches.siblings("1").map(row => row.id)).toEqual(["older-branch", "2"]);
  for (let i = 0; i < 2999; i++) expect(branches.siblings(String(i)).length).toBeGreaterThan(0);
  expect(branches.latestLeaf("0")).toBe("latest-branch");
  expect(branches.latestLeaf("old-root")).toBe("old-root");
  expect(traversals).toBe(1);
});
