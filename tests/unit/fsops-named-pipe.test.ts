import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const fixture = `import os, pathlib, sys, tempfile
source, target = sys.argv[1:]
ns = {"__name__": "fixture"}
exec(compile(pathlib.Path(source).read_text(), source, "exec"), ns)
with tempfile.TemporaryDirectory(prefix="fsops-pipe-") as root:
    root = str(pathlib.Path(root).resolve())
    ns["WORKSPACE"] = ns["HOME"] = root
    os.mkfifo(os.path.join(root, "a-pipe"))
    pathlib.Path(root, "notes.txt").write_text("nothing\\nfind this needle\\n")
    sys.argv = ["fsops", "grep", "--max-matches", "5", "--", "needle", target]
    ns["main"]()
`;

it.skipIf(process.platform === "win32").each([
  [".", [{ path: "notes.txt", line: 2, text: "find this needle" }]],
  ["a-pipe", []],
])("searches %s without waiting on a named pipe", (target, matches) => {
  const result = spawnSync("python3", ["-I", "-c", fixture, resolve("docker/sandbox/fsops"), target as string], { encoding: "utf8", timeout: 10_000 });
  expect(result.signal).toBeNull();
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout.replace("PORTALFS1 ", ""))).toEqual({ ok: true, matches, truncated: false });
}, 15_000);
