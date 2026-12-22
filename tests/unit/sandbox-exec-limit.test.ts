import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { Config } from "@/sandboxd/config";
import type { Docker } from "@/sandboxd/docker";
import { Manager } from "@/sandboxd/manager";
import { MAX_EXEC_SECONDS, workspaceExec } from "@/sandboxd/templates";

const execId = "a".repeat(16);

it("builds a valid workspace command at the maximum configured time limit", async () => {
  const manager = new Manager({} as Docker, { maxExecs: 4, maxExecSeconds: MAX_EXEC_SECONDS } as Config);
  let argv: string[] = [];
  // Stop once the command has been validated and would be sent to Docker.
  Object.assign(manager, {
    ensure: async () => "container",
    docker: { execCreate: async (_id: string, spec: { Cmd: string[] }) => { argv = spec.Cmd; throw new Error("validated"); } },
  });
  await expect(manager.exec("a".repeat(20), { execId, command: "ls", timeoutMs: MAX_EXEC_SECONDS * 1000, isolation: "runc" } as never,
    { onStart() {}, onOut() {}, onErr() {} } as never, new AbortController().signal)).rejects.toThrow("validated");
  expect(argv[argv.indexOf("--timeout") + 1]).toBe("3605");
  expect(() => workspaceExec({ execId, command: "ls", timeoutSec: 3606 })).toThrow("from 1 to 3605");
});

it.skipIf(process.platform === "win32")("run-agent runs a command with the padded limit", () => {
  const root = mkdtempSync(join(tmpdir(), "run-agent-"));
  try {
    const argv = workspaceExec({ execId, command: "echo ran", timeoutSec: 3605 }).slice(1);
    const source = readFileSync("docker/sandbox/run-agent", "utf8").replace('"/home/agent/workspace"', JSON.stringify(root)).replace('"/tmp/.portal/runs"', JSON.stringify(join(root, "runs")));
    const result = spawnSync("python3", ["-I", "-c", source, ...argv], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
    expect(result.stderr).toContain("portal-run-started");
    expect(result.stderr).not.toContain("run-agent:");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
