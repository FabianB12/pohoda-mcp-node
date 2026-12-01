import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import iconv from "iconv-lite";
import lockfile from "proper-lockfile";
import { XMLValidator } from "fast-xml-parser";
import { PohodaResponse } from "./response.js";

/**
 * Retention class of a returned response: `ok` (pack and every item ok or warning),
 * `rejected` (pack, item or nested agenda state error) or `malformed` (unparseable,
 * no responsePack, or a state other than ok/warning/error).
 */
export type ResponseOutcome = "ok" | "rejected" | "malformed";

export type CliXmlJobResult = {
  xml: string;
  jobId: string;
  database: string;
  jobDir: string;
  queueWaitMs: number;
  processSlotWaitMs: number;
  durationMs: number;
  exitCode: number;
  jobRetained: boolean;
  /** Set by CliXmlTransport; decides whether keepSuccessfulJobs or keepFailedJobs applies. */
  responseOutcome?: ResponseOutcome;
  /**
   * Set when the queue lock could not be released after a completed exchange. The
   * response stays valid (the job ran under an intact lock); the lock directory may
   * linger until it becomes stale.
   */
  lockReleaseError?: string;
};

/**
 * The per-database queue lock or a process-slot lock was lost (stale takeover,
 * deleted lock directory, failed mtime refresh) while this exchange held it.
 * `processStarted=false` proves Pohoda.exe was never started for this request.
 * Otherwise the POHODA outcome is uncertain: another /XML job may have run
 * concurrently. `result` carries any response that was returned anyway.
 */
export class PohodaLockCompromisedError extends Error {
  public readonly code = "ECOMPROMISED";
  public constructor(
    message: string,
    public readonly processStarted: boolean,
    public readonly lockPath: string,
    public readonly result?: CliXmlJobResult,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "PohodaLockCompromisedError";
  }
}

export type ProcessRunnerContext = {
  command: string[];
  cwd: string;
  timeoutMs: number;
  stdoutPath: string;
  stderrPath: string;
  responseXml: string;
  database: string;
};

export type ProcessRunner = (context: ProcessRunnerContext) => Promise<number>;

export type TransportOptions = {
  allowNoDatabase?: boolean;
  checkDuplicity?: boolean;
  formatOutput?: boolean;
  xsltInput?: string;
  xsltOutput?: string;
  timeoutSeconds?: number;
  databaseOverride?: string;
  dataPackIco?: string;
  omitDatabase?: boolean;
  [key: string]: unknown;
};

export interface XmlTransport {
  exchange(xml: string, database: string, options?: TransportOptions): Promise<CliXmlJobResult>;
  status(database?: string): Record<string, unknown>;
}

export type CliXmlTransportConfig = {
  exePath: string;
  username: string;
  password: string;
  workDir: string;
  timeoutSeconds?: number;
  checkDuplicity?: boolean;
  keepSuccessfulJobs?: boolean;
  keepFailedJobs?: boolean;
  maxParallelProcesses?: number;
  queueTimeoutSeconds?: number;
  /**
   * Age after which another process may take over a lock whose holder stopped
   * refreshing it (crash, long event-loop block). proper-lockfile enforces >= 2.
   */
  lockStaleSeconds?: number;
  processRunner?: ProcessRunner;
};

/** Default lock staleness; generous so a busy event loop does not lose the lock. */
export const DEFAULT_LOCK_STALE_SECONDS = 60;

export class CliXmlTransport implements XmlTransport {
  private readonly timeoutSeconds: number;
  private readonly checkDuplicity: boolean;
  private readonly keepSuccessfulJobs: boolean;
  private readonly keepFailedJobs: boolean;
  private readonly maxParallelProcesses: number;
  private readonly queueTimeoutSeconds: number;
  private readonly lockStaleMs: number;
  private readonly processRunner: ProcessRunner;

  public constructor(private readonly config: CliXmlTransportConfig) {
    if (config.workDir.trim() === "") {
      throw new Error("POHODA_XML_WORK_DIR is required for XML transport.");
    }
    this.timeoutSeconds = config.timeoutSeconds ?? 120;
    this.checkDuplicity = config.checkDuplicity ?? true;
    this.keepSuccessfulJobs = config.keepSuccessfulJobs ?? false;
    this.keepFailedJobs = config.keepFailedJobs ?? true;
    this.maxParallelProcesses = Math.max(1, config.maxParallelProcesses ?? 4);
    this.queueTimeoutSeconds = config.queueTimeoutSeconds ?? 300;
    const stale = Number(config.lockStaleSeconds ?? DEFAULT_LOCK_STALE_SECONDS);
    this.lockStaleMs = Math.max(2, Number.isFinite(stale) ? stale : DEFAULT_LOCK_STALE_SECONDS) * 1000;
    this.processRunner = config.processRunner ?? defaultProcessRunner;
  }

  public async exchange(xml: string, database: string, options: TransportOptions = {}): Promise<CliXmlJobResult> {
    if (xml.trim() === "") {
      throw new Error("XML request body must not be empty.");
    }
    const normalizedDatabase = database.trim();
    if (normalizedDatabase === "" && !options.allowNoDatabase) {
      throw new Error("Pohoda database is required for XML transport. Select a database first.");
    }

    await this.ensureRuntimeDirs();
    const lockPath = this.lockPath(normalizedDatabase);
    const queueStarted = performance.now();
    let held: LockOutcome<CliXmlJobResult>;
    try {
      held = await withLock(lockPath, this.queueTimeoutSeconds * 1000, this.lockStaleMs, async (lease) => {
        const queueWaitMs = Math.round(performance.now() - queueStarted);
        return this.runLocked(xml, normalizedDatabase, queueWaitMs, options, lease);
      });
    } catch (error) {
      if (isLockHeldError(error)) {
        const waitMs = Math.round(performance.now() - queueStarted);
        throw new Error(`Timed out waiting for POHODA database queue lock after ${this.queueTimeoutSeconds} seconds (database='${normalizedDatabase}', waitMs=${waitMs}, lock=${lockPath}).`);
      }
      throw error;
    }
    if (held.compromised) {
      // Detected only after runLocked finished its own checks: the response is real,
      // but exclusivity during the run is no longer proven.
      const result = held.value;
      throw new PohodaLockCompromisedError(
        `POHODA database queue lock was lost while the /XML job was finishing; the write outcome is uncertain (database='${normalizedDatabase}', jobId=${result.jobId}, responseOutcome=${result.responseOutcome ?? "unknown"}, lock=${lockPath}, reason: ${held.compromised.message}).`
        + (result.jobRetained ? ` Job directory: ${result.jobDir}` : " Job directory removed.")
        + " Read current POHODA records before any retry.",
        true, lockPath, result, { cause: held.compromised });
    }
    return held.releaseError ? { ...held.value, lockReleaseError: held.releaseError.message } : held.value;
  }

  public status(database = ""): Record<string, unknown> {
    return {
      transport: "cli_xml",
      exePath: this.config.exePath,
      exeConfigured: this.config.exePath !== "",
      exeExists: this.config.exePath !== "" && existsSync(this.config.exePath),
      usernameConfigured: this.config.username !== "",
      workDir: this.config.workDir,
      workDirExists: existsSync(this.config.workDir),
      workDirWritable: existsSync(this.config.workDir) && isWritableDirectory(this.config.workDir),
      database,
      timeoutSeconds: this.timeoutSeconds,
      checkDuplicity: this.checkDuplicity,
      keepSuccessfulJobs: this.keepSuccessfulJobs,
      keepFailedJobs: this.keepFailedJobs,
      maxParallelProcesses: this.maxParallelProcesses,
      queueTimeoutSeconds: this.queueTimeoutSeconds
    };
  }

  public static renderIni(options: {
    inputXml: string;
    responseXml: string;
    database: string;
    checkDuplicity: boolean;
    formatOutput?: boolean;
    xsltInput?: string;
    xsltOutput?: string;
  }): string {
    const lines = [
      "[XML]",
      `input_xml=${options.inputXml}`,
      `response_xml=${options.responseXml}`
    ];
    if (options.database !== "") {
      lines.push(`database=${options.database}`);
    }
    lines.push(`check_duplicity=${options.checkDuplicity ? "1" : "0"}`);
    lines.push(`format_output=${options.formatOutput ? "1" : "0"}`);
    if (options.xsltInput) {
      lines.push(`XSLT_input=${options.xsltInput}`);
    }
    if (options.xsltOutput) {
      lines.push(`XSLT_output=${options.xsltOutput}`);
    }
    return `${lines.join("\r\n")}\r\n`;
  }

  public static renderDirectoryIni(options: {
    inputDir: string;
    responseDir?: string;
    database: string;
    checkDuplicity: boolean;
    formatOutput?: boolean;
    actionAfterProcessing?: "" | "0" | "1" | "2";
    moveTo?: string;
  }): string {
    const action = options.actionAfterProcessing ?? "";
    if (action !== "" && !["0", "1", "2"].includes(action)) {
      throw new Error("actionAfterProcessing must be empty or one of 0, 1, 2.");
    }
    if (action === "2" && !options.moveTo) {
      throw new Error("Move_to is required when actionAfterProcessing is 2.");
    }
    const lines = ["[XML]", `input_dir=${options.inputDir}`];
    if (options.responseDir) {
      lines.push(`response_dir=${options.responseDir}`);
    }
    if (options.database !== "") {
      lines.push(`database=${options.database}`);
    }
    lines.push(`check_duplicity=${options.checkDuplicity ? "1" : "0"}`);
    lines.push(`format_output=${options.formatOutput ? "1" : "0"}`);
    if (action !== "") {
      lines.push(`action_after_processing=${action}`);
    }
    if (options.moveTo) {
      lines.push(`Move_to=${options.moveTo}`);
    }
    return `${lines.join("\r\n")}\r\n`;
  }

  private async runLocked(xml: string, database: string, queueWaitMs: number, options: TransportOptions, lease: LockLease): Promise<CliXmlJobResult> {
    const jobId = `${timestamp()}-${randomBytes(4).toString("hex")}`;
    const jobDir = join(this.config.workDir, "jobs", jobId);
    await mkdir(jobDir, { recursive: true });

    const requestXml = join(jobDir, "request.xml");
    const responseXml = join(jobDir, "response.xml");
    const iniPath = join(jobDir, "xml_imp.ini");
    const metadataPath = join(jobDir, "metadata.json");
    const stdoutPath = join(jobDir, "stdout.log");
    const stderrPath = join(jobDir, "stderr.log");
    await writeAtomicBuffer(requestXml, iconv.encode(xml, "win1250"));
    await writeAtomic(iniPath, CliXmlTransport.renderIni({
      inputXml: requestXml,
      responseXml,
      database,
      checkDuplicity: options.checkDuplicity ?? this.checkDuplicity,
      formatOutput: Boolean(options.formatOutput),
      xsltInput: String(options.xsltInput ?? ""),
      xsltOutput: String(options.xsltOutput ?? "")
    }));

    const command = [this.config.exePath, "/XML", this.config.username, this.config.password, iniPath];
    const timeoutSeconds = Number(options.timeoutSeconds ?? this.timeoutSeconds);
    const started = performance.now();
    let exitCode = -1;
    let processError = "";
    let slotWaitMs = 0;
    let processStarted = false;
    let slotCompromised: Error | undefined;
    try {
      const slotStarted = performance.now();
      const slot = await this.withProcessSlot(timeoutSeconds * 1000, async (slotLease) => {
        slotWaitMs = Math.round(performance.now() - slotStarted);
        const lost = lease.compromised ?? slotLease.compromised;
        if (lost) {
          throw new PohodaLockCompromisedError(
            `POHODA lock was lost before Pohoda.exe started; no POHODA write was attempted (database='${database}', jobId=${jobId}, reason: ${lost.message}).`,
            false, lease.path, undefined, { cause: lost });
        }
        processStarted = true;
        return this.processRunner({
          command,
          cwd: this.config.exePath ? dirname(this.config.exePath) : process.cwd(),
          timeoutMs: timeoutSeconds * 1000,
          stdoutPath,
          stderrPath,
          responseXml,
          database
        });
      });
      exitCode = slot.value;
      slotCompromised = slot.compromised;
    } catch (error) {
      if (error instanceof PohodaLockCompromisedError && !error.processStarted) {
        await writeAtomic(metadataPath, JSON.stringify({ jobId, database, queueWaitMs, processStarted: false, lockCompromised: error.message, requestXml, iniPath, createdAt: new Date().toISOString() }, null, 2));
        if (!this.keepFailedJobs) {
          await removeJobDir(jobDir);
        }
        throw error;
      }
      processError = error instanceof Error ? error.message : String(error);
    }
    const durationMs = Math.round(performance.now() - started);
    await waitForNonEmptyFile(responseXml, Math.min(5000, timeoutSeconds * 1000));
    const response = existsSync(responseXml) ? iconv.decode(await readFile(responseXml), "win1250") : "";
    const responseFailed = processError !== "" || response.trim() === "";
    const responseOutcome = responseFailed ? undefined : classifyResponseOutcome(response);
    // Checked after the response wait so a loss detected during the run is not missed.
    const lockLost = processStarted ? lease.compromised ?? slotCompromised : undefined;
    const failed = responseFailed || lockLost !== undefined;
    const metadata = {
      jobId,
      database,
      queueWaitMs,
      processSlotWaitMs: slotWaitMs,
      durationMs,
      exitCode,
      processError,
      ...(responseOutcome ? { responseOutcome } : {}),
      ...(lockLost ? { lockCompromised: lockLost.message } : {}),
      requestXml,
      responseXml,
      iniPath,
      stdoutPath,
      stderrPath,
      createdAt: new Date().toISOString()
    };
    await writeAtomic(metadataPath, JSON.stringify(metadata, null, 2));

    // A returned response that rejects anything or cannot be read is failure evidence:
    // keep it under keepFailedJobs, not keepSuccessfulJobs.
    const keep = failed || responseOutcome !== "ok" ? this.keepFailedJobs : this.keepSuccessfulJobs;
    const jobRetained = keep || !(await removeJobDir(jobDir));

    if (lockLost) {
      const result: CliXmlJobResult = { xml: response, jobId, database, jobDir, queueWaitMs, processSlotWaitMs: slotWaitMs, durationMs, exitCode, jobRetained, ...(responseOutcome ? { responseOutcome } : {}) };
      throw new PohodaLockCompromisedError(
        `POHODA lock was lost while Pohoda.exe was running; the write outcome is uncertain and another /XML job may have run concurrently (database='${database}', jobId=${jobId}, exitCode=${exitCode}, responseOutcome=${responseOutcome ?? (response.trim() === "" ? "missing" : "unknown")}, reason: ${lockLost.message}).`
        + (processError ? ` error: ${processError}` : "")
        + (jobRetained ? ` Job directory: ${jobDir}` : " Job directory removed (keepFailedJobs=false).")
        + " Read current POHODA records before any retry.",
        true, lease.path, result, { cause: lockLost });
    }

    if (failed) {
      const stderr = jobRetained && existsSync(stderrPath) ? (await readFile(stderrPath, "utf8")).trim() : "";
      const stdout = jobRetained && existsSync(stdoutPath) ? (await readFile(stdoutPath, "utf8")).trim() : "";
      throw new Error(`Pohoda /XML job failed (jobId=${jobId}, exitCode=${exitCode}, durationMs=${durationMs}, queueWaitMs=${queueWaitMs}, processSlotWaitMs=${slotWaitMs}).`
        + (processError ? ` error: ${processError}` : "")
        + (stderr ? ` stderr: ${stderr}` : "")
        + (stdout ? ` stdout: ${stdout}` : "")
        + (jobRetained ? ` Job directory: ${jobDir}` : " Job directory removed (keepFailedJobs=false)."));
    }

    return { xml: response, jobId, database, jobDir, queueWaitMs, processSlotWaitMs: slotWaitMs, durationMs, exitCode, jobRetained, responseOutcome: responseOutcome ?? "malformed" };
  }

  private async ensureRuntimeDirs(): Promise<void> {
    await Promise.all([
      this.config.workDir,
      join(this.config.workDir, "locks"),
      join(this.config.workDir, "process-slots"),
      join(this.config.workDir, "jobs")
    ].map((dir) => mkdir(dir, { recursive: true })));
  }

  private lockPath(database: string): string {
    const key = database === "" ? "__accounting_units__" : database;
    return join(this.config.workDir, "locks", `${createHash("sha256").update(key).digest("hex")}.lock`);
  }

  private async withProcessSlot<T>(timeoutMs: number, fn: (lease: LockLease) => Promise<T>): Promise<LockOutcome<T>> {
    const deadline = Date.now() + Math.max(1, timeoutMs);
    while (Date.now() < deadline) {
      for (let i = 0; i < this.maxParallelProcesses; i++) {
        const path = join(this.config.workDir, "process-slots", `slot-${i}.lock`);
        try {
          return await withLock(path, 0, this.lockStaleMs, fn);
        } catch (error) {
          if (!isLockHeldError(error)) {
            throw error;
          }
        }
      }
      await sleep(25);
    }
    throw new Error(`Timed out waiting for a POHODA /XML process slot (maxParallelProcesses=${this.maxParallelProcesses}).`);
  }
}

export async function defaultProcessRunner(context: ProcessRunnerContext): Promise<number> {
  if (!existsSync(context.command[0] ?? "")) {
    throw new Error(context.command[0] ? `Pohoda executable not found: ${context.command[0]}` : "POHODA_EXE_PATH is required for XML transport.");
  }
  if ((context.command[2] ?? "") === "") {
    throw new Error("POHODA_USERNAME is required for XML transport.");
  }
  const stdout = createWriteStream(context.stdoutPath);
  const stderr = createWriteStream(context.stderrPath);
  const stdoutDone = waitForStreamFinished(stdout);
  const stderrDone = waitForStreamFinished(stderr);
  const subprocess = spawn(context.command[0]!, context.command.slice(1), {
    cwd: context.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
  subprocess.stdout?.pipe(stdout);
  subprocess.stderr?.pipe(stderr);

  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    subprocess.kill();
  }, context.timeoutMs);

  try {
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      subprocess.once("error", (error) => {
        stdout.destroy();
        stderr.destroy();
        reject(error);
      });
      subprocess.once("close", (code, signal) => resolve({ code, signal }));
    });
    if (timedOut) {
      throw new Error(`Pohoda process timed out after ${context.timeoutMs} ms.`);
    }
    return code ?? (signal ? -1 : 0);
  } finally {
    clearTimeout(timeout);
    await Promise.allSettled([stdoutDone, stderrDone]);
  }
}

export function waitForStreamFinished(stream: NodeJS.WritableStream): Promise<void> {
  const state = stream as NodeJS.WritableStream & {
    closed?: boolean;
    destroyed?: boolean;
    writableEnded?: boolean;
    writableFinished?: boolean;
  };
  if (state.closed || state.destroyed || state.writableEnded || state.writableFinished) {
    return Promise.resolve();
  }
  return finished(stream);
}

export function classifyResponseOutcome(xml: string): ResponseOutcome {
  if (XMLValidator.validate(xml) !== true || !/<(?:[\w.-]+:)?responsePack[\s>/]/.test(xml)) {
    return "malformed";
  }
  const response = new PohodaResponse(xml);
  const known = (state: string) => ["ok", "warning", "error"].includes(state);
  if (!known(response.state) || response.items.some((item) => !known(item.state))) {
    return "malformed";
  }
  if (response.state === "error" || response.items.some((item) => item.state === "error" || hasNestedError(item.data))) {
    return "rejected";
  }
  return "ok";
}

function hasNestedError(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasNestedError);
  }
  if (!value || typeof value !== "object") {
    return false;
  }
  const object = value as Record<string, unknown>;
  return String(object.state ?? "") === "error" || Object.values(object).some(hasNestedError);
}

/** Best effort: a cleanup failure must not turn a returned POHODA response into an error. */
async function removeJobDir(jobDir: string): Promise<boolean> {
  try {
    await rm(jobDir, { recursive: true, force: true });
    return !existsSync(jobDir);
  } catch {
    return false;
  }
}

/** Live view of a held lock; `compromised` is set asynchronously by proper-lockfile. */
export type LockLease = { readonly path: string; compromised?: Error };

type LockOutcome<T> = { value: T; compromised?: Error; releaseError?: Error };

/**
 * Lock paths held by this process. proper-lockfile treats a stale lock as free even
 * when this same process still holds it (e.g. its refresh timer was delayed by a
 * blocked event loop), so in-process waiters must not attempt the file lock at all.
 */
const heldInProcess = new Set<string>();

function lockHeldError(path: string): Error {
  return Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file: path });
}

function isLockHeldError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ELOCKED" || String(error).includes("Lock file is already being held");
}

/**
 * Runs fn under an exclusive file lock. Never throws from a timer: a lost lock is
 * recorded on the lease and returned as `compromised` for the caller to report.
 * A release failure is returned instead of masking fn's completed result.
 */
async function withLock<T>(path: string, timeoutMs: number, staleMs: number, fn: (lease: LockLease) => Promise<T>): Promise<LockOutcome<T>> {
  const key = resolve(path);
  await writeFile(path, "", { flag: "a" });
  const lease: { path: string; compromised?: Error } = { path };
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let release: (() => Promise<void>) | undefined;
  for (;;) {
    if (!heldInProcess.has(key)) {
      try {
        release = await lockfile.lock(path, {
          realpath: false,
          stale: staleMs,
          retries: 0,
          onCompromised: (error) => {
            lease.compromised ??= error;
          }
        });
        break;
      } catch (error) {
        if (!isLockHeldError(error)) {
          throw error;
        }
      }
    }
    if (Date.now() >= deadline) {
      throw lockHeldError(path);
    }
    await sleep(25);
  }
  heldInProcess.add(key);
  let value: T;
  try {
    value = await fn(lease);
  } catch (error) {
    await releaseQuietly(release, key);
    throw error;
  }
  const releaseError = await releaseQuietly(release, key);
  return {
    value,
    ...(lease.compromised ? { compromised: lease.compromised } : {}),
    // ERELEASED only repeats a compromise already reported above.
    ...(releaseError && !lease.compromised ? { releaseError } : {})
  };
}

async function releaseQuietly(release: () => Promise<void>, key: string): Promise<Error | undefined> {
  try {
    await release();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  } finally {
    heldInProcess.delete(key);
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await writeAtomicBuffer(path, Buffer.from(content));
}

async function writeAtomicBuffer(path: string, content: Buffer): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, content);
  await rm(path, { force: true });
  await import("node:fs/promises").then(({ rename }) => rename(tmp, path));
}

function isWritableDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function timestamp(): string {
  return new Date().toISOString().replace(/\D/g, "").slice(0, 14);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForNonEmptyFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() <= deadline) {
    if (existsSync(path) && statSync(path).size > 0) {
      return;
    }
    if (timeoutMs <= 0) {
      return;
    }
    await sleep(100);
  }
}
