import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createWriteStream, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import lockfile from "proper-lockfile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliXmlTransport, PohodaLockCompromisedError, classifyResponseOutcome, defaultProcessRunner, waitForStreamFinished } from "../src/pohoda/transport.js";

const retainedDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(retainedDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("CliXmlTransport", () => {
  it("renders official single-file INI fields", () => {
    expect(CliXmlTransport.renderIni({
      inputXml: "C:\\job\\request.xml",
      responseXml: "C:\\job\\response.xml",
      database: "StwPh_12345678_2026",
      checkDuplicity: true,
      formatOutput: false
    })).toBe("[XML]\r\n"
      + "input_xml=C:\\job\\request.xml\r\n"
      + "response_xml=C:\\job\\response.xml\r\n"
      + "database=StwPh_12345678_2026\r\n"
      + "check_duplicity=1\r\n"
      + "format_output=0\r\n");
  });

  it("omits database in no-database mode and includes XSLT fields only when configured", () => {
    const ini = CliXmlTransport.renderIni({
      inputXml: "in.xml",
      responseXml: "out.xml",
      database: "",
      checkDuplicity: false,
      formatOutput: false,
      xsltInput: "in.xslt",
      xsltOutput: "out.xslt"
    });

    expect(ini).not.toContain("database=");
    expect(ini).toContain("check_duplicity=0\r\n");
    expect(ini).toContain("XSLT_input=in.xslt\r\n");
    expect(ini).toContain("XSLT_output=out.xslt\r\n");
  });

  it("renders and validates directory INI mode", () => {
    expect(CliXmlTransport.renderDirectoryIni({
      inputDir: "C:\\in",
      responseDir: "C:\\out",
      database: "Db",
      checkDuplicity: true,
      actionAfterProcessing: "2",
      moveTo: "C:\\done"
    })).toContain("action_after_processing=2\r\nMove_to=C:\\done\r\n");

    expect(() => CliXmlTransport.renderDirectoryIni({
      inputDir: "C:\\in",
      database: "Db",
      checkDuplicity: true,
      actionAfterProcessing: "2"
    })).toThrow(/Move_to/);
  });

  it("writes isolated job files and parses a mocked Pohoda response", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-xml-"));
    retainedDirs.push(workDir);

    const transport = new CliXmlTransport({
      exePath: process.execPath,
      username: "Admin",
      password: "secret",
      workDir,
      keepSuccessfulJobs: true,
      processRunner: async ({ responseXml }) => {
        await writeFile(responseXml, '<rsp:responsePack state="ok" programVersion="x" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd" />');
        return 0;
      }
    });

    const result = await transport.exchange("<xml />", "Db");
    expect(result.xml).toContain('state="ok"');
    expect(result.database).toBe("Db");
    expect(result.jobRetained).toBe(true);
    expect(existsSync(join(result.jobDir, "request.xml"))).toBe(true);
    expect(await readFile(join(result.jobDir, "xml_imp.ini"), "utf8")).toContain("database=Db");
  });

  it("writes request XML and decodes response XML as Windows-1250", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-xml-"));
    retainedDirs.push(workDir);
    const iconv = await import("iconv-lite");
    const responseNote = "Nov\u00e1k";
    const requestText = "\u017dlu\u0165ou\u010dk\u00fd k\u016f\u0148";
    const transport = new CliXmlTransport({
      exePath: process.execPath,
      username: "Admin",
      password: "",
      workDir,
      keepSuccessfulJobs: true,
      processRunner: async ({ responseXml }) => {
        await writeFile(responseXml, iconv.default.encode(`<rsp:responsePack state="ok" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd"><rsp:responsePackItem id="i1" state="ok"><rsp:note>${responseNote}</rsp:note></rsp:responsePackItem></rsp:responsePack>`, "win1250"));
        return 0;
      }
    });

    const result = await transport.exchange(`<?xml version="1.0" encoding="Windows-1250"?><x>${requestText}</x>`, "Db");
    expect((await readFile(join(result.jobDir, "request.xml"))).includes(iconv.default.encode("\u017d", "win1250"))).toBe(true);
    expect(result.xml).toContain(responseNote);
  });

  it("serializes same-database calls while allowing different databases up to the global cap", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-xml-"));
    retainedDirs.push(workDir);
    const events: string[] = [];
    const activeByDatabase = new Map<string, number>();
    let activeTotal = 0;
    let maxActiveTotal = 0;
    let maxActiveSame = 0;
    const releaseFirstSame = deferred<void>();
    const releaseDifferentDatabase = deferred<void>();
    let firstSameStarted = false;

    const transport = new CliXmlTransport({
      exePath: process.execPath,
      username: "Admin",
      password: "",
      workDir,
      maxParallelProcesses: 2,
      keepSuccessfulJobs: false,
      processRunner: async ({ database, responseXml }) => {
        events.push(`start:${database}`);
        activeTotal += 1;
        activeByDatabase.set(database, (activeByDatabase.get(database) ?? 0) + 1);
        maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
        maxActiveSame = Math.max(maxActiveSame, activeByDatabase.get("Same") ?? 0);
        if (database === "Same" && !firstSameStarted) {
          firstSameStarted = true;
          await releaseFirstSame.promise;
        } else if (database !== "Same") {
          await releaseDifferentDatabase.promise;
        }
        activeByDatabase.set(database, (activeByDatabase.get(database) ?? 1) - 1);
        activeTotal -= 1;
        events.push(`end:${database}`);
        await writeFile(responseXml, '<rsp:responsePack state="ok" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd" />');
        return 0;
      }
    });

    const firstSame = transport.exchange("<a />", "Same");
    let other: Promise<unknown> | undefined;
    let secondSame: Promise<unknown> | undefined;
    let third: Promise<unknown> | undefined;
    try {
      await waitFor(() => events.includes("start:Same"));
      other = transport.exchange("<c />", "Other");
      await waitFor(() => activeTotal === 2);

      secondSame = transport.exchange("<b />", "Same");
      third = transport.exchange("<d />", "Third");
      releaseFirstSame.resolve();
      releaseDifferentDatabase.resolve();
      await Promise.all([firstSame, secondSame, other, third]);
    } catch (error) {
      releaseFirstSame.resolve();
      releaseDifferentDatabase.resolve();
      await Promise.allSettled([firstSame, other, secondSame, third].filter(Boolean) as Promise<unknown>[]);
      throw error;
    }

    expect(events.indexOf("end:Same")).toBeLessThan(events.lastIndexOf("start:Same"));
    expect(events).toContain("start:Other");
    expect(events).toContain("start:Third");
    expect(maxActiveSame).toBe(1);
    expect(maxActiveTotal).toBe(2);
  });

  it("surfaces queue timeout for same-database lock contention", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-xml-"));
    retainedDirs.push(workDir);

    const transport = new CliXmlTransport({
      exePath: process.execPath,
      username: "Admin",
      password: "",
      workDir,
      queueTimeoutSeconds: 0.02,
      processRunner: async ({ responseXml }) => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        await writeFile(responseXml, '<rsp:responsePack state="ok" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd" />');
        return 0;
      }
    });

    await expect(Promise.all([
      transport.exchange("<a />", "Same"),
      transport.exchange("<b />", "Same")
    ])).rejects.toThrow(/queue lock/);
  });

  it("passes argv-style Pohoda command to the default runner", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-xml-"));
    retainedDirs.push(workDir);
    const runner = vi.fn(async ({ command, responseXml }) => {
      await writeFile(responseXml, '<rsp:responsePack state="ok" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd" />');
      expect(command[1]).toBe("/XML");
      expect(command[2]).toBe("Admin");
      expect(command[3]).toBe("secret");
      expect(command[4]).toMatch(/xml_imp\.ini$/);
      return 0;
    });

    const transport = new CliXmlTransport({
      exePath: process.execPath,
      username: "Admin",
      password: "secret",
      workDir,
      processRunner: runner
    });

    await transport.exchange("<xml />", "Db");
    expect(runner).toHaveBeenCalledOnce();
  });

  it("default runner waits for spawned process and pipes stdout and stderr to files", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-runner-"));
    retainedDirs.push(workDir);
    const scriptPath = join(workDir, "child.mjs");
    const responseXml = join(workDir, "response.xml");
    const stdoutPath = join(workDir, "stdout.log");
    const stderrPath = join(workDir, "stderr.log");
    await writeFile(scriptPath, [
      "import { writeFile } from 'node:fs/promises';",
      "await new Promise((resolve) => setTimeout(resolve, 75));",
      "console.log('stdout-ready');",
      "console.error('stderr-ready');",
      `await writeFile(${JSON.stringify(responseXml)}, '<rsp:responsePack state=\"ok\" />');`
    ].join("\n"));

    const started = performance.now();
    const exitCode = await defaultProcessRunner({
      command: [process.execPath, scriptPath, "Admin"],
      cwd: workDir,
      timeoutMs: 5_000,
      stdoutPath,
      stderrPath,
      responseXml,
      database: "Db"
    });

    expect(performance.now() - started).toBeGreaterThanOrEqual(50);
    expect(exitCode).toBe(0);
    expect(await readFile(responseXml, "utf8")).toContain('state="ok"');
    expect(await readFile(stdoutPath, "utf8")).toContain("stdout-ready");
    expect(await readFile(stderrPath, "utf8")).toContain("stderr-ready");
  });

  it("does not hang when stream completion is observed after the writable already ended", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-stream-"));
    retainedDirs.push(workDir);
    const path = join(workDir, "already-ended.log");
    const stream = createWriteStream(path);
    stream.end("");
    await new Promise<void>((resolve, reject) => {
      stream.once("close", resolve);
      stream.once("error", reject);
    });

    await expect(waitForStreamFinished(stream)).resolves.toBeUndefined();
  });
});

const RSP = 'xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd" xmlns:bnk="http://www.stormware.cz/schema/version_2/bank.xsd" xmlns:rdc="http://www.stormware.cz/schema/version_2/documentresponse.xsd"';
const pack = (state: string, items: string) => `<?xml version="1.0" encoding="Windows-1250"?><rsp:responsePack version="2.0" id="P" state="${state}" programVersion="14302.10" ${RSP}>${items}</rsp:responsePack>`;
const bankItem = (id: string, itemState: string, docState: string, detail: string, produced: string) => `<rsp:responsePackItem version="2.0" id="${id}" state="${itemState}"><bnk:bankResponse version="2.0" state="${docState}"><rdc:importDetails>${detail}</rdc:importDetails><rdc:producedDetails><rdc:id>${produced}</rdc:id></rdc:producedDetails></bnk:bankResponse></rsp:responsePackItem>`;
const detail = (state: string, errno: string, note: string) => `<rdc:detail><rdc:state>${state}</rdc:state><rdc:errno>${errno}</rdc:errno><rdc:note>${note}</rdc:note></rdc:detail>`;
const RESPONSES = {
  ok: pack("ok", bankItem("P-1", "ok", "ok", "", "41")),
  warningOnly: pack("ok", bankItem("P-1", "ok", "ok", detail("warning", "301", "Upraveno"), "41")),
  packWarning: pack("warning", bankItem("P-1", "warning", "ok", detail("warning", "301", "Upraveno"), "41")),
  nestedError: pack("ok", bankItem("P-1", "ok", "ok", "", "41") + bankItem("P-2", "ok", "error", detail("error", "114", "Likvidac\u00ed nesm\u00ed vzniknout p\u0159eplatek."), "0")),
  schemaItemError: pack("ok", '<rsp:responsePackItem version="2.0" id="P-1" state="error" note="Element text violates maxLength constraint of \'96\'." />'),
  packError: pack("error", ""),
  truncated: pack("ok", bankItem("P-1", "ok", "ok", "", "41")).slice(0, -40),
  notResponse: '<html>Server error</html>',
  unknownItemState: pack("ok", '<rsp:responsePackItem version="2.0" id="P-1" />')
};

describe("CliXmlTransport job retention by response outcome", () => {
  it.each([
    ["ok", "ok"], ["warningOnly", "ok"], ["packWarning", "ok"],
    ["nestedError", "rejected"], ["schemaItemError", "rejected"], ["packError", "rejected"],
    ["truncated", "malformed"], ["notResponse", "malformed"], ["unknownItemState", "malformed"]
  ] as const)("classifies %s as %s", (name, outcome) => {
    expect(classifyResponseOutcome(RESPONSES[name])).toBe(outcome);
  });

  async function run(name: keyof typeof RESPONSES, keepSuccessfulJobs: boolean, keepFailedJobs: boolean) {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-retain-"));
    retainedDirs.push(workDir);
    const transport = new CliXmlTransport({
      exePath: process.execPath, username: "Admin", password: "secret-pw", workDir, keepSuccessfulJobs, keepFailedJobs,
      processRunner: async ({ responseXml }) => { await writeFile(responseXml, (await import("iconv-lite")).default.encode(RESPONSES[name], "win1250")); return 0; }
    });
    return transport.exchange("<dat:dataPack id=\"P\" />", "Db");
  }

  it.each(["nestedError", "schemaItemError", "packError", "truncated", "notResponse"] as const)(
    "retains %s request, response and metadata under keepFailedJobs=true even with keepSuccessfulJobs=false",
    async (name) => {
      const result = await run(name, false, true);
      expect(result.xml).toBe(RESPONSES[name]);
      expect(result.jobRetained).toBe(true);
      expect(result.responseOutcome).not.toBe("ok");
      expect(await readFile(join(result.jobDir, "request.xml"), "utf8")).toContain('dat:dataPack id="P"');
      expect((await import("iconv-lite")).default.decode(await readFile(join(result.jobDir, "response.xml")), "win1250")).toBe(RESPONSES[name]);
      const metadata = JSON.parse(await readFile(join(result.jobDir, "metadata.json"), "utf8"));
      expect(metadata).toMatchObject({ jobId: result.jobId, database: "Db", exitCode: 0, responseOutcome: result.responseOutcome });
      expect(JSON.stringify(metadata)).not.toContain("secret-pw");
    });

  it("removes a rejected response job when keepFailedJobs=false, even with keepSuccessfulJobs=true", async () => {
    const result = await run("nestedError", true, false);
    expect(result).toMatchObject({ jobRetained: false, responseOutcome: "rejected" });
    expect(existsSync(result.jobDir)).toBe(false);
    expect(result.xml).toBe(RESPONSES.nestedError);
  });

  it.each(["ok", "warningOnly"] as const)("applies keepSuccessfulJobs to %s responses", async (name) => {
    const removed = await run(name, false, true);
    expect(removed).toMatchObject({ jobRetained: false, responseOutcome: "ok" });
    expect(existsSync(removed.jobDir)).toBe(false);
    const kept = await run(name, true, false);
    expect(kept).toMatchObject({ jobRetained: true, responseOutcome: "ok" });
    expect(existsSync(join(kept.jobDir, "response.xml"))).toBe(true);
  });

  it("reports whether a failed job without response was retained", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-retain-"));
    retainedDirs.push(workDir);
    const make = (keepFailedJobs: boolean) => new CliXmlTransport({
      exePath: process.execPath, username: "Admin", password: "secret-pw", workDir, keepFailedJobs, timeoutSeconds: 0.01,
      processRunner: async () => 1
    });
    await expect(make(true).exchange("<x />", "Db")).rejects.toThrow(/Job directory: .*jobs/);
    const error = await make(false).exchange("<x />", "Db").catch((e: Error) => e);
    expect(String(error)).toMatch(/Job directory removed \(keepFailedJobs=false\)/);
    expect(String(error)).not.toContain("secret-pw");
  });
});

describe("CliXmlTransport lock loss and release", () => {
  const OK = '<rsp:responsePack state="ok" xmlns:rsp="http://www.stormware.cz/schema/version_2/response.xsd" />';
  const dbLockDir = (workDir: string, database: string) =>
    join(workDir, "locks", `${createHash("sha256").update(database).digest("hex")}.lock.lock`);
  const isDbLock = (path: string) => /[\\/]locks[\\/]/.test(path);

  async function tempWorkDir(): Promise<string> {
    const workDir = await mkdtemp(join(tmpdir(), "pohoda-lock-"));
    retainedDirs.push(workDir);
    return workDir;
  }

  /** Wraps the real proper-lockfile so a test can fire onCompromised or fail release on the database lock. */
  function spyOnDbLock(hooks: { afterAcquire?: (compromise: (error: Error) => void) => void; beforeRelease?: (compromise: (error: Error) => void) => void; releaseError?: Error }) {
    const real = lockfile.lock.bind(lockfile);
    return vi.spyOn(lockfile, "lock").mockImplementation(async (path, options) => {
      const release = await real(path, options);
      if (!isDbLock(path)) {
        return release;
      }
      const compromise = (error: Error) => options?.onCompromised?.(Object.assign(error, { code: "ECOMPROMISED" }));
      hooks.afterAcquire?.(compromise);
      return async () => {
        hooks.beforeRelease?.(compromise);
        await release();
        if (hooks.releaseError) {
          throw hooks.releaseError;
        }
      };
    });
  }

  it("keeps same-process callers serialized when a blocked event loop leaves the held lock stale", async () => {
    const workDir = await tempWorkDir();
    const events: string[] = [];
    let first = true;
    const transport = new CliXmlTransport({
      exePath: process.execPath, username: "Admin", password: "", workDir, lockStaleSeconds: 2,
      processRunner: async ({ responseXml }) => {
        events.push("start");
        if (first) {
          first = false;
          await new Promise((resolve) => setTimeout(resolve, 50));
          // Block the event loop past the stale threshold while a same-database caller waits.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_300);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        events.push("end");
        await writeFile(responseXml, OK);
        return 0;
      }
    });

    const holder = transport.exchange("<a />", "Same");
    await waitFor(() => events.includes("start"));
    const waiter = transport.exchange("<b />", "Same");
    const results = await Promise.all([holder, waiter]);

    expect(results.map((r) => r.responseOutcome)).toEqual(["ok", "ok"]);
    expect(events).toEqual(["start", "end", "start", "end"]);
  }, 10_000);

  it("reports a lock taken over while Pohoda.exe runs as an uncertain write with retained evidence, without crashing", async () => {
    const workDir = await tempWorkDir();
    const lockDir = dbLockDir(workDir, "Db");
    const transport = new CliXmlTransport({
      exePath: process.execPath, username: "Admin", password: "secret-pw", workDir, lockStaleSeconds: 2, keepSuccessfulJobs: false,
      processRunner: async ({ responseXml }) => {
        // Simulate another process removing our lock as stale and acquiring it.
        await rm(lockDir, { recursive: true, force: true });
        await mkdir(lockDir);
        // proper-lockfile notices on its next refresh (1 s with stale=2 s).
        await new Promise((resolve) => setTimeout(resolve, 1_300));
        await writeFile(responseXml, OK);
        return 0;
      }
    });

    const error = await transport.exchange("<dat:dataPack id=\"P\" />", "Db").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PohodaLockCompromisedError);
    const lost = error as PohodaLockCompromisedError;
    expect(lost.processStarted).toBe(true);
    expect(lost.message).toMatch(/lock was lost while Pohoda\.exe was running; the write outcome is uncertain/);
    expect(lost.message).toContain("responseOutcome=ok");
    expect(lost.message).not.toMatch(/no POHODA write|already released/);
    expect(lost.message).not.toContain("secret-pw");
    expect(lost.result).toMatchObject({ xml: OK, responseOutcome: "ok", jobRetained: true });
    expect(lost.message).toContain(`jobId=${lost.result!.jobId}`);
    expect(await readFile(join(lost.result!.jobDir, "response.xml"), "utf8")).toBe(OK);
    const metadata = JSON.parse(await readFile(join(lost.result!.jobDir, "metadata.json"), "utf8"));
    expect(metadata.lockCompromised).toBeTruthy();
    // The other holder's lock is left alone (release reports ERELEASED, which is not surfaced).
    expect(existsSync(lockDir)).toBe(true);
  }, 10_000);

  it("refuses to start Pohoda.exe when the lock is already lost and reports that no write was attempted", async () => {
    const workDir = await tempWorkDir();
    const runner = vi.fn(async ({ responseXml }: { responseXml: string }) => { await writeFile(responseXml, OK); return 0; });
    const transport = new CliXmlTransport({ exePath: process.execPath, username: "Admin", password: "", workDir, processRunner: runner });
    spyOnDbLock({ afterAcquire: (compromise) => compromise(new Error("Unable to update lock within the stale threshold")) });

    const error = await transport.exchange("<x />", "Db").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PohodaLockCompromisedError);
    expect((error as PohodaLockCompromisedError).processStarted).toBe(false);
    expect(String(error)).toMatch(/before Pohoda\.exe started; no POHODA write was attempted/);
    expect(runner).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    await expect(transport.exchange("<x />", "Db")).resolves.toMatchObject({ responseOutcome: "ok" });
  });

  it("reports a loss detected after the response as uncertain and keeps the job evidence", async () => {
    const workDir = await tempWorkDir();
    const transport = new CliXmlTransport({
      exePath: process.execPath, username: "Admin", password: "", workDir, keepSuccessfulJobs: false,
      processRunner: async ({ responseXml }) => { await writeFile(responseXml, OK); return 0; }
    });
    spyOnDbLock({ beforeRelease: (compromise) => compromise(new Error("late")) });

    const error = await transport.exchange("<x />", "Db").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PohodaLockCompromisedError);
    expect((error as PohodaLockCompromisedError).processStarted).toBe(true);
    expect(String(error)).toMatch(/write outcome is uncertain/);
    expect((error as PohodaLockCompromisedError).result).toMatchObject({ xml: OK, responseOutcome: "ok" });
  });

  it("does not let a release failure mask a completed POHODA response", async () => {
    const workDir = await tempWorkDir();
    const transport = new CliXmlTransport({
      exePath: process.execPath, username: "Admin", password: "", workDir,
      processRunner: async ({ responseXml }) => { await writeFile(responseXml, OK); return 0; }
    });
    spyOnDbLock({ releaseError: Object.assign(new Error("Lock is already released"), { code: "ERELEASED" }) });

    const result = await transport.exchange("<x />", "Db");

    expect(result).toMatchObject({ xml: OK, responseOutcome: "ok", lockReleaseError: "Lock is already released" });
    vi.restoreAllMocks();
    await expect(transport.exchange("<x />", "Db")).resolves.toMatchObject({ responseOutcome: "ok" });
  });

  it("propagates unexpected lock acquisition errors instead of running the job", async () => {
    const workDir = await tempWorkDir();
    const runner = vi.fn(async () => 0);
    const transport = new CliXmlTransport({ exePath: process.execPath, username: "Admin", password: "", workDir, processRunner: runner });
    vi.spyOn(lockfile, "lock").mockRejectedValue(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }));

    await expect(transport.exchange("<x />", "Db")).rejects.toThrow(/EACCES/);
    expect(runner).not.toHaveBeenCalled();
  });
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for transport test condition. Events did not reach expected state.`);
}
