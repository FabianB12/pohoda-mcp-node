import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Runs the real run-server.ps1 against a throwaway root with a fake tsc and server.
 * Needs PowerShell (powershell.exe on Windows, or pwsh); skipped where neither exists.
 */
const shell = ["pwsh", "powershell"].find((candidate) => spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0);

const FAKE_TSC = `
const fs = require("node:fs");
const path = require("node:path");
const root = process.cwd();
fs.appendFileSync(path.join(root, "builds.log"), "build\\n");
process.stdout.write("tsc stdout noise\\n");
process.stderr.write("tsc stderr noise\\n");
if (fs.existsSync(path.join(root, "FAIL_BUILD"))) {
  // tsc emits despite type errors by default: simulate a partial emit plus failure.
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "index.js"), "console.log('partial-build-started');\\n");
  process.exit(2);
}
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "index.js"), "console.log('server-started');\\n");
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(withTypescript = true): string {
  const root = mkdtempSync(join(tmpdir(), "pohoda-launcher-"));
  roots.push(root);
  copyFileSync(join(import.meta.dirname, "..", "run-server.ps1"), join(root, "run-server.ps1"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "index.ts"), "export {};\n");
  writeFileSync(join(root, "package.json"), "{}\n");
  writeFileSync(join(root, "tsconfig.json"), "{}\n");
  if (withTypescript) {
    mkdirSync(join(root, "node_modules", "typescript", "bin"), { recursive: true });
    writeFileSync(join(root, "node_modules", "typescript", "bin", "tsc"), FAKE_TSC);
  }
  return root;
}

function launch(root: string) {
  const run = spawnSync(shell!, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "run-server.ps1")], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_PATH: process.execPath },
    timeout: 60_000
  });
  const builds = existsSync(join(root, "builds.log")) ? readFileSync(join(root, "builds.log"), "utf8").split("\n").filter(Boolean).length : 0;
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, builds };
}

describe.skipIf(!shell)("run-server.ps1 launcher", () => {
  it("builds when dist is missing, keeps build logs off stdout and reuses an up-to-date build", () => {
    const root = makeRoot();
    const first = launch(root);
    expect(first).toMatchObject({ status: 0, builds: 1 });
    expect(first.stdout.trim()).toBe("server-started");
    expect(first.stderr).toContain("tsc stdout noise");
    expect(first.stderr).toContain("tsc stderr noise");

    const second = launch(root);
    expect(second).toMatchObject({ status: 0, builds: 1 });
    expect(second.stdout.trim()).toBe("server-started");
  }, 120_000);

  it("rebuilds when sources or package inputs are newer than the last successful build", () => {
    const root = makeRoot();
    expect(launch(root).builds).toBe(1);
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(root, "src", "index.ts"), future, future);
    expect(launch(root)).toMatchObject({ status: 0, builds: 2 });
    const later = new Date(Date.now() + 120_000);
    utimesSync(join(root, "package.json"), later, later);
    expect(launch(root)).toMatchObject({ status: 0, builds: 3 });
  }, 120_000);

  it("fails clearly and never starts an old or partial build after a failed build", () => {
    const root = makeRoot();
    expect(launch(root).status).toBe(0);
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(root, "src", "index.ts"), future, future);
    writeFileSync(join(root, "FAIL_BUILD"), "");

    const failed = launch(root);
    expect(failed.status).not.toBe(0);
    expect(failed.stdout.trim()).toBe("");
    expect(failed.stderr).toMatch(/build failed \(exit code 2\)/);

    // The partial dist/index.js is newer than the sources, but without a success stamp it is not trusted.
    const again = launch(root);
    expect(again.status).not.toBe(0);
    expect(again.stdout.trim()).toBe("");
    expect(again.builds).toBe(3);
  }, 120_000);

  it("explains a missing TypeScript install instead of starting", () => {
    const root = makeRoot(false);
    const run = launch(root);
    expect(run.status).not.toBe(0);
    expect(run.stdout.trim()).toBe("");
    expect(run.stderr).toContain("npm ci");
  }, 60_000);
});
