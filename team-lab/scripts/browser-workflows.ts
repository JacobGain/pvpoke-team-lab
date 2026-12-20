import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { INVENTORY_RECORD_SCHEMA_VERSION, SAVED_TEAM_SCHEMA_VERSION, TEAM_LAB_BACKUP_SCHEMA_VERSION, TEAM_LAB_DATABASE_VERSION } from "../src/domain/schemaVersions.ts";
import { ACTIVE_SEASON } from "../src/pvpoke/season.ts";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import {
  createServer as createViteServer,
  preview as createVitePreviewServer,
  type PreviewServer,
  type ViteDevServer,
} from "vite";
import sharp from "sharp";

const HOST = "127.0.0.1";
// Includes the full existing workflow plus the 1.3.2 database-upgrade and
// end-to-end Super Mega acceptance scenario.
const GLOBAL_TIMEOUT_MS = 180_000;
const STEP_TIMEOUT_MS = 20_000;
const PERSISTENCE_TIMEOUT_MS = 45_000;
const ENGINE_TIMEOUT_MS = 45_000;
const MAX_MAIN_THREAD_GAP_MS = 500;
const MAX_VISUAL_CHANGED_PIXEL_RATIO = 0.01;
const VISUAL_CHANNEL_TOLERANCE = 20;
const INVENTORY_SPECIES = [
  "azumarill",
  "altaria",
  "whiscash",
  "clodsire",
  "dunsparce",
  "gastrodon",
  "jumpluff",
  "mandibuzz",
  "dewgong",
  "feraligatr",
  "primeape",
  "toxapex",
] as const;
const BULK_WORKFLOW_ADDED_RECORDS = 1;

interface CdpResult {
  readonly result?: {
    readonly value?: unknown;
    readonly description?: string;
  };
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: {
      readonly description?: string;
    };
  };
}

interface PendingCommand {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
}

type DevToolsEventListener = (
  params: Record<string, unknown>,
) => void;

interface NavigationOptions {
  readonly attempts?: number;
}

interface NavigationDocumentState {
  readonly bodyText: string;
  readonly heading: string;
  readonly readyState: string;
  readonly rootChildCount: number;
  readonly title: string;
  readonly url: string;
}

interface WorkflowTiming {
  readonly elapsedMs: number;
  readonly maxMainThreadGapMs: number;
  readonly renderedText: string;
}

interface BrowserWorkflowReport {
  readonly buildTarget: BrowserTestTarget;
  readonly releaseId: string;
  readonly inventoryRecordsCreated: number;
  readonly savedTeamsBeforeBackup: number;
  readonly backupBytes: number;
  readonly savedTeamSimulation: WorkflowTiming;
  readonly recommendationCancellation: WorkflowTiming;
  readonly recommendation: WorkflowTiming;
  readonly populatedResponsiveStates: readonly string[];
  readonly restoredInventoryRecords: number;
  readonly restoredSavedTeams: number;
}

type VisualMode = "off" | "verify" | "update";
type BrowserTestTarget = "development" | "production";

function invariant(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

async function availablePort(): Promise<number> {
  const server = createServer();

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, HOST, () => resolveListen());
  });
  const address = server.address();
  invariant(
    address && typeof address === "object",
    "Could not allocate a local browser-test port.",
  );
  const port = address.port;

  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) rejectClose(error);
      else resolveClose();
    });
  });

  return port;
}

async function resolveChromeExecutable(): Promise<string> {
  const configured = process.env.TEAMLAB_CHROME_PATH;
  const candidates = [
    configured,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue to the next supported Chrome location.
    }
  }

  throw new Error(
    "Chrome was not found. Set TEAMLAB_CHROME_PATH to a Chromium-compatible executable.",
  );
}

function startChrome(
  executable: string,
  port: number,
  profilePath: string,
  appUrl: string,
): {
  readonly process: ChildProcessWithoutNullStreams;
  readonly output: () => string;
} {
  const browserProcess = spawn(
    executable,
    [
      "--headless=new",
      "--disable-background-networking",
      "--disable-default-apps",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-gpu",
      "--no-default-browser-check",
      "--no-first-run",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profilePath}`,
      appUrl,
    ],
    { stdio: "pipe" },
  );
  let recentOutput = "";
  const collect = (chunk: Buffer) => {
    recentOutput = `${recentOutput}${chunk.toString()}`.slice(-8_000);
  };

  browserProcess.stdout.on("data", collect);
  browserProcess.stderr.on("data", collect);

  return {
    process: browserProcess,
    output: () => recentOutput,
  };
}

async function stopChrome(
  browserProcess: ChildProcessWithoutNullStreams | undefined,
): Promise<void> {
  if (!browserProcess || browserProcess.exitCode !== null) return;

  browserProcess.kill("SIGTERM");
  const exitedAfterTerm = await waitForProcessExit(browserProcess, 2_000);
  if (exitedAfterTerm) return;

  if (browserProcess.exitCode === null) {
    browserProcess.kill("SIGKILL");
    await waitForProcessExit(browserProcess, 2_000);
  }
}

async function waitForProcessExit(
  browserProcess: ChildProcessWithoutNullStreams,
  timeoutMilliseconds: number,
): Promise<boolean> {
  if (browserProcess.exitCode !== null) return true;

  return Promise.race([
    new Promise<true>((resolveExit) => {
      browserProcess.once("exit", () => resolveExit(true));
    }),
    delay(timeoutMilliseconds).then(() => false),
  ]);
}

async function findPageWebSocket(
  debuggingPort: number,
  appUrl: string,
  browserProcess: ChildProcessWithoutNullStreams,
  browserOutput: () => string,
): Promise<string> {
  const endpoint = `http://${HOST}:${debuggingPort}/json`;
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let lastObservation = "Chrome debugging endpoint did not respond.";

  while (Date.now() < deadline) {
    if (browserProcess.exitCode !== null || browserProcess.signalCode !== null) {
      throw new Error(
        `Chrome exited before opening TeamLab (exit ${browserProcess.exitCode}, signal ${browserProcess.signalCode}).\n${browserOutput()}`,
      );
    }
    try {
      const response = await fetch(endpoint);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const targets = (await response.json()) as readonly {
        readonly type: string;
        readonly url: string;
        readonly webSocketDebuggerUrl?: string;
      }[];
      const page = targets.find(
        (target) =>
          target.type === "page" &&
          target.url.startsWith(appUrl) &&
          target.webSocketDebuggerUrl,
      );

      if (page?.webSocketDebuggerUrl) {
        return page.webSocketDebuggerUrl;
      }
      lastObservation = `Chrome targets: ${targets.map((target) => `${target.type} ${target.url}`).join(", ") || "none"}`;
    } catch (error) {
      lastObservation = error instanceof Error ? error.message : String(error);
    }

    await delay(100);
  }

  throw new Error(
    `Chrome did not expose the TeamLab page at ${appUrl}. Last observation: ${lastObservation}\n${browserOutput()}`,
  );
}

class DevToolsClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventListeners = new Map<
    string,
    Set<DevToolsEventListener>
  >();
  private readonly socket: WebSocket;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as {
        readonly id?: number;
        readonly result?: unknown;
        readonly error?: { readonly message?: string };
        readonly method?: string;
        readonly params?: Record<string, unknown>;
      };

      if (message.method) {
        for (
          const listener of
          this.eventListeners.get(message.method) ?? []
        ) {
          listener(message.params ?? {});
        }
        return;
      }
      if (message.id === undefined) return;
      const command = this.pending.get(message.id);
      if (!command) return;

      clearTimeout(command.timeout);
      this.pending.delete(message.id);
      if (message.error) {
        command.reject(
          new Error(message.error.message ?? "Chrome command failed."),
        );
      } else {
        command.resolve(message.result);
      }
    });
    socket.addEventListener("close", () => {
      for (const command of this.pending.values()) {
        clearTimeout(command.timeout);
        command.reject(new Error("Chrome debugging connection closed."));
      }
      this.pending.clear();
    });
  }

  static async connect(webSocketUrl: string): Promise<DevToolsClient> {
    const socket = new WebSocket(webSocketUrl);

    await new Promise<void>((resolveOpen, rejectOpen) => {
      socket.addEventListener("open", () => resolveOpen(), { once: true });
      socket.addEventListener(
        "error",
        () => rejectOpen(new Error("Could not connect to Chrome debugging.")),
        { once: true },
      );
    });

    return new DevToolsClient(socket);
  }

  on(
    method: string,
    listener: DevToolsEventListener,
  ): () => void {
    const listeners =
      this.eventListeners.get(method) ??
      new Set<DevToolsEventListener>();
    listeners.add(listener);
    this.eventListeners.set(method, listeners);

    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        this.eventListeners.delete(method);
      }
    };
  }

  call(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = STEP_TIMEOUT_MS,
  ): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolveCommand, rejectCommand) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        rejectCommand(new Error(`Chrome command ${method} timed out.`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolveCommand,
        reject: rejectCommand,
        timeout,
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

class BrowserWorkflow {
  private readonly client: DevToolsClient;
  private readonly appUrl: string;
  private readonly networkRequests = new Map<string, string>();
  private readonly recentBrowserErrors: string[] = [];

  constructor(client: DevToolsClient, appUrl: string) {
    this.client = client;
    this.appUrl = appUrl;
  }

  async initializeDiagnostics(): Promise<void> {
    this.client.on("Network.requestWillBeSent", (params) => {
      const event = params as {
        readonly requestId?: string;
        readonly request?: { readonly url?: string };
      };
      if (event.requestId && event.request?.url) {
        this.networkRequests.set(event.requestId, event.request.url);
      }
    });
    this.client.on("Network.loadingFailed", (params) => {
      const event = params as {
        readonly requestId?: string;
        readonly errorText?: string;
        readonly canceled?: boolean;
      };
      if (!event.canceled) {
        this.recordBrowserError(
          `Network load failed for ${this.networkRequests.get(event.requestId ?? "") ?? "unknown request"}: ${event.errorText ?? "unknown error"}`,
        );
      }
    });
    this.client.on("Network.responseReceived", (params) => {
      const event = params as {
        readonly response?: {
          readonly status?: number;
          readonly url?: string;
        };
      };
      const status = event.response?.status;
      if (status !== undefined && status >= 400) {
        this.recordBrowserError(
          `HTTP ${status} from ${event.response?.url ?? "unknown request"}`,
        );
      }
    });
    this.client.on("Runtime.exceptionThrown", (params) => {
      const event = params as {
        readonly exceptionDetails?: {
          readonly text?: string;
          readonly exception?: {
            readonly description?: string;
          };
        };
      };
      this.recordBrowserError(
        `Runtime exception: ${
          event.exceptionDetails?.exception?.description ??
          event.exceptionDetails?.text ??
          "unknown exception"
        }`,
      );
    });
    this.client.on("Runtime.consoleAPICalled", (params) => {
      const event = params as {
        readonly type?: string;
        readonly args?: readonly {
          readonly value?: unknown;
          readonly description?: string;
        }[];
      };
      if (event.type === "error") {
        const message = event.args
          ?.map((argument) =>
            argument.description ??
            (typeof argument.value === "string"
              ? argument.value
              : JSON.stringify(argument.value)),
          )
          .filter(Boolean)
          .join(" ");
        this.recordBrowserError(
          `Console error: ${message || "unknown error"}`,
        );
      }
    });
    this.client.on("Log.entryAdded", (params) => {
      const event = params as {
        readonly entry?: {
          readonly level?: string;
          readonly text?: string;
          readonly url?: string;
        };
      };
      if (event.entry?.level === "error") {
        this.recordBrowserError(
          `Browser log: ${event.entry.text ?? "unknown error"}${event.entry.url ? ` (${event.entry.url})` : ""}`,
        );
      }
    });

    await Promise.all([
      this.client.call("Network.enable"),
      this.client.call("Runtime.enable"),
      this.client.call("Log.enable"),
    ]);
  }

  private recordBrowserError(message: string): void {
    this.recentBrowserErrors.push(message);
    if (this.recentBrowserErrors.length > 20) {
      this.recentBrowserErrors.splice(
        0,
        this.recentBrowserErrors.length - 20,
      );
    }
  }

  browserErrors(): readonly string[] {
    return [...this.recentBrowserErrors];
  }

  private async navigationDiagnostic(
    attempt: number,
    failure: unknown,
  ): Promise<string> {
    let documentState: NavigationDocumentState | undefined;
    let diagnosticFailure: string | undefined;

    try {
      documentState = await this.evaluate<NavigationDocumentState>(`({
        bodyText: (document.body?.innerText ?? "")
          .replace(/\\s+/g, " ")
          .trim()
          .slice(0, 500),
        heading:
          document.querySelector("h1, h2")?.textContent?.trim() ?? "",
        readyState: document.readyState,
        rootChildCount:
          document.querySelector("#root")?.childElementCount ?? -1,
        title: document.title,
        url: location.href
      })`);
    } catch (error) {
      diagnosticFailure =
        error instanceof Error ? error.message : String(error);
    }

    return JSON.stringify({
      attempt,
      failure:
        failure instanceof Error ? failure.message : String(failure),
      document: documentState,
      diagnosticFailure,
      browserErrors: this.recentBrowserErrors,
    });
  }

  resolveUrl(pathname: string): string {
    const appBase = new URL(this.appUrl);
    const supplied = new URL(pathname, appBase.origin);
    const appPath = appBase.pathname.replace(/\/+$/, "");

    invariant(
      supplied.origin === appBase.origin,
      `Navigation must remain within TeamLab: ${pathname}.`,
    );

    if (
      appPath &&
      (supplied.pathname === appPath ||
        supplied.pathname.startsWith(`${appPath}/`))
    ) {
      return supplied.href;
    }

    const relativePath = `${supplied.pathname}${supplied.search}${supplied.hash}`
      .replace(/^\/+/, "");
    return new URL(`${appPath}/${relativePath}`, appBase.origin).href;
  }

  async evaluate<T>(
    expression: string,
    timeoutMs = STEP_TIMEOUT_MS,
  ): Promise<T> {
    let response: CdpResult;
    try {
      response = (await this.client.call(
        "Runtime.evaluate",
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
        },
        timeoutMs,
      )) as CdpResult;
    } catch (error) {
      const summary = expression.replace(/\s+/g, " ").slice(0, 180);
      throw new Error(
        `Browser evaluation failed while running ${summary}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          "Browser evaluation failed.",
      );
    }

    return response.result?.value as T;
  }

  async waitFor<T>(
    expression: string,
    description: string,
    timeoutMs = STEP_TIMEOUT_MS,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const value = await this.evaluate<T | null>(expression);
      if (value !== null && value !== false && value !== undefined) {
        return value;
      }
      await delay(50);
    }

    throw new Error(`Timed out waiting for ${description}.`);
  }

  async navigate(
    pathname: string,
    heading: string,
    headingSelector = "h1",
    options: NavigationOptions = {},
  ): Promise<void> {
    const destination = this.resolveUrl(pathname);
    const destinationPath = new URL(destination).pathname;
    const attempts = options.attempts ?? 1;
    const diagnostics: string[] = [];

    invariant(
      Number.isInteger(attempts) && attempts >= 1 && attempts <= 3,
      "Browser navigation attempts must be an integer between 1 and 3.",
    );

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      this.recentBrowserErrors.length = 0;

      if (attempt > 1) {
        await delay(1_000 * 2 ** (attempt - 2));
        await this.client.call("Network.clearBrowserCache");
      }

      const attemptUrl = new URL(destination);
      if (attempt > 1) {
        attemptUrl.searchParams.set(
          "__teamlab_navigation_attempt",
          String(attempt),
        );
      }

      try {
        await this.client.call("Page.navigate", {
          url: attemptUrl.href,
        });
        await this.waitFor(
          `location.pathname === ${JSON.stringify(destinationPath)} && document.querySelector(".app-frame") !== null && document.querySelector(${JSON.stringify(headingSelector)})?.textContent?.trim() === ${JSON.stringify(heading)}`,
          `${pathname} to render “${heading}”`,
        );
        return;
      } catch (error) {
        diagnostics.push(
          await this.navigationDiagnostic(attempt, error),
        );
        if (attempt < attempts) {
          console.warn(
            `[browser-workflows] navigation attempt ${attempt}/${attempts} failed; retrying ${pathname}: ${diagnostics.at(-1)}`,
          );
        }
      }
    }

    throw new Error(
      `Failed waiting for ${pathname} to render “${heading}” after ${attempts} attempt(s).\n${diagnostics.join("\n")}`,
    );
  }

  async clickButton(
    label: string,
    selector = "button",
  ): Promise<void> {
    const clicked = await this.evaluate<boolean>(`(() => {
      const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find((candidate) =>
          candidate instanceof HTMLButtonElement &&
          candidate.textContent?.trim() === ${JSON.stringify(label)} &&
          !candidate.disabled
        );
      if (!button) return false;
      button.click();
      return true;
    })()`);

    invariant(clicked, `Enabled button “${label}” was not found.`);
  }

  async setLabeledControl(
    label: string,
    value: string,
    controlSelector = "input, select, textarea",
    labelIndex = 0,
    verifyImmediateValue = true,
  ): Promise<void> {
    const changed = await this.evaluate<boolean>(`(() => {
      const labels = [...document.querySelectorAll("label")].filter((candidate) =>
        [...candidate.querySelectorAll("span")].some(
          (span) => span.textContent?.trim() === ${JSON.stringify(label)}
        )
      );
      const owner = labels[${labelIndex}];
      const nestedControl = owner?.querySelector(${JSON.stringify(controlSelector)});
      const associatedControl =
        owner instanceof HTMLLabelElement && owner.htmlFor
          ? document.getElementById(owner.htmlFor)
          : null;
      const control = nestedControl ?? associatedControl;
      if (
        !(control instanceof HTMLInputElement) &&
        !(control instanceof HTMLSelectElement) &&
        !(control instanceof HTMLTextAreaElement)
      ) return false;
      const prototype =
        control instanceof HTMLInputElement
          ? HTMLInputElement.prototype
          : control instanceof HTMLSelectElement
            ? HTMLSelectElement.prototype
            : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      if (!setter) return false;
      setter.call(control, ${JSON.stringify(value)});
      control.dispatchEvent(new Event("input", { bubbles: true }));
      control.dispatchEvent(new Event("change", { bubbles: true }));
      return ${
        verifyImmediateValue
          ? `control.value === ${JSON.stringify(value)}`
          : "true"
      };
    })()`);

    invariant(changed, `Could not set “${label}” to “${value}”.`);
  }

  async setLabeledCheckbox(label: string, checked: boolean): Promise<void> {
    const changed = await this.evaluate<boolean>(`(() => {
      const owner = [...document.querySelectorAll("label")].find(
        (candidate) => candidate.textContent?.trim() === ${JSON.stringify(label)}
      );
      const control = owner?.querySelector('input[type="checkbox"]');
      if (!(control instanceof HTMLInputElement)) return false;
      if (control.checked !== ${checked}) control.click();
      return control.checked === ${checked};
    })()`);

    invariant(changed, `Could not set checkbox “${label}”.`);
  }

  async setViewport(width: number, height = 900): Promise<void> {
    const mobile = width <= 520;
    // Native scrollbars can expand the emulated layout viewport and clip fixed navigation.
    await this.client.call("Emulation.setScrollbarsHidden", { hidden: mobile });
    await this.client.call("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
    });
  }

  async captureViewport(
    width: number,
    height: number,
    scrollSelector?: string,
  ): Promise<Buffer> {
    await this.setViewport(width, height);
    await this.client.call("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-reduced-motion", value: "reduce" },
        { name: "prefers-color-scheme", value: "light" },
      ],
    });
    await this.evaluate(`(async () => {
      let style = document.querySelector("#teamlab-visual-regression-style");
      if (!style) {
        style = document.createElement("style");
        style.id = "teamlab-visual-regression-style";
        style.textContent = \`
          *, *::before, *::after {
            animation: none !important;
            caret-color: transparent !important;
            scroll-behavior: auto !important;
            transition: none !important;
          }
        \`;
        document.head.append(style);
      }
      await document.fonts.ready;
      await Promise.race([
        Promise.all(
          [...document.images].map((image) =>
            image.decode().catch(() => undefined)
          )
        ),
        new Promise((resolveImages) => window.setTimeout(resolveImages, 3_000))
      ]);
      const selector = ${JSON.stringify(scrollSelector)};
      if (selector) {
        document.querySelector(selector)?.scrollIntoView({
          block: "start",
          behavior: "instant"
        });
        window.scrollBy(0, -80);
      } else {
        window.scrollTo({ left: 0, top: 0, behavior: "instant" });
      }
      await new Promise((resolveFrame) =>
        requestAnimationFrame(() => requestAnimationFrame(resolveFrame))
      );
      return true;
    })()`);
    const screenshot = (await this.client.call("Page.captureScreenshot", {
      captureBeyondViewport: false,
      format: "png",
      fromSurface: true,
    })) as { readonly data?: string };
    invariant(screenshot.data, "Chrome did not return screenshot data.");
    const image = Buffer.from(screenshot.data, "base64");
    await this.client.call("Emulation.setEmulatedMedia", {
      features: [],
      media: "",
    });
    await this.client.call("Emulation.clearDeviceMetricsOverride");
    await this.client.call("Emulation.setScrollbarsHidden", { hidden: false });
    return image;
  }

  async assertNoHorizontalOverflow(state: string): Promise<void> {
    await this.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
    const metrics = await this.evaluate<{
      readonly clientWidth: number;
      readonly bodyScrollWidth: number;
      readonly frameScrollWidth: number;
      readonly horizontalScrollX: number;
      readonly offenders: readonly string[];
      readonly scrollWidth: number;
    }>(`(() => {
      const clientWidth = document.documentElement.clientWidth;
      window.scrollTo({ left: 100, top: window.scrollY, behavior: 'instant' });
      return {
        clientWidth,
        horizontalScrollX: window.scrollX,
        bodyScrollWidth: document.body.scrollWidth,
        frameScrollWidth: document.querySelector(".app-frame")?.scrollWidth ?? 0,
        scrollWidth: document.documentElement.scrollWidth,
        offenders: [...document.querySelectorAll("body *")]
          .filter((element) =>
            element.getBoundingClientRect().right > clientWidth + 1 ||
            element.scrollWidth > element.clientWidth + 1
          )
          .sort((left, right) => right.getBoundingClientRect().right - left.getBoundingClientRect().right)
          .slice(0, 12)
          .map((element) => {
            const bounds = element.getBoundingClientRect();
            return \`\${element.tagName.toLocaleLowerCase()}.\${element.className}:right=\${Math.round(bounds.right)},client=\${element.clientWidth},scroll=\${element.scrollWidth},position=\${getComputedStyle(element).position}\`;
          })
      };
    })()`);

    invariant(
      metrics.scrollWidth === metrics.clientWidth || (
        metrics.bodyScrollWidth === metrics.clientWidth &&
        metrics.frameScrollWidth === metrics.clientWidth &&
        metrics.horizontalScrollX === 0
      ),
      `${state} overflows horizontally: ${metrics.scrollWidth}px document in ${metrics.clientWidth}px viewport; body ${metrics.bodyScrollWidth}px, frame ${metrics.frameScrollWidth}px, scrollX ${metrics.horizontalScrollX}; offenders ${metrics.offenders.join(", ")}.`,
    );
  }

  async startPulseAndClick(buttonLabel: string): Promise<number> {
    return this.evaluate<number>(`(() => {
      const existing = window.__teamLabBrowserPulse;
      if (existing?.timer) clearInterval(existing.timer);
      const started = performance.now();
      const pulse = {
        started,
        last: started,
        maxGap: 0,
        timer: 0
      };
      pulse.timer = window.setInterval(() => {
        const now = performance.now();
        pulse.maxGap = Math.max(pulse.maxGap, now - pulse.last);
        pulse.last = now;
      }, 16);
      window.__teamLabBrowserPulse = pulse;
      const button = [...document.querySelectorAll("button")].find(
        (candidate) =>
          candidate.textContent?.trim() === ${JSON.stringify(buttonLabel)} &&
          !candidate.disabled
      );
      if (!(button instanceof HTMLButtonElement)) {
        clearInterval(pulse.timer);
        throw new Error("Workflow button was not found.");
      }
      button.click();
      return started;
    })()`);
  }

  async finishPulse(renderedText: string): Promise<WorkflowTiming> {
    return this.evaluate<WorkflowTiming>(`(() => {
      const pulse = window.__teamLabBrowserPulse;
      if (!pulse) throw new Error("Browser pulse was not started.");
      clearInterval(pulse.timer);
      const now = performance.now();
      pulse.maxGap = Math.max(pulse.maxGap, now - pulse.last);
      return {
        elapsedMs: Math.round(now - pulse.started),
        maxMainThreadGapMs: Math.round(pulse.maxGap),
        renderedText: ${JSON.stringify(renderedText)}
      };
    })()`);
  }
}

class VisualRegression {
  private readonly baselineDirectory: string;
  private readonly artifactDirectory: string;
  private readonly mode: VisualMode;

  constructor(
    mode: VisualMode,
    projectRoot: string,
  ) {
    this.mode = mode;
    this.baselineDirectory = resolve(
      projectRoot,
      "tests/visual/baselines",
    );
    this.artifactDirectory = resolve(projectRoot, "artifacts/visual");
  }

  async capture(
    browser: BrowserWorkflow,
    name: string,
    width: number,
    height: number,
    scrollSelector?: string,
  ): Promise<void> {
    if (this.mode === "off") return;

    const actual = await browser.captureViewport(
      width,
      height,
      scrollSelector,
    );
    const baselinePath = resolve(
      this.baselineDirectory,
      `${name}.png`,
    );

    if (this.mode === "update") {
      await mkdir(this.baselineDirectory, { recursive: true });
      await writeFile(baselinePath, actual);
      console.log(`[visual-regression] updated ${name}`);
      return;
    }

    let expected: Buffer;
    try {
      expected = await readFile(baselinePath);
    } catch {
      throw new Error(
        `Visual baseline ${name} is missing. Run npm run update:visual.`,
      );
    }

    const [actualImage, expectedImage] = await Promise.all([
      sharp(actual).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
      sharp(expected)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true }),
    ]);
    const actualInfo = actualImage.info;
    const expectedInfo = expectedImage.info;

    if (
      actualInfo.width !== expectedInfo.width ||
      actualInfo.height !== expectedInfo.height ||
      actualInfo.channels !== expectedInfo.channels
    ) {
      await this.writeFailureArtifacts(name, actual);
      throw new Error(
        `Visual snapshot ${name} changed dimensions from ` +
          `${expectedInfo.width}×${expectedInfo.height} to ` +
          `${actualInfo.width}×${actualInfo.height}.`,
      );
    }

    const diff = Buffer.alloc(actualImage.data.length);
    let changedPixels = 0;
    for (
      let offset = 0;
      offset < actualImage.data.length;
      offset += actualInfo.channels
    ) {
      let changed = false;
      for (let channel = 0; channel < actualInfo.channels; channel += 1) {
        if (
          Math.abs(
            actualImage.data[offset + channel] -
              expectedImage.data[offset + channel],
          ) > VISUAL_CHANNEL_TOLERANCE
        ) {
          changed = true;
          break;
        }
      }

      if (changed) changedPixels += 1;
      diff[offset] = changed ? 239 : actualImage.data[offset] * 0.35;
      diff[offset + 1] = changed ? 68 : actualImage.data[offset + 1] * 0.35;
      diff[offset + 2] = changed ? 68 : actualImage.data[offset + 2] * 0.35;
      diff[offset + 3] = 255;
    }

    const totalPixels = actualInfo.width * actualInfo.height;
    const changedPixelRatio = changedPixels / totalPixels;
    if (changedPixelRatio > MAX_VISUAL_CHANGED_PIXEL_RATIO) {
      await mkdir(this.artifactDirectory, { recursive: true });
      const diffPng = await sharp(diff, {
        raw: {
          width: actualInfo.width,
          height: actualInfo.height,
          channels: actualInfo.channels,
        },
      })
        .png()
        .toBuffer();
      await Promise.all([
        writeFile(
          resolve(this.artifactDirectory, `${name}.actual.png`),
          actual,
        ),
        writeFile(
          resolve(this.artifactDirectory, `${name}.diff.png`),
          diffPng,
        ),
      ]);
      throw new Error(
        `Visual snapshot ${name} changed ` +
          `${(changedPixelRatio * 100).toFixed(2)}% of pixels; ` +
          `the limit is ${(MAX_VISUAL_CHANGED_PIXEL_RATIO * 100).toFixed(2)}%. ` +
          "Review artifacts/visual.",
      );
    }

    console.log(
      `[visual-regression] ${name} passed ` +
        `(${(changedPixelRatio * 100).toFixed(3)}% changed pixels)`,
    );
  }

  private async writeFailureArtifacts(
    name: string,
    actual: Buffer,
  ): Promise<void> {
    await mkdir(this.artifactDirectory, { recursive: true });
    await writeFile(
      resolve(this.artifactDirectory, `${name}.actual.png`),
      actual,
    );
  }
}

function resolveVisualMode(): VisualMode {
  const argument = process.argv.find((value) =>
    value.startsWith("--visual="),
  );
  const value = argument?.slice("--visual=".length) ?? "off";

  if (value === "off" || value === "verify" || value === "update") {
    return value;
  }

  throw new Error(
    `Unsupported visual mode “${value}”. Use off, verify, or update.`,
  );
}

function resolveBrowserTestTarget(): BrowserTestTarget {
  return process.argv.includes("--production")
    ? "production"
    : "development";
}

function resolveDeploymentBaseUrl(): string | undefined {
  const deploymentMode = process.argv.includes("--deployment");
  const argument = process.argv.find((value) =>
    value.startsWith("--origin="),
  );

  if (!deploymentMode) {
    invariant(
      !argument,
      "--origin requires the --deployment browser-test mode.",
    );
    return undefined;
  }

  invariant(
    argument,
    "Deployment browser tests require --origin=https://deployed.example.",
  );
  const value = argument.slice("--origin=".length);
  const deploymentUrl = new URL(value);

  invariant(
    (deploymentUrl.protocol === "https:" ||
      deploymentUrl.protocol === "http:") &&
      !deploymentUrl.username &&
      !deploymentUrl.password &&
      !deploymentUrl.search &&
      !deploymentUrl.hash,
    "The deployment URL must be an HTTP(S) application base without credentials, a query, or a fragment.",
  );

  return `${deploymentUrl.origin}${deploymentUrl.pathname.replace(/\/+$/, "")}`;
}

function resolveConfiguredBasePath(): string {
  const configuredBasePath = process.env.VITE_BASE_PATH?.trim() || "/";
  const baseUrl = new URL(configuredBasePath, "http://teamlab.invalid");

  invariant(
    baseUrl.origin === "http://teamlab.invalid" &&
      !baseUrl.search &&
      !baseUrl.hash,
    "VITE_BASE_PATH must be an application-rooted path without a query or fragment.",
  );

  return baseUrl.pathname.replace(/\/+$/, "");
}

function resolveExpectedCommitSha(
  deploymentBaseUrl: string | undefined,
): string | undefined {
  const expectedCommitSha =
    process.env.TEAMLAB_EXPECTED_COMMIT_SHA?.trim().toLowerCase();

  invariant(
    deploymentBaseUrl || !expectedCommitSha,
    "TEAMLAB_EXPECTED_COMMIT_SHA is only valid for deployment browser tests.",
  );
  invariant(
    !expectedCommitSha || /^[a-f0-9]{7,64}$/.test(expectedCommitSha),
    "TEAMLAB_EXPECTED_COMMIT_SHA must be a 7-64 character hexadecimal Git commit ID.",
  );

  return expectedCommitSha || undefined;
}

async function assertBuildTarget(
  browser: BrowserWorkflow,
  target: BrowserTestTarget,
  expectedCommitSha?: string,
): Promise<string> {
  if (target === "development") {
    const diagnosticsNavigationLinks = await browser.evaluate<number>(
      `document.querySelectorAll('a[href$="/diagnostics/simulation"]').length`,
    );
    invariant(
      diagnosticsNavigationLinks === 0,
      "Development mode exposed engine diagnostics in user navigation.",
    );
    return "development";
  }

  const productionState = await browser.evaluate<{
    readonly dataHealthIndicators: number;
    readonly diagnosticsLinks: number;
    readonly favicon: string;
    readonly visibleVersions: readonly string[];
    readonly release: {
      readonly appVersion?: string;
      readonly formatVersion?: number;
      readonly releaseId?: string;
      readonly target?: string;
      readonly source?: { readonly commitSha?: string };
      readonly capabilities?: { readonly diagnostics?: boolean };
      readonly schemas?: {
        readonly database?: number;
        readonly backup?: number;
        readonly inventoryRecord?: number;
        readonly savedTeam?: number;
      };
      readonly pvpoke?: {
        readonly dataVersion?: string;
        readonly manifestSha256?: string;
        readonly season?: { readonly upstreamCommit?: string };
      };
    };
  }>(`(async () => ({
    dataHealthIndicators:
      document.querySelectorAll(".data-health").length,
    diagnosticsLinks:
      document.querySelectorAll('a[href$="/diagnostics/simulation"]').length,
    favicon: document.querySelector('link[rel="icon"][sizes="48x48"]')?.href ?? "",
    visibleVersions: Array.from(document.querySelectorAll(".app-version"))
      .map((element) => element.textContent?.trim() ?? ""),
    release: await fetch(${JSON.stringify(browser.resolveUrl("/release.json"))}, { cache: "no-store" }).then(
      (response) => {
        if (!response.ok) {
          throw new Error(\`release.json returned \${response.status}\`);
        }
        return response.json();
      }
    )
  }))()`);
  const release = productionState.release;
  const expectedPackage = JSON.parse(await readFile(resolve(process.cwd(), "package.json"), "utf8")) as { version: string };
  const expectedManifest = await readFile(resolve(process.cwd(), "public/vendor/pvpoke/manifest.json"));
  const expectedBundle = JSON.parse(expectedManifest.toString("utf8")) as { dataVersion: string };

  invariant(
    productionState.dataHealthIndicators === 0 &&
      productionState.diagnosticsLinks === 0 &&
      productionState.favicon.endsWith("/favicon-48x48.png?v=1.5.4") &&
      productionState.visibleVersions.includes(`v${release.appVersion ?? ""}`),
    `Production exposed diagnostics navigation: ${JSON.stringify(productionState)}.`,
  );
  invariant(
    release.formatVersion === 1 &&
      release.appVersion === expectedPackage.version &&
      Boolean(release.releaseId) &&
      release.target === "public" &&
      Boolean(release.source?.commitSha) &&
      release.capabilities?.diagnostics === false &&
      release.schemas?.database === TEAM_LAB_DATABASE_VERSION &&
      release.schemas?.backup === TEAM_LAB_BACKUP_SCHEMA_VERSION &&
      release.schemas?.inventoryRecord === INVENTORY_RECORD_SCHEMA_VERSION &&
      release.schemas?.savedTeam === SAVED_TEAM_SCHEMA_VERSION &&
      release.pvpoke?.dataVersion === expectedBundle.dataVersion &&
      release.pvpoke?.season?.upstreamCommit === ACTIVE_SEASON.upstreamCommit &&
      release.pvpoke?.manifestSha256 === createHash("sha256").update(expectedManifest).digest("hex"),
    `Production release metadata is incomplete: ${JSON.stringify(release)}.`,
  );
  invariant(
    !expectedCommitSha ||
      release.source!.commitSha!.toLowerCase().startsWith(expectedCommitSha),
    `Deployment commit mismatch: expected ${expectedCommitSha}, received ${release.source?.commitSha ?? "missing"}.`,
  );
  await browser.navigate(
    "/diagnostics/simulation",
    "Page not found",
    "h2",
  );
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");

  return release.releaseId!;
}

async function waitForDownload(downloadDirectory: string): Promise<string> {
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  let lastFailure = "No completed backup file appeared.";

  while (Date.now() < deadline) {
    const files = await readdir(downloadDirectory);
    const backupName = files.find(
      (filename) =>
        filename.startsWith("teamlab-backup-") &&
        filename.endsWith(".json"),
    );

    if (backupName) {
      const candidate = resolve(downloadDirectory, backupName);
      const contents = await readFile(candidate, "utf8");
      // Chrome can create the final filename before all bytes are visible to
      // the filesystem reader. Wait for complete JSON, not mere file existence.
      try {
        JSON.parse(contents) as unknown;
        return candidate;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        lastFailure = error.message;
      }
    }
    await delay(50);
  }

  throw new Error(`Timed out waiting for a complete JSON backup download: ${lastFailure}`);
}

async function setFileInput(
  client: DevToolsClient,
  filePath: string,
): Promise<void> {
  const documentResult = (await client.call("DOM.getDocument", {
    depth: 1,
  })) as { readonly root?: { readonly nodeId?: number } };
  const rootNodeId = documentResult.root?.nodeId;
  invariant(rootNodeId !== undefined, "Chrome did not return a DOM root.");
  const queryResult = (await client.call("DOM.querySelector", {
    nodeId: rootNodeId,
    selector: 'input[type="file"]',
  })) as { readonly nodeId?: number };
  invariant(queryResult.nodeId, "Backup file input was not found.");

  await client.call("DOM.setFileInputFiles", {
    files: [filePath],
    nodeId: queryResult.nodeId,
  });
}

async function createInventory(
  browser: BrowserWorkflow,
  species: readonly string[] = INVENTORY_SPECIES,
): Promise<void> {
  for (const [index, speciesId] of species.entries()) {
    await browser.navigate("/inventory/new", "Add Pokémon");
    await browser.setLabeledControl(
      "Species, form, and Shadow state",
      speciesId,
      "input",
      0,
      false,
    );
    await browser.waitFor(
      `document.querySelector('[data-selected-species-id="${speciesId}"]') && document.querySelector(".level-result")?.textContent?.includes("Level") && !document.querySelector(".level-result .invalid-value")`,
      `${speciesId} to resolve to a legal build`,
    );
    if (index === 0 && speciesId === "azumarill") {
      const radioSizes = await browser.evaluate<
        readonly { readonly width: number; readonly height: number }[]
      >(`[
        ...document.querySelectorAll('input[type="radio"]')
      ].map((control) => {
        const bounds = control.getBoundingClientRect();
        return { width: bounds.width, height: bounds.height };
      })`);
      invariant(
        radioSizes.every(
          ({ width, height }) => width <= 24 && height <= 24,
        ),
        "Inventory IV radio controls exceeded their compact control bounds.",
      );
      await browser.setViewport(320);
      await browser.assertNoHorizontalOverflow(
        "inventory autocomplete and IV controls",
      );
      await browser.setViewport(1440, 1_000);
      const defaultMoves = await browser.evaluate<readonly string[]>(`[
        ...["Fast move", "Charged move 1", "Charged move 2"]
      ].map((label) => {
        const owner = [...document.querySelectorAll("label")].find(
          (candidate) =>
            candidate.querySelector("span")?.textContent?.trim() === label
        );
        const control = owner?.querySelector("select");
        return control instanceof HTMLSelectElement ? control.value : "";
      })`);
      invariant(
        JSON.stringify(defaultMoves) ===
          JSON.stringify(["BUBBLE", "ICE_BEAM", "PLAY_ROUGH"]),
        `Azumarill did not default to its published PvPoke moveset: ${defaultMoves.join(", ")}.`,
      );
      await browser.setLabeledCheckbox("Favorite", true);
    }
    await browser.clickButton("Continue");
    await browser.waitFor(
      `document.querySelector(".guided-form-panel h2")?.textContent?.trim() === "Current or planned"`,
      "inventory build-intent step",
    );
    await browser.clickButton("Continue");
    await browser.waitFor(
      `Boolean(document.querySelector('textarea[placeholder="Optional build context"]'))`,
      "inventory review step",
    );
    await browser.setLabeledControl(
      "Notes Optional",
      `Browser fixture ${index + 1}: ${speciesId}`,
      "textarea",
    );
    await browser.clickButton("Add to inventory");
    try {
      await browser.waitFor(
        `location.pathname.endsWith("/inventory") && document.querySelectorAll(".inventory-card").length === ${index + 1}`,
        `${speciesId} to persist`,
        PERSISTENCE_TIMEOUT_MS,
      );
    } catch (error) {
      const persistenceState = await browser.evaluate<{
        readonly alert: string;
        readonly cardCount: number;
        readonly databases: readonly { readonly name?: string; readonly version?: number }[];
        readonly inventoryCount: number | string;
        readonly pathname: string;
        readonly submitText: string;
      }>(`(async () => {
        const submit = [...document.querySelectorAll("button")].find(
          (button) =>
            button instanceof HTMLButtonElement &&
            (button.name === "save-intent" || button.type === "submit")
        );
        const databases = typeof indexedDB.databases === "function"
          ? await indexedDB.databases()
          : [];
        const inventoryCount = await Promise.race([
          new Promise((resolve) => {
            const request = indexedDB.open("team-lab");
            request.onerror = () => resolve(
              request.error?.name ?? "database-open-error"
            );
            request.onblocked = () => resolve("database-open-blocked");
            request.onsuccess = () => {
              const database = request.result;
              const countRequest = database
                .transaction("inventory", "readonly")
                .objectStore("inventory")
                .count();
              countRequest.onerror = () => resolve(
                countRequest.error?.name ?? "inventory-count-error"
              );
              countRequest.onsuccess = () => resolve(countRequest.result);
            };
          }),
          new Promise((resolve) => setTimeout(
            () => resolve("database-diagnostic-timeout"),
            2_000
          ))
        ]);
        return {
          alert:
            document.querySelector('[role="alert"]')?.textContent?.trim() ?? "",
          cardCount: document.querySelectorAll(".inventory-card").length,
          databases,
          inventoryCount,
          pathname: location.pathname,
          submitText: submit?.textContent?.trim() ?? ""
        };
      })()`);
      const message =
        error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message} Inventory persistence state: ${JSON.stringify({
          ...persistenceState,
          browserErrors: browser.browserErrors(),
        })}.`,
        { cause: error },
      );
    }
    if (index === 0 && speciesId === "azumarill") {
      const inventoryBadges = await browser.evaluate<boolean>(`(() => {
        const card = document.querySelector(".inventory-card");
        return (
          card?.querySelector(".context-badge")?.textContent?.trim() ===
            "CP 1499" &&
          card?.querySelector(".xl-badge")?.textContent?.trim() === "XL"
        );
      })()`);
      invariant(
        inventoryBadges,
        "Inventory did not render the subtle CP badge and Candy XL marker.",
      );
    }
  }
}

interface MobileAuditResult {
  readonly clippedElements: readonly string[];
  readonly undersizedControls: readonly string[];
  readonly uncontainedOverflow: readonly string[];
}

async function auditMobilePage(
  browser: BrowserWorkflow,
  pathname: string,
  heading: string,
  viewportWidth: number,
  headingSelector = "h1",
): Promise<MobileAuditResult> {
  await browser.navigate(pathname, heading, headingSelector);
  await browser.setViewport(viewportWidth, 900);
  await browser.assertNoHorizontalOverflow(`${pathname} at ${viewportWidth}px`);

  return browser.evaluate<MobileAuditResult>(`(() => {
    const descriptor = (element) => {
      const tag = element.tagName.toLocaleLowerCase();
      const name =
        element.getAttribute("aria-label") ??
        element.textContent?.replace(/\\s+/g, " ").trim().slice(0, 45) ??
        "";
      const bounds = element.getBoundingClientRect();
      const size =
        \`\${Math.round(bounds.width)}x\${Math.round(bounds.height)}\` +
        \` client:\${element.clientWidth} scroll:\${element.scrollWidth}\`;
      return name ? \`\${tag} "\${name}" (\${size})\` : \`\${tag} (\${size})\`;
    };
    const isRendered = (element) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        Number(style.opacity) > 0 &&
        bounds.width > 0 &&
        bounds.height > 0
      );
    };
    const clippedElements = [...document.querySelectorAll(
      "main *, .app-content > *, .mobile-tabbar *, .app-topbar *"
    )]
      .filter((element) => {
        if (!(element instanceof HTMLElement) || !isRendered(element)) {
          return false;
        }
        const bounds = element.getBoundingClientRect();
        return bounds.left < -1 || bounds.right > window.innerWidth + 1;
      })
      .slice(0, 12)
      .map(descriptor);
    const undersizedControls = [...document.querySelectorAll(
      "button, summary, input:not([type=radio]):not([type=checkbox]):not([type=hidden]), select, textarea, .primary-link, .secondary-link, .mobile-tabbar__link"
    )]
      .filter((element) => {
        if (!(element instanceof HTMLElement) || !isRendered(element)) {
          return false;
        }
        const bounds = element.getBoundingClientRect();
        return bounds.width < 44 || bounds.height < 44;
      })
      .slice(0, 12)
      .map(descriptor);
    const uncontainedOverflow = [...document.querySelectorAll(
      "main *, .app-content *"
    )]
      .filter((element) => {
        if (!(element instanceof HTMLElement) || !isRendered(element)) {
          return false;
        }
        if (
          element instanceof HTMLInputElement ||
          element instanceof HTMLSelectElement ||
          element instanceof HTMLTextAreaElement
        ) {
          return false;
        }
        const style = getComputedStyle(element);
        return (
          element.scrollWidth > element.clientWidth + 1 &&
          !["auto", "scroll", "hidden", "clip"].includes(style.overflowX)
        );
      })
      .slice(0, 12)
      .map(descriptor);
    return {
      clippedElements,
      undersizedControls,
      uncontainedOverflow
    };
  })()`);
}

async function assertStickyControls(
  browser: BrowserWorkflow,
  selector: ".catalog-controls" | ".inventory-controls",
  viewportWidth: number,
): Promise<void> {
  await browser.setViewport(viewportWidth, 900);
  const sticky = await browser.evaluate<{
    readonly actualTop: number;
    readonly expectedTop: number;
    readonly position: string;
    readonly scrollY: number;
  }>(`(async () => {
    window.scrollTo({ left: 0, top: 700, behavior: "instant" });
    await new Promise((resolveFrame) =>
      requestAnimationFrame(() => requestAnimationFrame(resolveFrame))
    );
    const controls = document.querySelector(${JSON.stringify(selector)});
    const topbar = document.querySelector(".app-topbar--mobile");
    const topbarStyle = topbar ? getComputedStyle(topbar) : null;
    const topbarVisible =
      topbar instanceof HTMLElement &&
      topbarStyle?.display !== "none" &&
      topbar.getBoundingClientRect().height > 0;
    return {
      actualTop: controls?.getBoundingClientRect().top ?? -1,
      expectedTop: topbarVisible ? topbar.getBoundingClientRect().bottom : 0,
      position: controls ? getComputedStyle(controls).position : "",
      scrollY: window.scrollY
    };
  })()`);
  invariant(
    sticky.scrollY > 0 &&
      sticky.position === "sticky" &&
      Math.abs(sticky.actualTop - sticky.expectedTop) <= 1.5,
    `${selector} was not flush with the active top chrome at ${viewportWidth}px: ${JSON.stringify(sticky)}.`,
  );
  await browser.evaluate(
    `window.scrollTo({ left: 0, top: 0, behavior: "instant" })`,
  );
}

async function assertStickyActionSurface(
  browser: BrowserWorkflow,
  viewportWidth: number,
  state: string,
): Promise<void> {
  await browser.setViewport(viewportWidth, 900);
  const sticky = await browser.evaluate<{
    readonly actualBottom: number;
    readonly backdropFilter: string;
    readonly backgroundColor: string;
    readonly expectedBottom: number;
    readonly opaque: boolean;
    readonly position: string;
    readonly scrollY: number;
  }>(`(async () => {
    const maxScroll = Math.max(
      document.documentElement.scrollHeight - window.innerHeight,
      0
    );
    window.scrollTo({
      left: 0,
      top: Math.min(160, Math.max(1, maxScroll - 1)),
      behavior: "instant"
    });
    await new Promise((resolveFrame) =>
      requestAnimationFrame(() => requestAnimationFrame(resolveFrame))
    );
    const actions = document.querySelector(".form-actions");
    const tabbar = document.querySelector(".mobile-tabbar");
    const tabbarStyle = tabbar ? getComputedStyle(tabbar) : null;
    const tabbarVisible =
      tabbar instanceof HTMLElement &&
      tabbarStyle?.display !== "none" &&
      tabbar.getBoundingClientRect().height > 0;
    const style = actions ? getComputedStyle(actions) : null;
    const backgroundColor = style?.backgroundColor ?? "";
    const alphaMatch = backgroundColor.match(
      /rgba?\\([^)]*[, /]([\\d.]+)\\)$/
    );
    return {
      actualBottom: actions?.getBoundingClientRect().bottom ?? -1,
      backdropFilter: style?.backdropFilter ?? "",
      backgroundColor,
      expectedBottom: tabbarVisible
        ? tabbar.getBoundingClientRect().top
        : window.innerHeight,
      opaque: !backgroundColor.startsWith("rgba") ||
        Number(alphaMatch?.[1] ?? 1) === 1,
      position: style?.position ?? "",
      scrollY: window.scrollY
    };
  })()`);
  invariant(
    sticky.scrollY > 0 &&
      (viewportWidth <= 680
        ? sticky.position === "static" &&
          sticky.actualBottom > sticky.expectedBottom
        : sticky.position === "sticky" &&
          Math.abs(sticky.actualBottom - sticky.expectedBottom) <= 1.5) &&
      sticky.opaque &&
      sticky.backdropFilter === "none",
    `${state} actions did not use the expected viewport behavior at ${viewportWidth}px: ${JSON.stringify(sticky)}.`,
  );
  await browser.evaluate(
    `window.scrollTo({ left: 0, top: 0, behavior: "instant" })`,
  );
}

async function runCriticalWorkflows(
  browser: BrowserWorkflow,
  client: DevToolsClient,
  downloadDirectory: string,
  visual: VisualRegression,
  buildTarget: BrowserTestTarget,
  initialNavigationAttempts: number,
  expectedCommitSha?: string,
): Promise<BrowserWorkflowReport> {
  const responsiveStates: string[] = [];

  await browser.setViewport(1440, 1_000);
  await browser.navigate(
    "/",
    "Pokémon GO PvP Team Builder for Your Own Roster",
    "h1",
    { attempts: initialNavigationAttempts },
  );
  await browser.waitFor(
    `document.querySelector("#current-format-title")?.textContent?.trim() === "Open Great League"`,
    "current battle format",
  );
  await browser.setViewport(1024, 600);
  invariant(await browser.evaluate<boolean>(`(() => {
    const rail = document.querySelector(".app-rail");
    const footer = rail?.querySelector(".app-rail__footer");
    if (!(rail instanceof HTMLElement) || !(footer instanceof HTMLElement)) return false;
    const scrollable = getComputedStyle(rail).overflowY === "auto";
    rail.scrollTop = rail.scrollHeight;
    return scrollable && footer.getBoundingClientRect().bottom <= rail.getBoundingClientRect().bottom + 1;
  })()`), "Desktop navigation footer is unreachable in a short window.");
  await browser.setViewport(1440, 1_000);
  invariant(
    await browser.evaluate(`document.querySelector(".format-card")?.textContent?.includes("Season 29 · Daydream Destinations")`),
    "The dashboard did not identify Season 29 as active.",
  );
  const homeSeo = await browser.evaluate<{
    readonly canonical: string;
    readonly description: string;
    readonly robots: string;
    readonly title: string;
  }>(`({
    canonical: document.querySelector('link[rel="canonical"]')?.href ?? "",
    description: document.querySelector('meta[name="description"]')?.content ?? "",
    robots: document.querySelector('meta[name="robots"]')?.content ?? "",
    title: document.title
  })`);
  invariant(
    homeSeo.canonical === "https://pogoteamlab.com/" &&
      homeSeo.description.includes("Great, Ultra, and Master League") &&
      homeSeo.robots === "index, follow" &&
      homeSeo.title.includes("Pokémon GO PvP Team Builder"),
    `The public home metadata was incomplete: ${JSON.stringify(homeSeo)}.`,
  );
  await browser.navigate("/team-builder", "Pokémon GO PvP Team Builder");
  await browser.waitFor(
    `document.title === "Pokémon GO PvP Team Builder | PoGo Team Lab" &&
      document.querySelector('link[rel="canonical"]')?.href === "https://pogoteamlab.com/team-builder" &&
      document.querySelector('meta[name="robots"]')?.content === "index, follow" &&
      document.querySelectorAll("h1").length === 1 &&
      document.querySelector('a[href="/inventory/new"]') !== null`,
    "public team builder metadata and workflow link",
  );
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  const releaseId = await assertBuildTarget(
    browser,
    buildTarget,
    expectedCommitSha,
  );
  await browser.waitFor(
    `document.querySelectorAll(".dashboard-meta-watch li").length === 10 &&
      document.querySelectorAll(
        ".dashboard-meta-watch li .pokemon-sprite img"
      ).length === 10`,
    "dashboard meta watch",
  );
  const dashboardContent = await browser.evaluate<{
    readonly hasBattleProtocol: boolean;
    readonly hasDisclaimer: boolean;
    readonly hasLicenseLink: boolean;
    readonly metaRows: number;
    readonly spriteRows: number;
  }>(`({
    hasBattleProtocol: document.body.textContent?.includes("Battle protocol") === true,
    hasDisclaimer:
      document.querySelector(".app-footer__legal")?.textContent
        ?.includes("TeamLab is an independent, unofficial project") === true,
    hasLicenseLink:
      document.querySelector('.app-footer a[href*="pvpoke/pvpoke"][href*="LICENSE"]')
        ?.textContent?.trim() === "MIT License",
    metaRows: document.querySelectorAll(".dashboard-meta-watch li").length,
    spriteRows: document.querySelectorAll(
      ".dashboard-meta-watch li .pokemon-sprite img"
    ).length
  })`);
  invariant(
    !dashboardContent.hasBattleProtocol &&
      dashboardContent.hasDisclaimer &&
      dashboardContent.hasLicenseLink &&
      dashboardContent.metaRows === 10 &&
      dashboardContent.spriteRows === 10,
    `The dashboard meta watch or shared attribution was incomplete: ${JSON.stringify(dashboardContent)}.`,
  );
  invariant(
    await browser.evaluate<boolean>(`(() => {
      const leaders = document.querySelector(".dashboard-meta-watch ol");
      return Boolean(leaders &&
        getComputedStyle(leaders).overflowY === "auto" &&
        leaders.scrollHeight > leaders.clientHeight);
    })()`),
    "The desktop top-ten meta watch was not independently scrollable.",
  );
  await visual.capture(
    browser,
    "dashboard-desktop",
    1440,
    1_000,
  );
  await visual.capture(
    browser,
    "dashboard-mobile",
    320,
    900,
  );
  await browser.setViewport(320, 900);
  const mobileMetaWatch = await browser.evaluate<{
    readonly overflowY: string;
    readonly visibleRows: number;
  }>(`(() => {
      const leaders = document.querySelector(".dashboard-meta-watch ol");
      const rows = [...document.querySelectorAll(".dashboard-meta-watch li")];
      return {
        overflowY: leaders ? getComputedStyle(leaders).overflowY : "missing",
        visibleRows: rows.filter((row) => getComputedStyle(row).display !== "none").length
      };
    })()`);
  invariant(
    mobileMetaWatch.overflowY === "visible" && mobileMetaWatch.visibleRows === 3,
    `The mobile meta watch should show three leaders without trapping page scrolling: ${JSON.stringify(mobileMetaWatch)}.`,
  );
  await browser.assertNoHorizontalOverflow("mobile dashboard");
  await browser.setViewport(1440, 1_000);
  const rankingsInDesktopNavigation = await browser.evaluate<boolean>(
    `[...document.querySelectorAll(".app-nav--rail a")].some(
      (link) =>
        link.getAttribute("href")?.endsWith("/catalog") &&
        link.textContent?.trim() === "Rankings"
    ) && Boolean(document.querySelector(".app-rail .app-rail__format"))`,
  );
  invariant(
    rankingsInDesktopNavigation,
    "The desktop command rail did not expose Rankings and format context.",
  );
  const leagueSelectorCopy = await browser.evaluate<string>(
    `document.querySelector(".app-rail select")?.selectedOptions[0]?.textContent?.trim() ?? ""`,
  );
  invariant(
    leagueSelectorCopy === "Great · 1,500 CP",
    `The desktop league selector did not use compact copy: ${leagueSelectorCopy}.`,
  );
  await browser.navigate("/catalog", "Rankings");
  await browser.waitFor(
    `document.querySelectorAll(".ranking-row").length > 0`,
    "ranking rows",
  );
  await browser.setLabeledControl("Battle league", "ultra-league");
  await browser.waitFor(
    `window.location.pathname === "/catalog" &&
      document.querySelector(".catalog-page .eyebrow")?.textContent?.includes("Ultra") === true &&
      document.querySelectorAll(".ranking-row").length > 0`,
    "league change without leaving rankings",
  );
  await browser.setLabeledControl("Battle league", "great-league");
  await browser.waitFor(
    `window.location.pathname === "/catalog" &&
      document.querySelector(".catalog-page .eyebrow")?.textContent?.includes("Great") === true`,
    "restored Great League rankings",
  );
  invariant(
    await browser.evaluate(
      `document.querySelector('link[rel="canonical"]')?.href === "https://pogoteamlab.com/catalog"`,
    ),
    "The rankings page did not expose its canonical URL.",
  );
  const rankingPagination = await browser.evaluate<{
    readonly count: number;
    readonly hasRefineCopy: boolean;
    readonly hasXlBuild: boolean;
  }>(`({
    count: document.querySelectorAll(".ranking-row").length,
    hasRefineCopy:
      document.querySelector(".catalog-pagination")?.textContent
        ?.includes("Refine the search to narrow the catalog") === true,
    hasXlBuild: Boolean(document.querySelector(".ranking-row .xl-badge"))
  })`);
  invariant(
    rankingPagination.count === 100 &&
      rankingPagination.hasRefineCopy &&
      rankingPagination.hasXlBuild,
    `Rankings pagination or XL labeling was incomplete: ${JSON.stringify(rankingPagination)}.`,
  );
  await assertStickyControls(browser, ".catalog-controls", 1440);
  await assertStickyControls(browser, ".catalog-controls", 768);
  const rankingHeaderLayout = await browser.evaluate<{
    readonly asideTop: number;
    readonly decoration: string;
    readonly lastUpdated: string;
    readonly mainBottom: number;
    readonly summaryWidth: number;
  }>(`(() => {
    const header = document.querySelector(".catalog-page .page-header");
    const main = document.querySelector(".catalog-page .page-header__main");
    const aside = document.querySelector(".catalog-page .page-header__aside");
    const summary = document.querySelector(".catalog-page .catalog-summary");
    return {
      asideTop: aside?.getBoundingClientRect().top ?? -1,
      decoration: header ? getComputedStyle(header, "::after").content : "",
      lastUpdated: summary?.querySelector("time")?.textContent?.trim() ?? "",
      mainBottom: main?.getBoundingClientRect().bottom ?? -1,
      summaryWidth: summary?.getBoundingClientRect().width ?? -1
    };
  })()`);
  invariant(
    rankingHeaderLayout.asideTop >= rankingHeaderLayout.mainBottom &&
      rankingHeaderLayout.decoration === "none" &&
      /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(rankingHeaderLayout.lastUpdated) &&
      rankingHeaderLayout.summaryWidth >= 600,
    `The Rankings count was cramped at 768px: ${JSON.stringify(rankingHeaderLayout)}.`,
  );
  await browser.setViewport(1440, 1_000);
  const rankingRowSummary = await browser.evaluate<boolean>(`(() => {
    const row = document.querySelector(".ranking-row");
    const text = row?.querySelector(".ranking-row__summary")
      ?.textContent ?? "";
    return Boolean(
      row?.querySelector(".pokemon-sprite img") &&
      row?.querySelector(".ranking-row__identity h2") &&
      row?.querySelector(".ranking-row__rank strong") &&
      text.includes("Typing") &&
      text.includes("Recommended moves") &&
      text.includes("Optimal IVs")
    );
  })()`);
  invariant(
    rankingRowSummary,
    "A ranking row did not expose its critical summary information.",
  );
  await browser.evaluate(`(() => {
    const summary = document.querySelector(".ranking-row summary");
    if (summary instanceof HTMLElement) summary.click();
  })()`);
  await browser.waitFor(
    `Boolean(document.querySelector(".ranking-row[open] .ranking-detail"))`,
    "expanded ranking details",
  );
  const rankingDetails = await browser.evaluate<boolean>(`(() => {
    const detail = document.querySelector(".ranking-row[open] .ranking-detail");
    const text = detail?.textContent ?? "";
    return Boolean(
      detail?.querySelector(".performance-graph__chart") &&
      detail?.querySelector(".ranking-stats") &&
      detail?.querySelector(".ranking-matchups .pokemon-sprite") &&
      detail?.querySelector(".ranking-detail__collapse") &&
      text.includes("Key wins") &&
      text.includes("Key losses") &&
      text.includes("Defensive typing") &&
      text.includes("Full movepool")
    );
  })()`);
  invariant(
    rankingDetails,
    "Expanded ranking details were missing an upstream ranking section.",
  );
  await visual.capture(
    browser,
    "rankings-desktop",
    1440,
    1_000,
  );
  const invalidRankingTags = await browser.evaluate<number>(
    `[...document.querySelectorAll(".ranking-row .type-pill")].filter(
      (pill) => ["shadow", "meta", "none"].includes(
        pill.textContent?.trim().toLocaleLowerCase() ?? ""
      )
    ).length`,
  );
  invariant(
    invalidRankingTags === 0,
    "Rankings rendered Shadow, Meta, or None as a type tag.",
  );
  await browser.setViewport(320);
  await visual.capture(
    browser,
    "rankings-mobile",
    320,
    900,
  );
  await visual.capture(
    browser,
    "rankings-mobile-expanded",
    320,
    900,
    ".ranking-detail",
  );
  await browser.assertNoHorizontalOverflow("rankings");
  responsiveStates.push("rankings");
  await browser.setViewport(1440, 1_000);
  await browser.evaluate(`(() => {
    const button = document.querySelector(
      ".ranking-row[open] .ranking-detail__collapse"
    );
    if (button instanceof HTMLButtonElement) button.click();
  })()`);
  await browser.waitFor(
    `!document.querySelector(".ranking-row[open]")`,
    "collapsed ranking details",
  );
  const rankingCollapseFocus = await browser.evaluate<boolean>(`(() => {
    const summary = document.querySelector(".ranking-row__summary");
    return document.activeElement === summary;
  })()`);
  invariant(
    rankingCollapseFocus,
    "Collapsing ranking details did not return focus to the row summary.",
  );
  await browser.evaluate(`(() => {
    const pageTwo = [...document.querySelectorAll(
      ".catalog-pagination__pages button"
    )].find((button) => button.textContent?.trim() === "2");
    if (pageTwo instanceof HTMLButtonElement) pageTwo.click();
  })()`);
  await browser.waitFor(
    `document.querySelector(".ranking-row__rank strong")?.textContent?.trim() === "#101"`,
    "rankings page two",
  );

  await browser.navigate("/inventory/new", "Add Pokémon");
  const blankPokemonSelection = await browser.evaluate<boolean>(`(() => {
    const input = document.querySelector('[role="combobox"]');
    return input instanceof HTMLInputElement &&
      input.value === "" &&
      input.placeholder === "Enter a Pokémon name or form" &&
      !input.dataset.selectedSpeciesId &&
      document.querySelector(".selected-pokemon-preview--empty")
        ?.textContent?.includes("No Pokémon selected") === true;
  })()`);
  invariant(
    blankPokemonSelection,
    "A new inventory form did not start with a blank Pokémon autocomplete.",
  );
  await visual.capture(
    browser,
    "inventory-form-tablet",
    768,
    1_000,
    ".selected-pokemon-preview",
  );
  await browser.setLabeledControl(
    "Species, form, and Shadow state",
    "azum",
    "input",
  );
  await browser.waitFor(
    `Boolean(document.querySelector('.pokemon-combobox__option[data-species-id="azumarill"]'))`,
    "Azumarill touch suggestion",
  );
  const touchSuggestionPressed = await browser.evaluate<boolean>(`(() => {
    const option = document.querySelector(
      '.pokemon-combobox__option[data-species-id="azumarill"]'
    );
    if (!(option instanceof HTMLButtonElement)) return false;
    option.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true
    }));
    return true;
  })()`);
  invariant(
    touchSuggestionPressed,
    "The Azumarill touch suggestion could not be pressed.",
  );
  await browser.waitFor(
    `document.querySelector('[role="combobox"]')?.getAttribute("data-selected-species-id") === "azumarill"`,
    "touch-selected Azumarill",
  );
  await browser.setViewport(1440, 1_000);

  await createInventory(browser);
  const inventoryCount = await browser.evaluate<number>(
    `document.querySelectorAll(".inventory-card").length`,
  );
  invariant(
    inventoryCount === INVENTORY_SPECIES.length,
    `Expected ${INVENTORY_SPECIES.length} inventory records, received ${inventoryCount}.`,
  );
  console.log(
    `[browser-workflows] created ${inventoryCount} inventory records through the UI`,
  );
  const inventoryTimestampLabels = await browser.evaluate<boolean>(
    `[...document.querySelectorAll(".inventory-card__content > small")].every(
      (metadata) =>
        metadata.textContent?.trim().startsWith("Created: ") === true &&
        metadata.textContent.includes(" · Last updated: ")
    )`,
  );
  invariant(
    inventoryTimestampLabels,
    "Inventory records did not distinguish created and updated timestamps.",
  );
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  await browser.waitFor(
    `(() => {
      const inventoryCard = [...document.querySelectorAll("a.metric-card")]
        .find((card) => card.textContent?.includes("Inventory"));
      return Number(
        inventoryCard?.querySelector("strong")?.textContent
          ?.replaceAll(",", "") ?? -1
      ) === ${INVENTORY_SPECIES.length};
    })()`,
    "dashboard inventory metrics",
  );
  const glanceNavigation = await browser.evaluate<{
    readonly assumedCount: number;
    readonly assumedHref: string;
    readonly destinations: number;
  }>(`(() => {
    const cards = [...document.querySelectorAll("a.metric-card")];
    const assumed = cards.find((card) =>
      card.textContent?.includes("Assumed IVs")
    );
    return {
      assumedCount: Number(
        assumed?.querySelector("strong")?.textContent?.replaceAll(",", "") ?? -1
      ),
      assumedHref: assumed?.getAttribute("href") ?? "",
      destinations: new Set(cards.map((card) => card.getAttribute("href"))).size
    };
  })()`);
  invariant(
    glanceNavigation.assumedCount >= 0 &&
      glanceNavigation.assumedHref.endsWith("/inventory?ivs=assumed") &&
      glanceNavigation.destinations === 4,
    `Dashboard glance cards were not useful links: ${JSON.stringify(glanceNavigation)}.`,
  );
  await browser.navigate("/inventory?ivs=assumed", "Your inventory");
  const assumedInventoryFilter = await browser.evaluate<{
    readonly checked: boolean;
    readonly count: number;
    readonly robots: string;
  }>(`(() => {
    const checkbox = [...document.querySelectorAll('input[type="checkbox"]')]
      .find((control) => control.closest("label")?.textContent?.includes("Assumed IVs only"));
    return {
      checked: checkbox instanceof HTMLInputElement && checkbox.checked,
      count: document.querySelectorAll(".inventory-card").length,
      robots: document.querySelector('meta[name="robots"]')?.content ?? ""
    };
  })()`);
  invariant(
    assumedInventoryFilter.checked &&
      assumedInventoryFilter.count === glanceNavigation.assumedCount &&
      assumedInventoryFilter.robots === "noindex, nofollow",
    `The assumed-IV dashboard link did not open its filtered inventory view: ${JSON.stringify(assumedInventoryFilter)}.`,
  );
  await browser.navigate("/inventory", "Your inventory");
  await browser.waitFor(
    `document.querySelectorAll(".inventory-card").length === ${INVENTORY_SPECIES.length}`,
    "complete inventory after clearing the assumed-IV URL filter",
  );
  await assertStickyControls(browser, ".inventory-controls", 1440);
  await assertStickyControls(browser, ".inventory-controls", 768);
  for (const width of [1440, 768, 320]) {
    await browser.setViewport(width, 1_000);
    await browser.evaluate(`document.querySelector('.inventory-more-actions summary').click()`);
    await browser.evaluate(`document.querySelector('.inventory-more-actions__menu a:last-child').scrollIntoView({ block: 'center' })`);
    await browser.waitFor(`[...document.querySelectorAll('.inventory-more-actions__menu a')].every(link => {
      const bounds = link.getBoundingClientRect();
      return bounds.width > 0 && link.contains(document.elementFromPoint(
        bounds.left + bounds.width / 2, bounds.top + bounds.height / 2
      ));
    })`, `all inventory menu links unobstructed at ${width}px`);
    await browser.assertNoHorizontalOverflow(`inventory with more actions open at ${width}px`);
    await browser.evaluate(`document.querySelector('.inventory-more-actions summary').click()`);
  }
  await browser.setViewport(1440, 1_000);

  await browser.setLabeledControl(
    "Search species or notes",
    "Azumarill",
    "input",
  );
  await browser.waitFor(
    `document.querySelectorAll(".inventory-card").length === 1 && document.querySelector(".inventory-card h2")?.textContent === "Azumarill"`,
    "inventory search result",
  );
  await visual.capture(
    browser,
    "inventory-card-desktop",
    1440,
    800,
    ".inventory-card",
  );
  await browser.setLabeledControl("Search species or notes", "no matching Pokémon", "input");
  await browser.waitFor(`document.querySelector(".empty-state__description")?.textContent?.includes("All owned Pokémon")`,
    "inventory empty results explain how to include all leagues",
  );
  await browser.setLabeledControl(
    "Search species or notes",
    "",
    "input",
  );
  await browser.waitFor(
    `document.querySelectorAll(".inventory-card").length === ${INVENTORY_SPECIES.length}`,
    "inventory search reset",
  );

  const firstRecord = await browser.evaluate<{
    readonly analyzeHref: string;
    readonly editHref: string;
    readonly speciesName: string;
  }>(`(() => {
    const card = document.querySelector(".inventory-card");
    return {
      analyzeHref: card?.querySelector('a[href$="/analysis"]')?.getAttribute("href") ?? "",
      editHref: [...(card?.querySelectorAll("a") ?? [])].find((link) => link.textContent?.trim() === "Edit")?.getAttribute("href") ?? "",
      speciesName: card?.querySelector("h2")?.textContent?.trim() ?? ""
    };
  })()`);
  invariant(
    firstRecord.analyzeHref && firstRecord.editHref && firstRecord.speciesName,
    "Inventory action links were not rendered.",
  );

  await browser.navigate(firstRecord.analyzeHref, firstRecord.speciesName);
  await browser.waitFor(
    `document.querySelectorAll(".analysis-panel").length > 0`,
    "populated inventory analysis",
  );
  await browser.setViewport(320);
  await browser.assertNoHorizontalOverflow("populated inventory analysis");
  responsiveStates.push("inventory analysis");
  await browser.setViewport(1440, 1_000);

  await browser.navigate(firstRecord.editHref, "Edit Pokémon");
  await assertStickyActionSurface(
    browser,
    1440,
    "Inventory edit",
  );
  await assertStickyActionSurface(
    browser,
    320,
    "Mobile inventory edit",
  );
  await browser.setViewport(1440, 1_000);
  await browser.clickButton("Continue");
  await browser.waitFor(
    `document.querySelector(".guided-form-panel h2")?.textContent?.trim() === "Current or planned"`,
    "inventory edit build-intent step",
  );
  await browser.clickButton("Continue");
  await browser.waitFor(
    `Boolean(document.querySelector('textarea[placeholder="Optional build context"]'))`,
    "inventory edit review step",
  );
  await browser.setLabeledControl(
    "Notes Optional",
    "Edited by durable browser coverage",
    "textarea",
  );
  await browser.clickButton("Save changes");
  await browser.waitFor(
    `location.pathname.endsWith("/inventory") && document.body.textContent?.includes("Edited by durable browser coverage")`,
    "inventory edit to persist",
  );

  await browser.navigate("/teams/new", "Create saved team");
  await assertStickyActionSurface(
    browser,
    1440,
    "Saved-team form",
  );
  await assertStickyActionSurface(
    browser,
    320,
    "Mobile saved-team form",
  );
  await browser.setViewport(1440, 1_000);
  await browser.setLabeledControl(
    "Team name",
    "Browser Coverage Team",
    "input",
  );
  await browser.setLabeledControl(
    "Team notes",
    "Created through the real team editor",
    "textarea",
  );
  await browser.clickButton("Save team");
  await browser.waitFor(
    `location.pathname.endsWith("/teams") && document.querySelector(".team-card h2")?.textContent === "Browser Coverage Team"`,
    "saved team creation",
  );
  const renderedTeamRoles = await browser.evaluate<readonly string[]>(
    `[...document.querySelectorAll(".team-member__role")].map(
      (role) => role.textContent?.trim() ?? ""
    )`,
  );
  invariant(
    JSON.stringify(renderedTeamRoles) ===
      JSON.stringify(["Lead", "Safe switch", "Closer"]),
    `Saved-team roles were not separated and humanized: ${renderedTeamRoles.join(", ")}.`,
  );
  const savedTeamLeagueBadge = await browser.evaluate<boolean>(
    `document.querySelector(".team-card .context-badge")
      ?.textContent?.trim() === "Great League"`,
  );
  invariant(
    savedTeamLeagueBadge,
    "Saved teams did not render the subtle Great League badge.",
  );
  await visual.capture(
    browser,
    "saved-team-card-desktop",
    1440,
    800,
    ".team-card",
  );

  const teamLinks = await browser.evaluate<{
    readonly editHref: string;
    readonly simulationHref: string;
  }>(`(() => {
    const card = document.querySelector(".team-card");
    return {
      editHref: [...(card?.querySelectorAll("a") ?? [])].find((link) => link.textContent?.trim() === "Edit team")?.getAttribute("href") ?? "",
      simulationHref: [...(card?.querySelectorAll("a") ?? [])].find((link) => link.textContent?.trim() === "Simulate")?.getAttribute("href") ?? ""
    };
  })()`);
  invariant(
    teamLinks.editHref && teamLinks.simulationHref,
    "Saved-team edit and simulation links were not rendered.",
  );

  await browser.navigate(teamLinks.editHref, "Edit saved team");
  await browser.setLabeledControl(
    "Team notes",
    "Edited through populated browser coverage",
    "textarea",
  );
  await browser.clickButton("Save changes");
  await browser.waitFor(
    `location.pathname.endsWith("/teams") && document.body.textContent?.includes("Edited through populated browser coverage")`,
    "saved team edit to persist",
  );

  await browser.navigate(teamLinks.simulationHref, "Browser Coverage Team");
  await browser.setLabeledControl(
    "Meta target count",
    "20",
    "select",
  );
  await browser.startPulseAndClick("Run exact team matrix");
  const simulationText = await browser.waitFor<string>(
    `(() => {
      const banner = [...document.querySelectorAll(".diagnostics-banner")]
        .find((candidate) => candidate.textContent?.includes("Measured matrix"));
      const alert = document.querySelector('[role="alert"]');
      if (alert) throw new Error(alert.textContent ?? "Saved-team simulation failed.");
      return banner?.textContent?.replace(/\\s+/g, " ").trim() ?? null;
    })()`,
    "Top-20 saved-team matrix",
    ENGINE_TIMEOUT_MS,
  );
  invariant(await browser.evaluate(`(() => {
    const moves = window.GameMaster?.getInstance()?.data?.moves ?? [];
    const bite = moves.find((move) => move.moveId === "BITE");
    const bodySlam = moves.find((move) => move.moveId === "BODY_SLAM");
    return bite?.power === 2 && bite?.energyGain === 4 && bodySlam?.power === 65 && bodySlam?.energy === 40;
  })()`), "The simulation engine loaded outgoing-season move stats.");
  const savedTeamSimulation = await browser.finishPulse(simulationText);
  invariant(
    savedTeamSimulation.maxMainThreadGapMs <= MAX_MAIN_THREAD_GAP_MS,
    `Saved-team simulation blocked the main thread for ${savedTeamSimulation.maxMainThreadGapMs} ms.`,
  );
  console.log(
    `[browser-workflows] Top-20 saved-team matrix ${JSON.stringify(savedTeamSimulation)}`,
  );
  const teamGradeEvidence = await browser.evaluate<boolean>(`(() => {
    const scorecard = document.querySelector(".team-scorecard");
    const grades = [...(scorecard?.querySelectorAll("article > strong") ?? [])]
      .map((grade) => grade.textContent?.trim() ?? "");
    const text = document.body.textContent ?? "";
    return (
      grades.length === 4 &&
      grades.every((grade) => /^[A-F]$/.test(grade)) &&
      !grades.includes("S") &&
      text.includes("rank-weighted TeamLab score") &&
      text.includes("exact-moveset score")
    );
  })()`);
  invariant(
    teamGradeEvidence,
    "Team grades did not show rank-weighted Coverage and exact-moveset evidence.",
  );
  await visual.capture(
    browser,
    "simulation-evidence-desktop",
    1440,
    1_000,
    ".team-scorecard",
  );
  await visual.capture(
    browser,
    "simulation-evidence-mobile",
    320,
    900,
    ".team-scorecard",
  );
  await browser.setViewport(320);
  await browser.assertNoHorizontalOverflow("populated saved-team simulation");
  responsiveStates.push("saved-team simulation result");
  await browser.setViewport(1440, 1_000);
  const readableThreatEvidence = await browser.evaluate<boolean>(`(() => {
    const threatSection = [...document.querySelectorAll(".analysis-panel")]
      .find((panel) => panel.textContent?.includes("Threat evidence"));
    if (!threatSection) return false;
    const text = threatSection.textContent ?? "";
    const results = [...threatSection.querySelectorAll(".matchup-result")];
    return !text.includes("At risk") &&
      !text.includes("Team rating") &&
      results.length > 0 &&
      results.every((result) =>
        /Wins this matchup|Loses this matchup|Ties this matchup/.test(
          result.parentElement?.textContent ?? ""
        ) &&
        result.textContent?.includes("battle score")
      );
  })()`);
  invariant(
    readableThreatEvidence,
    "Threat evidence did not expose plain-language outcomes and battle scores.",
  );
  const alternativeSpritesComplete = await browser.evaluate<boolean>(`(() => {
    const cards = [...document.querySelectorAll(".alternative-card")];
    return cards.length === 0 ||
      cards.every((card) => Boolean(card.querySelector(".pokemon-sprite")));
  })()`);
  invariant(
    alternativeSpritesComplete,
    "A threat-alternative card rendered without a Pokémon sprite.",
  );
  await browser.evaluate(`(() => {
    const details = document.querySelector(".simulation-matrix");
    if (details instanceof HTMLDetailsElement) details.open = true;
    return true;
  })()`);
  await browser.waitFor(
    `document.querySelectorAll(".battle-metric").length > 0`,
    "labeled exact-battle metrics",
  );
  const legacyFastDamageNotation = await browser.evaluate<boolean>(
    `document.querySelector(".simulation-matrix")?.textContent?.includes("fast damage") ?? false`,
  );
  invariant(
    !legacyFastDamageNotation,
    "Exact battle details retained the ambiguous fast-damage slash notation.",
  );

  await browser.navigate("/recommend", "Discover your best teams");
  await browser.clickButton("Continue to experiment");
  invariant(await browser.evaluate(`(() => {
    const label = [...document.querySelectorAll('label')].find(item => item.textContent?.includes('Results'));
    return label?.querySelector('select')?.value === '5' && !!label?.querySelector('option[value="10"]');
  })()`), "Recommendations should default to five and offer ten results.");
  const rankedPartnerSetting = await browser.evaluate<boolean>(`(() => {
    const label = [...document.querySelectorAll("label")].find((candidate) =>
      candidate.textContent?.includes("Include ranked Pokémon not in my inventory")
    );
    return label?.querySelector('input[type="checkbox"]') instanceof HTMLInputElement;
  })()`);
  invariant(
    rankedPartnerSetting,
    "Recommendation settings did not expose the ranked teammate scope.",
  );
  await browser.setLabeledControl("Results", "5", "select");
  await browser.setLabeledControl("Meta targets", "48", "select");
  await browser.startPulseAndClick("Generate recommendations");
  await browser.waitFor(
    `[...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Cancel after current finalist" && !button.disabled)`,
    "recommendation cancellation control",
  );
  await browser.clickButton("Cancel after current finalist");
  const cancellationText = await browser.waitFor<string>(
    `(() => {
      const progress = document.querySelector(".recommendation-progress");
      return progress?.textContent?.includes("Run cancelled")
        ? progress.textContent.replace(/\\s+/g, " ").trim()
        : null;
    })()`,
    "cooperative recommendation cancellation",
    ENGINE_TIMEOUT_MS,
  );
  const recommendationCancellation =
    await browser.finishPulse(cancellationText);
  invariant(
    recommendationCancellation.maxMainThreadGapMs <=
      MAX_MAIN_THREAD_GAP_MS,
    `Large-scope recommendation blocked the main thread for ${recommendationCancellation.maxMainThreadGapMs} ms.`,
  );
  console.log(
    `[browser-workflows] cancelled a Top-48 recommendation ${JSON.stringify(recommendationCancellation)}`,
  );
  await browser.setLabeledControl("Results", "3", "select");
  await browser.setLabeledControl("Meta targets", "5", "select");
  await browser.waitFor(
    `[...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Generate recommendations" && !button.disabled)`,
    "recommendation form to become reusable after cancellation",
  );
  await browser.startPulseAndClick("Generate recommendations");
  const recommendationText = await browser.waitFor<string>(
    `(() => {
      const banner = [...document.querySelectorAll(".diagnostics-banner")]
        .find((candidate) => candidate.textContent?.includes("Exact recommendation result"));
      const alert = document.querySelector('[role="alert"]');
      if (alert) throw new Error(alert.textContent ?? "Recommendation workflow failed.");
      return banner?.textContent?.replace(/\\s+/g, " ").trim() ?? null;
    })()`,
    "default exact recommendation result",
    ENGINE_TIMEOUT_MS,
  );
  const recommendation = await browser.finishPulse(recommendationText);
  invariant(
    recommendation.maxMainThreadGapMs <= MAX_MAIN_THREAD_GAP_MS,
    `Recommendation simulation blocked the main thread for ${recommendation.maxMainThreadGapMs} ms.`,
  );
  console.log(
    `[browser-workflows] default recommendation ${JSON.stringify(recommendation)}`,
  );
  const selectedRecommendations = await browser.evaluate<number>(
    `document.querySelectorAll(".recommendation-result").length`,
  );
  invariant(
    selectedRecommendations > 0,
    "Recommendation workflow returned no selectable teams.",
  );
  await visual.capture(
    browser,
    "recommendation-result-desktop",
    1440,
    1_000,
    ".recommendation-result",
  );
  await visual.capture(
    browser,
    "recommendation-result-mobile",
    320,
    900,
    ".recommendation-result",
  );
  await browser.setViewport(320);
  await browser.assertNoHorizontalOverflow("populated recommendation result");
  responsiveStates.push("recommendation result");
  await browser.setViewport(1440, 1_000);
  await browser.clickButton("Save this team");
  await browser.waitFor(
    `[...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Saved to teams")`,
    "recommended team save",
  );

  await browser.navigate("/recommend", "Discover your best teams");
  invariant(await browser.evaluate<boolean>(`(() => {
    const label = [...document.querySelectorAll("label")].find((candidate) =>
      candidate.querySelector("strong")?.textContent?.trim() === "Build from my full inventory"
    );
    const control = label?.querySelector('input[type="checkbox"]');
    if (!(control instanceof HTMLInputElement)) return false;
    control.click();
    return control.checked;
  })()`), "Could not enable full inventory recommendations.");
  invariant(await browser.evaluate<boolean>(
    `!document.querySelector(".recommendation-anchor-grid")`,
  ), "Full inventory mode still exposed anchor selection.");
  await browser.clickButton("Continue to experiment");
  invariant(await browser.evaluate<boolean>(
    `![...document.querySelectorAll("label")].some((label) => label.textContent?.includes("Include ranked Pokémon not in my inventory"))`,
  ), "Full inventory mode exposed ranked teammates.");
  await browser.setLabeledControl("Results", "1", "select");
  await browser.setLabeledControl("Meta targets", "5", "select");
  await browser.clickButton("Generate recommendations");
  await browser.waitFor(
    `document.querySelectorAll(".recommendation-result").length > 0`,
    "full inventory recommendation result",
    ENGINE_TIMEOUT_MS,
  );
  invariant(await browser.evaluate<boolean>(
    `document.querySelector(".recommendation-summary")?.textContent?.includes("Eligible owned builds") ?? false`,
  ), "Full inventory recommendation did not use owned builds.");

  await browser.navigate("/inventory/backup", "Backup and restore");
  await browser.waitFor(
    `!document.querySelector(".storage-protection-section [role=status]")
      ?.textContent?.includes("Checking")`,
    "browser storage protection status",
  );
  const storageProtection = await browser.evaluate<{
    readonly buttonLabel: string;
    readonly status: string;
  }>(`(() => {
    const section = document.querySelector(".storage-protection-section");
    return {
      buttonLabel: section?.querySelector("button")?.textContent?.trim() ?? "",
      status: section?.querySelector('[role="status"]')?.textContent?.trim() ?? ""
    };
  })()`);
  invariant(
    ["Protect browser storage", "Storage protected"].includes(
      storageProtection.buttonLabel,
    ) && storageProtection.status.length > 0,
    `Local storage protection controls were incomplete: ${JSON.stringify(storageProtection)}.`,
  );
  if (storageProtection.buttonLabel === "Protect browser storage") {
    await browser.clickButton("Protect browser storage");
    await browser.waitFor(
      `!document.querySelector(".storage-protection-section [role=status]")
        ?.textContent?.includes("Requesting")`,
      "browser storage protection result",
    );
  }
  const persistedCounts = await browser.evaluate<{
    readonly inventory: number;
    readonly teams: number;
  }>(`(() => {
    const exportText = document.querySelector(".backup-section")?.textContent ?? "";
    const inventory = Number(exportText.match(/contains (\\d+) inventory/)?.[1] ?? -1);
    const teams = Number(exportText.match(/and (\\d+) saved/)?.[1] ?? -1);
    return { inventory, teams };
  })()`);
  invariant(
    persistedCounts.inventory === INVENTORY_SPECIES.length &&
      persistedCounts.teams === 2,
    `Expected ${INVENTORY_SPECIES.length} inventory records and 2 teams before backup.`,
  );

  await client.call("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: downloadDirectory,
    eventsEnabled: true,
  });
  await browser.clickButton("Download JSON backup");
  const backupPath = await waitForDownload(downloadDirectory);
  const backupContents = await readFile(backupPath, "utf8");
  const backup = JSON.parse(backupContents) as {
    readonly inventory?: readonly unknown[];
    readonly savedTeams?: readonly unknown[];
  };
  invariant(
    backup.inventory?.length === INVENTORY_SPECIES.length &&
      backup.savedTeams?.length === 2,
    "Downloaded backup did not contain the complete browser fixture.",
  );
  console.log(
    `[browser-workflows] downloaded ${Buffer.byteLength(backupContents)} byte full-data backup`,
  );

  await browser.clickButton("Reset all data");
  await browser.waitFor(
    `document.querySelector('[role="alertdialog"]')?.textContent?.includes("Reset all TeamLab data?")`,
    "reset confirmation",
  );
  await browser.setViewport(320);
  await browser.assertNoHorizontalOverflow("populated reset confirmation");
  responsiveStates.push("reset confirmation");
  await browser.setViewport(1440, 1_000);
  await browser.setLabeledControl(
    "Type RESET to continue",
    "RESET",
    "input",
  );
  await browser.clickButton(
    "Reset all data",
    ".destructive-confirmation button",
  );
  await browser.waitFor(
    `[...document.querySelectorAll('[role="status"]')].some((status) =>
      status.textContent?.includes("TeamLab reset complete")
    )`,
    "atomic local-data reset",
  );

  await setFileInput(client, backupPath);
  await browser.waitFor(
    `document.querySelector(".backup-inspection--valid strong")?.textContent?.includes("is valid")`,
    "downloaded backup inspection",
  );
  await browser.clickButton("Restore TeamLab data");
  const restoreStatus = await browser.waitFor<string>(
    `(() => {
      const status = [...document.querySelectorAll('[role="status"]')]
        .find((candidate) => candidate.textContent?.includes("Restore complete"));
      return status?.textContent?.includes("Restore complete")
        ? status.textContent.replace(/\\s+/g, " ").trim()
        : null;
    })()`,
    "full-data restore",
  );
  const restoredInventoryRecords = Number(
    restoreStatus.match(/Inventory:.*?(\d+) total/)?.[1] ?? -1,
  );
  const restoredSavedTeams = Number(
    restoreStatus.match(/Saved teams:.*?(\d+) total/)?.[1] ?? -1,
  );
  invariant(
    restoredInventoryRecords === INVENTORY_SPECIES.length &&
      restoredSavedTeams === 2,
    `Restore returned ${restoredInventoryRecords} inventory records and ${restoredSavedTeams} teams.`,
  );

  await browser.navigate("/inventory", "Your inventory");
  await browser.waitFor(
    `document.querySelectorAll(".inventory-card").length === ${INVENTORY_SPECIES.length}`,
    "restored inventory dashboard",
  );

  await browser.navigate("/inventory/bulk-add", "Bulk add Pokémon");
  await browser.setViewport(320, 900);
  await browser.setLabeledControl(
    "Pokémon names or PvPoke IDs",
    "sh",
    "textarea",
  );
  await browser.waitFor(
    `document.querySelectorAll(".bulk-add-suggestions [role=option]").length === 8`,
    "scrollable bulk-add suggestions",
  );
  await browser.evaluate(`(() => {
    const input = document.querySelector("#bulk-pokemon-list");
    if (!(input instanceof HTMLTextAreaElement)) return;
    input.focus();
    for (let index = 0; index < 7; index += 1) {
      input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true
      }));
    }
  })()`);
  await browser.waitFor(
    `document.querySelector('[data-suggestion-index="7"]')?.getAttribute("aria-selected") === "true"`,
    "last bulk-add keyboard suggestion",
  );
  const bulkSuggestionScroll = await browser.evaluate<{
    readonly activeVisible: boolean;
    readonly inputFocused: boolean;
    readonly pageScrollX: number;
    readonly suggestionScrollTop: number;
  }>(`(() => {
    const list = document.querySelector(".bulk-add-suggestions");
    const active = document.querySelector('[aria-selected="true"]');
    const listBounds = list?.getBoundingClientRect();
    const activeBounds = active?.getBoundingClientRect();
    return {
      activeVisible: Boolean(
        listBounds && activeBounds &&
        activeBounds.top >= listBounds.top - 1 &&
        activeBounds.bottom <= listBounds.bottom + 1
      ),
      inputFocused: document.activeElement?.id === "bulk-pokemon-list",
      pageScrollX: window.scrollX,
      suggestionScrollTop: list?.scrollTop ?? 0
    };
  })()`);
  invariant(
    bulkSuggestionScroll.activeVisible &&
      bulkSuggestionScroll.inputFocused &&
      bulkSuggestionScroll.pageScrollX === 0 &&
      bulkSuggestionScroll.suggestionScrollTop > 0,
    `Bulk autocomplete did not scroll internally while retaining input focus: ${JSON.stringify(bulkSuggestionScroll)}.`,
  );
  await browser.setLabeledControl(
    "Pokémon names or PvPoke IDs",
    "zacian_hero",
    "textarea",
  );
  await browser.waitFor(
    `Boolean(document.querySelector('.bulk-add-suggestions [data-species-id="zacian_hero"]'))`,
    "bulk-add Zacian form suggestions",
  );
  await browser.evaluate(`document.querySelector("#bulk-pokemon-list")?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
  )`);
  await browser.waitFor(
    `document.querySelector("#bulk-pokemon-list")?.value === "Zacian (Hero)\\n" &&
      document.querySelector(".bulk-add-preview h2")?.textContent?.trim() === "1 ready to add"`,
    "bulk-add autocomplete completion",
  );
  await browser.setLabeledControl(
    "Pokémon names or PvPoke IDs",
    "zacian",
    "textarea",
  );
  await browser.waitFor(
    `Boolean(document.querySelector('.bulk-add-suggestions [data-species-id="zacian_hero"]'))`,
    "touch-selectable bulk-add suggestion",
  );
  await browser.evaluate(`(() => {
    const input = document.querySelector("#bulk-pokemon-list");
    const option = document.querySelector(
      '.bulk-add-suggestions [data-species-id="zacian_hero"]'
    );
    if (!(input instanceof HTMLTextAreaElement) || !(option instanceof HTMLButtonElement)) return;
    input.focus();
    option.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true
    }));
  })()`);
  await browser.waitFor(
    `document.querySelector("#bulk-pokemon-list")?.value === "Zacian (Hero)\\n" &&
      document.activeElement?.id === "bulk-pokemon-list"`,
    "touch-selected bulk-add suggestion with restored input focus",
  );
  const bulkCombobox = await browser.evaluate<boolean>(`(() => {
    const input = document.querySelector("#bulk-pokemon-list");
    return input?.getAttribute("role") === "combobox" &&
      input?.getAttribute("aria-haspopup") === "listbox" &&
      input?.getAttribute("aria-controls") === "bulk-pokemon-suggestions";
  })()`);
  invariant(bulkCombobox, "Bulk autocomplete did not expose combobox semantics.");

  await browser.setLabeledControl(
    "Pokémon names or PvPoke IDs",
    Array.from({ length: 13 }, () => "Azumarill").join("\n"),
    "textarea",
  );
  await browser.waitFor(
    `document.querySelector(".bulk-add-preview h2")?.textContent?.trim() ===
      "13 ready to add"`,
    "thirteen-entry bulk-add preview",
  );
  const collapsedBulkPreview = await browser.evaluate<{
    readonly matchRows: number;
    readonly toggleLabel: string;
  }>(`(() => ({
    matchRows: document.querySelectorAll(".bulk-add-matches li").length,
    toggleLabel: document.querySelector(".bulk-add-preview-toggle")
      ?.textContent?.trim() ?? ""
  }))()`);
  invariant(
    collapsedBulkPreview.matchRows === 12 &&
      collapsedBulkPreview.toggleLabel === "Show all 13 matches",
    `Bulk preview was not compact by default: ${JSON.stringify(collapsedBulkPreview)}.`,
  );
  await browser.clickButton("Show all 13 matches");
  await browser.waitFor(
    `document.querySelectorAll(".bulk-add-matches li").length === 13`,
    "expanded bulk-add preview",
  );

  await browser.setLabeledControl(
    "Pokémon names or PvPoke IDs",
    "Azumarill\nMissingno",
    "textarea",
  );
  await browser.clickButton("Add 1 Pokémon");
  await browser.waitFor(
    `document.querySelector("#bulk-pokemon-list")?.value === "Missingno" &&
      [...document.querySelectorAll('[role="status"]')].some((status) =>
        status.textContent?.includes("1 entry remains")
      )`,
    "lossless partial bulk-add save",
    PERSISTENCE_TIMEOUT_MS,
  );

  const diagnosticsMobileRoute =
    buildTarget === "production"
      ? ([
          "/diagnostics/simulation",
          "Page not found",
          "h2",
        ] as const)
      : ([
          "/diagnostics/simulation",
          "PvPoke engine diagnostics",
        ] as const);
  const mobileRoutes = [
    ["/", "Pokémon GO PvP Team Builder for Your Own Roster"],
    ["/catalog", "Rankings"],
    ["/team-builder", "Pokémon GO PvP Team Builder"],
    ["/inventory", "Your inventory"],
    ["/inventory/new", "Add Pokémon"],
    ["/inventory/bulk-add", "Bulk add Pokémon"],
    ["/inventory/backup", "Backup and restore"],
    [firstRecord.analyzeHref, firstRecord.speciesName],
    [firstRecord.editHref, "Edit Pokémon"],
    ["/teams", "Saved teams"],
    ["/teams/new", "Create saved team"],
    [teamLinks.editHref, "Edit saved team"],
    diagnosticsMobileRoute,
    [teamLinks.simulationHref, "Browser Coverage Team"],
    ["/recommend", "Discover your best teams"],
    ["/releases", "Release notes"],
    ["/route-that-does-not-exist", "Page not found", "h2"],
  ] as const;
  const mobileAuditWidths = [320, 430, 540, 680] as const;
  const mobileAuditIssues: string[] = [];

  for (const [pathname, heading, headingSelector = "h1"] of mobileRoutes) {
    for (const width of mobileAuditWidths) {
      const audit = await auditMobilePage(
        browser,
        pathname,
        heading,
        width,
        headingSelector,
      );
      const issues = [
        ...audit.clippedElements.map((item) => `clipped: ${item}`),
        ...audit.undersizedControls.map((item) => `undersized: ${item}`),
        ...audit.uncontainedOverflow.map((item) => `overflow: ${item}`),
      ];
      if (issues.length > 0) {
        mobileAuditIssues.push(
          `${pathname} at ${width}px: ${issues.join("; ")}`,
        );
      }
    }
  }

  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  await browser.setViewport(320, 900);
  await browser.clickButton("More", ".mobile-tabbar button");
  const mobileMenuAudit = await browser.evaluate<{
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly viewportHeight: number;
    readonly viewportWidth: number;
  }>(`(() => {
    const menu = document.querySelector(".mobile-menu--open");
    const bounds = menu?.getBoundingClientRect();
    return {
      bottom: bounds?.bottom ?? -1,
      left: bounds?.left ?? -1,
      right: bounds?.right ?? -1,
      top: bounds?.top ?? -1,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth
    };
  })()`);
  if (
    mobileMenuAudit.left < 0 ||
    mobileMenuAudit.right > mobileMenuAudit.viewportWidth ||
    mobileMenuAudit.top < 0 ||
    mobileMenuAudit.bottom > mobileMenuAudit.viewportHeight
  ) {
    mobileAuditIssues.push(
      `mobile More menu escaped the viewport: ${JSON.stringify(mobileMenuAudit)}`,
    );
  }
  invariant(
    mobileAuditIssues.length === 0,
    `Mobile route audit found issues:\n${mobileAuditIssues.join("\n")}`,
  );

  await runReleaseNotesWorkflow(browser, visual);

  await browser.setLabeledControl("Battle league", "ultra-league", "select");
  await browser.waitFor(`document.querySelector("#current-format-title")?.textContent?.trim() === "Open Ultra League"`, "Ultra League data");
  await browser.navigate("/inventory", "Your inventory");
  invariant(await browser.evaluate(`document.querySelectorAll(".inventory-card").length === 0`), "Great League records leaked into Ultra League.");
  await createInventory(browser, ["feraligatr", "giratina_altered", "registeel"]);
  await browser.navigate("/teams/new", "Create saved team");
  await browser.setLabeledControl("Team name", "Ultra Browser Team", "input");
  await browser.clickButton("Save team");
  await browser.waitFor(`document.querySelector(".team-card h2")?.textContent === "Ultra Browser Team"`, "Ultra League team persistence");
  invariant(await browser.evaluate(`document.querySelector(".team-card .context-badge")?.textContent?.trim() === "Ultra League"`), "Ultra League team badge is incorrect.");
  const ultraSimulationHref = await browser.evaluate<string>(`[...document.querySelectorAll(".team-card a")].find((link) => link.textContent?.trim() === "Simulate")?.getAttribute("href")`);
  await browser.navigate(ultraSimulationHref, "Ultra Browser Team");
  await browser.setLabeledControl("Meta target count", "5", "select");
  await browser.clickButton("Run exact team matrix");
  await browser.waitFor(`(() => {
    const alert = document.querySelector('[role="alert"]');
    if (alert) throw new Error(alert.textContent);
    return document.querySelector(".team-scorecard")?.textContent?.includes("35,000");
  })()`, "Ultra League exact matrix and bulk goal", ENGINE_TIMEOUT_MS);
  await browser.navigate("/catalog", "Rankings");
  invariant(await browser.evaluate(`localStorage.getItem("team-lab-league") === "ultra-league" && document.body.textContent?.includes("Ultra League")`), "League selection did not survive reload.");
  await browser.setViewport(320);
  await browser.assertNoHorizontalOverflow("Ultra League rankings");
  await browser.evaluate(`document.querySelector('[aria-label="Open navigation menu"]')?.click()`);
  await browser.setLabeledControl("Battle league", "great-league", "select", 1);
  await browser.navigate("/inventory", "Your inventory");
  invariant(await browser.evaluate(`document.querySelectorAll(".inventory-card").length === ${INVENTORY_SPECIES.length + BULK_WORKFLOW_ADDED_RECORDS}`), "Great League inventory did not survive switching leagues.");
  console.log("[browser-workflows] Ultra League creation, simulation, persistence, and mobile switching passed");

  await browser.setViewport(1440, 1_000);
  await browser.setLabeledControl("Battle league", "master-league", "select");
  await browser.waitFor(
    `window.location.pathname === "/inventory" &&
      document.querySelector(".page-header .eyebrow")?.textContent?.includes("Master League") === true`,
    "Master League inventory data",
  );
  invariant(await browser.evaluate(`document.querySelectorAll(".inventory-card").length === 0`), "Great League records leaked into Master League.");
  await createInventory(browser, ["dragonite", "giratina_altered", "mewtwo"]);
  await browser.navigate("/teams/new", "Create saved team");
  await browser.setLabeledControl("Team name", "Master Browser Team", "input");
  await browser.clickButton("Save team");
  await browser.waitFor(`document.querySelector(".team-card h2")?.textContent === "Master Browser Team"`, "Master League team persistence");
  invariant(await browser.evaluate(`document.querySelector(".team-card .context-badge")?.textContent?.trim() === "Master League"`), "Master League team badge is incorrect.");
  const masterSimulationHref = await browser.evaluate<string>(`[...document.querySelectorAll(".team-card a")].find((link) => link.textContent?.trim() === "Simulate")?.getAttribute("href")`);
  await browser.navigate(masterSimulationHref, "Master Browser Team");
  await browser.setLabeledControl("Meta target count", "5", "select");
  await browser.clickButton("Run exact team matrix");
  await browser.waitFor(`(() => {
    const alert = document.querySelector('[role="alert"]');
    if (alert) throw new Error(alert.textContent);
    return document.querySelector(".team-scorecard")?.textContent?.includes("35,000");
  })()`, "Master League exact matrix and bulk goal", ENGINE_TIMEOUT_MS);
  await browser.navigate("/recommend", "Discover your best teams");
  await browser.clickButton("Continue to experiment");
  await browser.setLabeledControl("Results", "1", "select");
  await browser.setLabeledControl("Meta targets", "5", "select");
  await browser.clickButton("Generate recommendations");
  await browser.waitFor(`(() => {
    const alert = document.querySelector('[role="alert"]');
    if (alert) throw new Error(alert.textContent);
    return document.querySelectorAll(".recommendation-result").length > 0;
  })()`, "Master League exact recommendations", ENGINE_TIMEOUT_MS);
  await browser.navigate("/catalog", "Rankings");
  invariant(await browser.evaluate(`localStorage.getItem("team-lab-league") === "master-league" && document.body.textContent?.includes("Master League")`), "League selection did not survive reload.");
  await browser.setViewport(320);
  await browser.assertNoHorizontalOverflow("Master League rankings");
  await browser.evaluate(`document.querySelector('[aria-label="Open navigation menu"]')?.click()`);
  await browser.setLabeledControl("Battle league", "great-league", "select", 1);
  await browser.navigate("/inventory", "Your inventory");
  invariant(await browser.evaluate(`document.querySelectorAll(".inventory-card").length === ${INVENTORY_SPECIES.length + BULK_WORKFLOW_ADDED_RECORDS}`), "Great League inventory did not survive switching leagues.");
  console.log("[browser-workflows] Master League creation, simulation, persistence, and mobile switching passed");

  await browser.setViewport(1440, 1_000);
  await browser.evaluate(`document.querySelector('.app-rail .league-selector__mega input').click()`);
  invariant(await browser.evaluate(`localStorage.getItem('team-lab-league') === 'mega-great-league'`), "Mega League toggle did not update the active format.");
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  await browser.waitFor(`document.querySelector('#current-format-title')?.textContent === 'Mega Great League' && document.querySelector('.dashboard-meta-watch')?.textContent?.includes('Sableye')`, "Mega Great League dashboard and rankings");
  await browser.navigate("/inventory", "Your inventory");
  invariant(await browser.evaluate(`document.querySelectorAll('.inventory-card').length === ${INVENTORY_SPECIES.length + BULK_WORKFLOW_ADDED_RECORDS}`), "Shared Great League inventory is missing from Mega Great League.");
  await browser.navigate("/teams/new", "Create saved team");
  await browser.setLabeledControl("Team name", "Mega Browser Team", "input");
  await browser.clickButton("Save team");
  await browser.waitFor(`document.querySelector('.team-card h2')?.textContent === 'Mega Browser Team'`, "Mega Great League team persistence");
  const megaSimulationHref = await browser.evaluate<string>(`[...document.querySelectorAll('.team-card a')].find(link => link.textContent?.trim() === 'Simulate')?.getAttribute('href')`);
  await browser.navigate(megaSimulationHref, "Mega Browser Team");
  invariant(await browser.evaluate(`(() => {
    const select = [...document.querySelectorAll('label')].find(item => item.textContent?.includes('Meta target count'))?.querySelector('select');
    return !!select?.querySelector('option[value="100"]') && !!select?.querySelector('option[value="250"]');
  })()`), "The wider ranked target options are missing.");
  await browser.setLabeledControl("Meta target count", "250", "select");
  await browser.clickButton("Run exact team matrix");
  await browser.waitFor(`(() => {
    const alert = document.querySelector('[role="alert"]');
    if (alert) throw new Error(alert.textContent);
    return document.querySelector('.diagnostics-banner')?.textContent?.includes('250 of 1221');
  })()`, "Mega Great League Top-250 team matrix", ENGINE_TIMEOUT_MS);
  await browser.navigate("/recommend", "Discover your best teams");
  await browser.clickButton("Continue to experiment");
  await browser.setLabeledControl("Results", "10", "select");
  await browser.setLabeledControl("Meta targets", "5", "select");
  await browser.evaluate(`document.querySelector('.recommendation-partner-scope input').click()`);
  await browser.clickButton("Generate recommendations");
  await browser.waitFor(`(() => {
    const alert = document.querySelector('[role="alert"]');
    if (alert) throw new Error(alert.textContent);
    return document.querySelector('.diagnostics-banner')?.textContent?.includes('10 of 10 requested teams');
  })()`, "ten-result Mega League recommendations", ENGINE_TIMEOUT_MS);
  await browser.evaluate(`document.querySelector('.app-rail .league-selector__mega input').click()`);
  await browser.navigate('/inventory/new', 'Add Pokémon');
  await browser.setLabeledControl('Species, form, and Shadow state', 'greninja', 'input', 0, false);
  await browser.waitFor(`document.querySelector('[data-selected-species-id="greninja"]') && !document.querySelector('.level-result .invalid-value')`, 'owned Greninja build');
  await browser.setLabeledCheckbox('Mega evolve this Pokémon in Mega leagues', true);
  await browser.clickButton('Continue');
  await browser.clickButton('Continue');
  await browser.clickButton('Add to inventory');
  await browser.waitFor(`location.pathname.endsWith('/inventory') && [...document.querySelectorAll('.inventory-card h2')].some(item => item.textContent === 'Greninja')`, 'normal Great League Greninja');
  invariant(await browser.evaluate(`[...document.querySelectorAll('.inventory-card')].some(card => card.querySelector('h2')?.textContent === 'Greninja' && card.textContent?.includes('Mega enabled: Greninja (Mega)'))`), 'Greninja Mega choice was not saved.');
  await browser.evaluate(`document.querySelector('.app-rail .league-selector__mega input').click()`);
  await browser.setLabeledControl("Battle league", "ultra-league", "select");
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  await browser.waitFor(`document.querySelector('#current-format-title')?.textContent === 'Mega Ultra League'`, "Mega Ultra League dashboard");
  await browser.navigate('/inventory', 'Your inventory');
  await browser.waitFor(`[...document.querySelectorAll('.inventory-card h2')].some(item => item.textContent === 'Greninja (Mega)')`, 'shared Mega Ultra Greninja');
  await browser.setLabeledControl('League eligibility', 'all', 'select');
  invariant(await browser.evaluate(`document.querySelectorAll('.inventory-card').length === ${INVENTORY_SPECIES.length + BULK_WORKFLOW_ADDED_RECORDS + 3 + 3 + 1}`), 'All-owned inventory filter did not expose shared records.');
  await browser.setLabeledControl("Battle league", "master-league", "select");
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  await browser.waitFor(`document.querySelector('#current-format-title')?.textContent === 'Mega Master League' && document.querySelector('.dashboard-meta-watch')?.textContent?.includes('Kyogre')`, "Mega Master League dashboard and rankings");
  await browser.navigate("/battle", "One matchup. Every turn.");
  await browser.waitFor(`document.querySelectorAll('.duel-build').length === 2`, "Mega Master League duel editors");
  await browser.setLabeledControl('Pokémon 1 / form', 'mewtwo_mega_y', 'input', 0, false);
  await browser.setLabeledControl('Pokémon 2 / form', 'kyogre_primal', 'input', 0, false);
  await browser.waitFor(`Boolean(document.querySelector('[data-selected-species-id="mewtwo_mega_y"]') && document.querySelector('[data-selected-species-id="kyogre_primal"]'))`, "Mega Master League contenders");
  await browser.clickButton('Simulate matchup');
  await browser.waitFor(`document.querySelector('.duel-replay') !== null`, "Mega Master League battle", ENGINE_TIMEOUT_MS);
  await browser.evaluate(`document.querySelector('.app-rail .league-selector__mega input').click()`);
  await browser.setLabeledControl("Battle league", "great-league", "select");
  await browser.navigate("/inventory", "Your inventory");
  invariant(await browser.evaluate(`document.querySelectorAll('.inventory-card').length === ${INVENTORY_SPECIES.length + BULK_WORKFLOW_ADDED_RECORDS + 1}`), "Open Great League inventory was lost after Mega League switching.");
  console.log("[browser-workflows] Mega Great, Ultra, and Master formats, Top-250 matrix, ten-result recommendations, and Mega battle passed");

  return {
    buildTarget,
    releaseId,
    inventoryRecordsCreated: INVENTORY_SPECIES.length,
    savedTeamsBeforeBackup: persistedCounts.teams,
    backupBytes: Buffer.byteLength(backupContents),
    savedTeamSimulation,
    recommendationCancellation,
    recommendation,
    populatedResponsiveStates: responsiveStates,
    restoredInventoryRecords,
    restoredSavedTeams,
  };
}

async function runRosterUpdateWorkflow(browser: BrowserWorkflow, visual: VisualRegression): Promise<void> {
  // Each run uses a temporary browser profile. Seed an outgoing data version to
  // exercise an upgrade without changing any real user's local inventory.
  await browser.setViewport(1440, 1000);
  await browser.navigate("/inventory", "Your inventory");
  await browser.evaluate(`new Promise((resolve, reject) => {
    const request = indexedDB.open('team-lab');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction(['inventory', 'savedTeams', 'recommendationHistory'], 'readwrite');
      for (const name of ['inventory', 'savedTeams', 'recommendationHistory']) transaction.objectStore(name).clear();
      transaction.oncomplete = () => { database.close(); localStorage.removeItem('team-lab-reviewed-updates'); resolve(true); };
      transaction.onerror = () => { database.close(); reject(transaction.error); };
    };
  })`);
  await createInventory(browser, ["minior_core", "altaria", "whiscash"]);
  await browser.navigate("/teams/new", "Create saved team");
  await browser.setLabeledControl("Team name", "Update Review Team", "input");
  await browser.clickButton("Save team");
  await browser.waitFor(`document.querySelector('.team-card h2')?.textContent === 'Update Review Team'`, "update review team");
  const seed = await browser.evaluate<{ teamId: string; recordId: string; moves: string }>(`new Promise((resolve, reject) => {
    const request = indexedDB.open('team-lab');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction(['inventory', 'savedTeams'], 'readwrite');
      let result;
      const inventoryRequest = transaction.objectStore('inventory').getAll();
      inventoryRequest.onsuccess = () => {
        const record = inventoryRequest.result.find(item => item.speciesId === 'whiscash');
        record.sourceDataVersion = '2026-12-09 22:25:38';
        transaction.objectStore('inventory').put(record);
        result = { recordId: record.inventoryId, moves: JSON.stringify(record.currentBuild.moveset) };
      };
      const teamRequest = transaction.objectStore('savedTeams').getAll();
      teamRequest.onsuccess = () => {
        const team = teamRequest.result.find(item => item.name === 'Update Review Team');
        team.lastAnalyzedDataVersion = '2026-12-09 22:25:38';
        transaction.objectStore('savedTeams').put(team);
        result = { ...result, teamId: team.teamId };
      };
      transaction.oncomplete = () => { database.close(); resolve(result); };
      transaction.onerror = () => { database.close(); reject(transaction.error); };
    };
  })`);
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  await browser.waitFor(`document.querySelector('.roster-update-notice a')?.textContent === 'Review roster updates'`, "roster update reminder");
  await browser.navigate("/updates", "What changed for my roster?");
  await browser.waitFor(`[...document.querySelectorAll('.roster-review-card h3')].some(h => h.textContent === 'Update Review Team')`, "stale team in roster review");
  invariant(await browser.evaluate(`document.querySelector('.roster-review-summary')?.textContent?.includes('2026-12-13') && document.querySelector('.roster-review-summary')?.textContent?.includes('2026-12-09')`), "The comparison scope dates are missing.");
  await visual.capture(browser, "roster-updates-desktop", 1440, 1000);
  await browser.setViewport(320, 900);
  await browser.assertNoHorizontalOverflow("roster update review");
  await visual.capture(browser, "roster-updates-mobile", 320, 900);
  await browser.setViewport(1440, 1000);
  await browser.navigate(`/teams/${seed.teamId}/simulation`, "Update Review Team");
  await browser.setLabeledControl("Meta target count", "5", "select");
  await browser.clickButton("Run exact team matrix");
  await browser.waitFor(`document.querySelector('.team-scorecard') !== null`, "refreshed team analysis", ENGINE_TIMEOUT_MS);
  // The scorecard renders before recordAnalysis commits its IndexedDB write.
  // A full navigation here can interrupt that write on slower CI runners.
  await browser.waitFor(`Array.from(document.querySelectorAll('button')).some(button => button.textContent?.trim() === 'Run exact team matrix' && !button.disabled)`, "completed analysis freshness save", PERSISTENCE_TIMEOUT_MS);
  const analysisStamp = await browser.evaluate<{ dataVersion?: string; upstreamCommit?: string }>(`new Promise((resolve, reject) => {
    const request = indexedDB.open('team-lab');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('savedTeams', 'readonly');
      const lookup = transaction.objectStore('savedTeams').get(${JSON.stringify(seed.teamId)});
      lookup.onsuccess = () => resolve({ dataVersion: lookup.result?.lastAnalyzedDataVersion, upstreamCommit: lookup.result?.lastAnalyzedUpstreamCommit });
      transaction.oncomplete = () => database.close();
      transaction.onerror = () => { database.close(); reject(transaction.error); };
    };
  })`);
  invariant(Boolean(analysisStamp.dataVersion && analysisStamp.dataVersion !== '2026-12-09 22:25:38' && analysisStamp.upstreamCommit), `Analysis freshness was not persisted: ${JSON.stringify(analysisStamp)}; page: ${await browser.evaluate<string>(`document.querySelector('.analysis-notice')?.textContent ?? ''`)}`);
  await browser.navigate("/updates", "What changed for my roster?");
  await browser.waitFor(`document.querySelector('.roster-review-summary') && ![...document.querySelectorAll('.roster-review-card h3')].some(h => h.textContent === 'Update Review Team')`, "persisted team analysis freshness");
  await browser.clickButton("Dismiss this update reminder");
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  invariant(await browser.evaluate(`!document.querySelector('.roster-update-notice')`), "Dismissed update reminder reappeared after navigation.");
  const moves = await browser.evaluate<string>(`new Promise((resolve, reject) => {
    const request = indexedDB.open('team-lab');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const database = request.result;
      const transaction = database.transaction('inventory', 'readwrite');
      const lookup = transaction.objectStore('inventory').get(${JSON.stringify(seed.recordId)});
      let original;
      lookup.onsuccess = () => {
        const record = lookup.result;
        original = JSON.stringify(record.currentBuild.moveset);
        transaction.objectStore('inventory').put({ ...record, inventoryId: crypto.randomUUID(), speciesId: 'retired_species', megaSpeciesId: undefined });
      };
      transaction.oncomplete = () => { database.close(); resolve(original); };
      transaction.onerror = () => { database.close(); reject(transaction.error); };
    };
  })`);
  invariant(moves === seed.moves, "Reviewing updates modified the owned moveset.");
  await browser.navigate("/updates", "What changed for my roster?");
  await browser.waitFor(`document.querySelector('.roster-review-list')?.textContent?.includes('retired_species') && [...document.querySelectorAll('.roster-review-card a')].some(a => a.textContent === 'Repair build')`, "removed species repair action after dismissal");
  console.log("[browser-workflows] Roster update reminder, comparison scope, team freshness, repair actions, dismissal persistence, and mobile layout passed");
}

async function runDuelWorkflow(browser: BrowserWorkflow, buildTarget: BrowserTestTarget): Promise<void> {
  await browser.setViewport(1440, 1000);
  await browser.navigate("/battle", "One matchup. Every turn.");
  await browser.waitFor(`document.querySelectorAll('.duel-build').length === 2`, "duel editors");
  invariant(await browser.evaluate(`Array.from(document.querySelectorAll('.duel-build input[role="combobox"]')).every(input => !input.value && !input.dataset.selectedSpeciesId) && document.querySelector('.duel-launch button').disabled`), 'Duel must start empty and cannot simulate without both contenders.');
  invariant(await browser.evaluate(`Array.from(document.querySelectorAll('.app-nav[aria-label="Primary"] .app-nav__link span')).map(node => node.textContent).join(',') === 'Dashboard,Inventory,Teams,Rankings,Battle,Recommend'`), 'Desktop navigation order is incorrect.');
  await browser.evaluate(`document.querySelector('.duel-build input[role="combobox"]').focus()`);
  invariant(await browser.evaluate(`document.querySelectorAll('.pokemon-combobox__option').length > 1000`), 'The full roster is not available to browse.');
  await browser.evaluate(`(() => {
    const options = document.querySelectorAll('.pokemon-combobox__option');
    const last = options[options.length - 1];
    last.scrollIntoView({ block: 'nearest' });
    last.click();
  })()`);
  invariant(await browser.evaluate(`Boolean(document.querySelector('.duel-build input[role="combobox"]').dataset.selectedSpeciesId) && document.querySelector('.duel-launch button').disabled`), 'Selecting beyond the first page failed or enabled an incomplete duel.');
  await browser.setLabeledControl('Pokémon 1 / form', 'azumarill');
  await browser.setLabeledControl('Pokémon 2 / form', 'altaria');
  await browser.clickButton("Simulate matchup");
  await browser.waitFor(`document.querySelector('.duel-replay') !== null`, "duel replay", ENGINE_TIMEOUT_MS);
  await browser.waitFor(`Number(document.querySelector('[aria-label="Battle turn"]')?.value) > 0`, "automatic duel playback");
  await browser.clickButton('Pause');
  await browser.evaluate(`document.querySelector('[aria-label="Restart replay"]').click()`);
  if (buildTarget === "development") {
  const parity = await browser.evaluate<boolean>(`(async () => {
    const { createPvpokeOneOnOneAdapter } = await import('/src/pvpoke/simulation/index.ts');
    const { createOpenGreatLeagueCharacterizationCases } = await import('/src/domain/simulation/characterization.ts');
    const adapter = createPvpokeOneOnOneAdapter('browser-test');
    const cases = [...createOpenGreatLeagueCharacterizationCases()];
    const baseline = cases[0].builds;
    cases.push({ builds: [baseline[1], baseline[1]] });
    // Keep copied IVs but use each species' actual legal CP/level. The old
    // fixtures inherited Altaria's 1497 CP even after changing species.
    cases.push({ builds: [{ ...baseline[1], speciesId: 'feraligatr_shadow', speciesName: 'Feraligatr (Shadow)', level: 19, cp: 1441, isShadow: true, fastMoveId: 'SHADOW_CLAW', chargedMoveIds: ['HYDRO_CANNON', 'ICE_BEAM'] }, baseline[0]] });
    cases.push({ builds: [{ ...baseline[1], speciesId: 'talonflame', speciesName: 'Talonflame', level: 25.5, cp: 1476, fastMoveId: 'INCINERATE', chargedMoveIds: ['FLAME_CHARGE', 'BRAVE_BIRD'] }, baseline[0]] });
    cases.push({ builds: [{ ...baseline[1], speciesId: 'minior_core', speciesName: 'Minior (Core)', level: 24.5, cp: 1496, fastMoveId: 'ROLLOUT', chargedMoveIds: ['ACROBATICS', 'ANCIENT_POWER'] }, baseline[0]] });
    for (const testCase of cases) {
      for (const shields of [[0, 0], [1, 1], [2, 2], [0, 2]]) {
        const request = {
          format: { id: 'great-league', cpCap: 1500, levelCap: 50, cup: 'all' },
          combatants: testCase.builds.map((build, index) => ({ build, shields: shields[index] })),
          dataVersion: 'browser-test',
        };
        const plain = await adapter.simulate(request);
        const replay = await adapter.simulate({ ...request, captureReplay: true });
        if (plain.winner !== replay.winner || JSON.stringify(plain.combatants) !== JSON.stringify(replay.combatants)) return false;
        if (testCase.builds[0].speciesId === 'minior_core') {
          if (replay.replay[0].combatants[0].form !== 'minior_meteor') return false;
          if (!replay.replay.some(frame => frame.events.some(event => event.type === 'formChange') && frame.combatants[0].form === 'minior_core')) return false;
        }
        const last = replay.replay.at(-1);
        for (let index = 0; index < 2; index++) {
          const state = last.combatants[index], expected = plain.combatants[index];
          if (state.hp !== Math.max(0, expected.remainingHp) || state.energy !== expected.remainingEnergy || state.shields !== expected.remainingShields) return false;
        }
        if (!replay.replay.some(frame => frame.events.length === 0)) return false;
      }
    }
    return true;
  })()`);
  invariant(parity, 'Recorded replay differs from direct PvPoke engine results.');
  }
  await browser.evaluate(`document.querySelector('[aria-label="Next turn"]').click()`);
  invariant(await browser.evaluate(`document.querySelector('.duel-log__turn > strong')?.textContent === 'Turn 1'`), "Duel did not step forward.");
  invariant(await browser.evaluate(`document.querySelector('.duel-controls select').value === '1' && Array.from(document.querySelector('.duel-controls select').options).map(option => option.value).join(',') === '0.5,1,2,4'`), 'Playback speeds or default changed.');
  const turnIntervals = await browser.evaluate<number[]>(`new Promise(resolve => {
    const log = document.querySelector('.duel-log');
    let lastTurn = log.querySelector('.duel-log__turn > strong').textContent;
    const times = [performance.now()];
    const pause = () => Array.from(document.querySelectorAll('.duel-controls button'))
      .find(button => button.textContent === 'Pause')?.click();
    const timeout = setTimeout(() => {
      observer.disconnect();
      pause();
      resolve([]);
    }, 5_000);
    const observer = new MutationObserver(() => {
      const turn = log.querySelector('.duel-log__turn > strong').textContent;
      if (turn === lastTurn) return;
      lastTurn = turn; times.push(performance.now());
      if (times.length === 4) {
        clearTimeout(timeout);
        observer.disconnect();
        pause();
        resolve(times.slice(1).map((time, index) => time - times[index]));
      }
    });
    observer.observe(log, { childList: true, subtree: true });
    Array.from(document.querySelectorAll('.duel-controls button')).find(button => button.textContent === 'Play').click();
  })`);
  invariant(turnIntervals.length === 3 && turnIntervals.every(ms => ms >= 450 && ms < 800), `1× playback did not advance at 500 ms per turn: ${turnIntervals.join(',') || 'no turns observed'}`);
  const animatedResources = await browser.evaluate<boolean>(`(async () => {
    let damage = false, gain = false, spend = false;
    const next = document.querySelector('[aria-label="Next turn"]');
    while (!next.disabled && !(damage && gain && spend)) {
      next.click();
      await new Promise(resolve => setTimeout(resolve, 0));
      for (const badge of document.querySelectorAll('.duel-delta')) {
        if (getComputedStyle(badge).animationName !== 'duel-resource-change') return false;
        damage ||= badge.dataset.resource === 'hp' && badge.textContent.startsWith('-');
        gain ||= badge.dataset.resource === 'energy' && badge.textContent.startsWith('+');
        spend ||= badge.dataset.resource === 'energy' && badge.textContent.startsWith('-');
      }
    }
    return damage && gain && spend;
  })()`);
  invariant(animatedResources, 'Missing HP loss, energy gain, or energy spending animation.');
  await browser.evaluate(`(() => {
    const slider = document.querySelector('[aria-label="Battle turn"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(slider, '1');
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  invariant(await browser.evaluate(`document.querySelector('.duel-log__turn > strong')?.textContent === 'Turn 1'`), 'Scrubbing did not restore the requested turn.');
  await browser.clickButton("Show result");
  invariant(await browser.evaluate(`document.querySelector('.duel-replay__heading')?.textContent?.includes('wins')`), "Missing duel winner.");
  invariant(await browser.evaluate(`Array.from(document.querySelectorAll('.duel-fighter meter')).some(meter => meter.value === 0)`), "No fainted combatant in final frame.");
  invariant(await browser.evaluate(`(() => {
    const turns = Array.from(document.querySelectorAll('.duel-log__turn > strong')).map(node => Number(node.textContent.replace('Turn ', '')));
    return turns.length === Number(document.querySelector('[aria-label="Battle turn"]').max) && turns.every((turn, index) => index === 0 || turn === turns[index - 1] - 1) && !document.querySelector('details.duel-log') && !document.querySelector('.duel-log').textContent.includes('charges the attack');
  })()`), 'The log must contain one newest-first stack without minigame spam.');
  await writeFile(resolve(tmpdir(), 'teamlab-duel-desktop.png'), await browser.captureViewport(1440, 1000, '.duel-replay'));
  await browser.setViewport(390, 844);
  await browser.assertNoHorizontalOverflow('1v1 replay mobile');
  await writeFile(resolve(tmpdir(), 'teamlab-duel-mobile.png'), await browser.captureViewport(390, 844, '.duel-replay'));
  await browser.setViewport(320, 800);
  // Start at the narrow mobile viewport, as on a phone, rather than carrying
  // Chrome's automatic page scaling across desktop screenshot emulation.
  await browser.navigate('/battle', 'One matchup. Every turn.');
  await browser.waitFor(`document.querySelectorAll('.duel-build').length === 2`, 'narrow mobile editors');
  await browser.setLabeledControl('Pokémon 1 / form', 'azumarill');
  await browser.setLabeledControl('Pokémon 2 / form', 'altaria');
  await browser.clickButton('Simulate matchup');
  await browser.waitFor(`document.querySelector('.duel-replay') !== null`, 'narrow mobile replay');
  await browser.clickButton('Show result');
  await browser.assertNoHorizontalOverflow('1v1 replay narrow mobile');
  invariant(await browser.evaluate(`document.querySelector('.duel-advanced:not([open])') !== null`), 'Advanced IV controls should start collapsed.');
  await browser.evaluate(`document.querySelector('.duel-advanced').open = true`);
  await browser.setLabeledControl('attack IV', '15');
  invariant(await browser.evaluate(`!document.querySelector('.duel-replay')`), 'Editing a build left a stale replay.');
  await browser.clickButton('Fit to league');
  await browser.setLabeledControl('Shields', '0', 'select');
  await browser.setLabeledControl('Charged move 2', '', 'select');
  await browser.clickButton('Simulate matchup');
  await browser.waitFor(`document.querySelector('.duel-replay') !== null`, 'custom duel');
  await browser.clickButton('Show result');
  await browser.clickButton('Clear contender 1');
  invariant(await browser.evaluate(`!document.querySelector('.duel-replay') && !document.querySelector('.duel-build input[role="combobox"]').value && document.querySelector('.duel-launch button').disabled`), 'Clearing a contender left a stale battle.');
  console.log('[browser-workflows] Duel empty selection, full roster, navigation, 500 ms timing, log stack, resource animations, customization, and responsive checks passed');
}

async function runReleaseNotesWorkflow(browser: BrowserWorkflow, visual: VisualRegression): Promise<void> {
  await browser.setViewport(1440, 1_000);
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");
  const footerReleaseLink = await browser.evaluate<{
    readonly href: string;
    readonly label: string;
  } | null>(`(() => {
    const link = document.querySelector(".app-footer__release-link");
    return link instanceof HTMLAnchorElement
      ? { href: link.getAttribute("href") ?? "", label: link.textContent?.trim() ?? "" }
      : null;
  })()`);
  invariant(
    footerReleaseLink?.label === "Release notes" &&
      footerReleaseLink.href.endsWith("/releases"),
    `Footer release link is missing or points to the wrong page: ${JSON.stringify(footerReleaseLink)}.`,
  );
  await browser.evaluate(`document.querySelector(".app-footer__release-link")?.click()`);
  await browser.waitFor(
    `document.querySelector(".release-notes-page h1")?.textContent?.trim() === "Release notes"`,
    "footer release notes navigation",
  );
  const releaseHeadings = await browser.evaluate<readonly string[]>(`[
    ...document.querySelectorAll(".release-note__heading h2")
  ].map((heading) => heading.textContent?.trim() ?? "")`);
  invariant(
    releaseHeadings[0] === "Release v1.5.4" &&
      releaseHeadings.at(-1) === "Release v0.0.1" &&
      releaseHeadings.indexOf("Release v0.0.10") <
        releaseHeadings.indexOf("Release v0.0.9"),
    `Release history is not in descending semantic-version order: ${releaseHeadings.join(", ")}.`,
  );
  await visual.capture(browser, "release-notes-desktop", 1440, 1_000);
  await visual.capture(browser, "release-notes-mobile", 390, 844);
  await visual.capture(
    browser,
    "release-notes-footer-mobile",
    390,
    844,
    ".app-footer",
  );
  await browser.setViewport(1440, 1_000);
  await browser.assertNoHorizontalOverflow("release notes at desktop width");
  await browser.navigate("/", "Pokémon GO PvP Team Builder for Your Own Roster");

}

async function runSuperMegaWorkflow(browser: BrowserWorkflow, client: DevToolsClient, appUrl: string, temporaryRoot: string, visual: VisualRegression): Promise<void> {
  const legacyId = "10c2477d-0393-4c1b-a271-26d42f24a141";
  // Leave the SPA so its IndexedDB connections close before seeding a real
  // 1.3.2 database. This browser profile is disposable and owned by this test.
  await client.call("Page.navigate", { url: new URL("vendor/pvpoke/manifest.json", appUrl).href });
  await browser.waitFor(`location.pathname.endsWith('/vendor/pvpoke/manifest.json') && document.contentType === 'application/json'`, "static document before legacy database seed");
  await browser.evaluate(`(async () => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase('team-lab');
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Test database is still open'));
    });
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('team-lab', 40);
      request.onupgradeneeded = () => {
        const db = request.result;
        const inventory = db.createObjectStore('inventory', { keyPath: 'inventoryId' });
        inventory.createIndex('updatedAt', 'updatedAt');
        const teams = db.createObjectStore('savedTeams', { keyPath: 'teamId' });
        teams.createIndex('updatedAt', 'updatedAt');
        const history = db.createObjectStore('recommendationHistory', { keyPath: 'historyId' });
        for (const key of ['createdAt', 'formatId', 'dataVersion']) history.createIndex(key, key);
        inventory.put({ schemaVersion: 1, inventoryId: '${legacyId}', speciesId: 'sableye_mega',
          buildStatus: 'current', formatId: 'mega-great-league', favorite: true, notes: 'Preserve the legacy specimen',
          sourceDataVersion: '2026-11-09 18:40:51', createdAt: '2026-11-09T12:00:00.000Z', updatedAt: '2026-11-09T12:00:00.000Z',
          currentBuild: { cp: 1496, ivProfile: { source: 'user-entered', ivs: { attack: 4, defense: 13, hp: 15 } },
            moveset: { fastMoveId: 'SHADOW_CLAW', chargedMoveIds: ['FOUL_PLAY'] } } });
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
    localStorage.setItem('team-lab-league', 'mega-great-league');
  })()`);
  const readRecord = `(async () => new Promise((resolve, reject) => {
    const request = indexedDB.open('team-lab');
    request.onsuccess = () => {
      const db = request.result;
      const record = db.transaction('inventory').objectStore('inventory').get('${legacyId}');
      record.onsuccess = () => { db.close(); resolve(record.result); };
      record.onerror = () => { db.close(); reject(record.error); };
    };
    request.onerror = () => reject(request.error);
  }))()`;
  await browser.setViewport(1440, 1000);
  await browser.navigate('/inventory', 'Your inventory');
  await browser.waitFor(`document.querySelector('.inventory-card')?.textContent?.includes('Sableye (Mega)')`, 'upgraded legacy Super Mega');
  invariant(await browser.evaluate(`(async () => {
    const record = await ${readRecord};
    return record.schemaVersion === 2 && record.currentBuild.megaLevel === 4 &&
      record.currentBuild.cp === 1496 && !record.currentBuild.moveset.extraChargedMoveId &&
      record.createdAt === '2026-11-09T12:00:00.000Z' && record.notes === 'Preserve the legacy specimen';
  })()`), 'The 1.3.2 upgrade changed owned data or invented an extra attack.');
  await browser.navigate(`/inventory/${legacyId}`, 'Edit Pokémon');
  await browser.setLabeledControl('Current Mega level', '2', 'select');
  await browser.setLabeledControl('Current extra charged attack', 'NIGHT_SHADE_PLUS', 'select');
  await browser.setLabeledControl('Charged move 2', '', 'select');
  await visual.capture(browser, 'super-mega-inventory-desktop', 1440, 1000, '[data-mega-level]');
  await browser.setViewport(320, 900);
  await browser.assertNoHorizontalOverflow('Super Mega inventory editor');
  await visual.capture(browser, 'super-mega-inventory-mobile', 320, 900, '[data-mega-level]');
  await browser.clickButton('Continue');
  await browser.evaluate(`[...document.querySelectorAll('.status-selector label')].find(label => label.querySelector('strong')?.textContent === 'Planned').querySelector('input').click()`);
  await browser.waitFor(`Boolean([...document.querySelectorAll('label span')].find(span => span.textContent === 'Desired Mega level'))`, 'independent planned Mega controls');
  await browser.setLabeledControl('Desired Mega level', '4', 'select');
  await browser.setLabeledControl('Desired extra charged attack', 'NIGHT_SHADE_PLUS', 'select');
  await browser.clickButton('Continue');
  await browser.clickButton('Save changes');
  await browser.waitFor(`location.pathname.endsWith('/inventory') && document.querySelector('.inventory-card')?.textContent?.includes('Planned: Mega level 4')`, 'Super Mega edit persistence');
  await browser.navigate('/inventory', 'Your inventory');
  invariant(await browser.evaluate(`(async () => {
    const record = await ${readRecord};
    return record.currentBuild.megaLevel === 2 && record.currentBuild.moveset.extraChargedMoveId === 'NIGHT_SHADE_PLUS' &&
      record.currentBuild.moveset.chargedMoveIds.length === 1 && record.plannedBuild.megaLevel === 4 &&
      record.plannedBuild.desiredMoveset.extraChargedMoveId === 'NIGHT_SHADE_PLUS';
  })()`), 'Current/planned Mega settings did not survive reload.');

  await browser.navigate('/inventory/bulk-add', 'Bulk add Pokémon');
  await browser.setLabeledControl('Pokémon names or PvPoke IDs', 'Azumarill\nAltaria', 'textarea');
  await browser.clickButton('Add 2 Pokémon');
  await browser.waitFor(`document.querySelector('[role="status"]')?.textContent?.includes('Added 2 Pokémon')`, 'Super Mega team partners');
  await browser.navigate('/teams/new', 'Create saved team');
  await browser.setLabeledControl('Team name', 'Super Mega acceptance', 'input');
  await browser.clickButton('Save team');
  await browser.waitFor(`document.querySelector('.team-card')?.textContent?.includes('Super Mega acceptance')`, 'Super Mega saved team');
  const simulationHref = await browser.evaluate<string>(`[...document.querySelectorAll('.team-card a')].find(link => link.textContent.trim() === 'Simulate').getAttribute('href')`);
  await browser.navigate(simulationHref, 'Super Mega acceptance');
  await browser.setLabeledControl('Meta target count', '5', 'select');
  await browser.clickButton('Run exact team matrix');
  await browser.waitFor(`(() => { const alert = document.querySelector('[role="alert"]'); if (alert) throw new Error(alert.textContent); return document.querySelector('.diagnostics-banner')?.textContent?.includes('5 of'); })()`, 'exact owned Super Mega team matrix', ENGINE_TIMEOUT_MS);
  await browser.navigate('/recommend', 'Discover your best teams');
  await browser.clickButton('Continue to experiment');
  await browser.setLabeledControl('Results', '1', 'select');
  await browser.setLabeledControl('Meta targets', '5', 'select');
  await browser.clickButton('Generate recommendations');
  await browser.waitFor(`(() => { const alert = document.querySelector('[role="alert"]'); if (alert) throw new Error(alert.textContent); return document.querySelector('.recommendation-result')?.textContent?.includes('Night shade+'); })()`, 'Super Mega recommendation preserves extra attack', ENGINE_TIMEOUT_MS);

  const downloads = resolve(temporaryRoot, 'super-mega-downloads');
  await mkdir(downloads, { recursive: true });
  await client.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
  await browser.navigate('/inventory/backup', 'Backup and restore');
  await browser.clickButton('Download JSON backup');
  const backupPath = await waitForDownload(downloads);
  const backup = JSON.parse(await readFile(backupPath, 'utf8')) as { schemaVersion: number; recommendationHistory: unknown[] };
  invariant(backup.schemaVersion === 4 && backup.recommendationHistory.length > 0, 'Super Mega backup omitted schema v4 or recommendation history.');
  await browser.clickButton('Reset all data');
  await browser.waitFor(`Boolean(document.querySelector('[role="alertdialog"]'))`, 'Super Mega reset confirmation');
  await browser.setLabeledControl('Type RESET to continue', 'RESET', 'input');
  await browser.clickButton('Reset all data', '.destructive-confirmation button');
  await browser.waitFor(`[...document.querySelectorAll('[role="status"]')].some(status => status.textContent.includes('TeamLab reset complete'))`, 'Super Mega reset');
  await setFileInput(client, backupPath);
  await browser.waitFor(`document.querySelector('.backup-inspection--valid strong')?.textContent?.includes('is valid')`, 'Super Mega v4 backup inspection');
  await browser.clickButton('Restore TeamLab data');
  await browser.waitFor(`[...document.querySelectorAll('[role="status"]')].some(status => status.textContent.includes('Restore complete'))`, 'Super Mega full restore');
  invariant(await browser.evaluate(`(async () => { const record = await ${readRecord}; return record.currentBuild.megaLevel === 2 && record.plannedBuild.megaLevel === 4 && record.plannedBuild.desiredMoveset.extraChargedMoveId === 'NIGHT_SHADE_PLUS'; })()`), 'Super Mega settings were lost during full restore.');

  const csvPath = resolve(temporaryRoot, 'super-mega.csv');
  await writeFile(csvPath, 'species_id,cp,attack_iv,defense_iv,hp_iv,fast_move_id,charged_move_1_id,charged_move_2_id,mega_level,extra_charged_move_id\nchandelure_mega,1499,4,7,13,INCINERATE,FLAME_CHARGE,ENERGY_BALL,3,OMINOUS_WIND_PLUS\n');
  await browser.navigate('/inventory/import', 'Import CSV');
  await setFileInput(client, csvPath);
  await browser.waitFor(`document.querySelector('.csv-import-summary')?.textContent?.includes('1 ready')`, 'Super Mega CSV preview');
  await browser.assertNoHorizontalOverflow('Super Mega CSV mobile');
  await browser.clickButton('Import 1 Pokémon');
  await browser.waitFor(`[...document.querySelectorAll('[role="status"]')].some(status => status.textContent.includes('Imported 1 Pokémon'))`, 'Super Mega CSV import');
  await browser.navigate('/inventory/bulk-add', 'Bulk add Pokémon');
  await browser.setLabeledControl('Pokémon names or PvPoke IDs', 'Chandelure (Mega)', 'textarea');
  await browser.waitFor(`Boolean([...document.querySelectorAll('label span')].find(span => span.textContent === 'Row 1 Mega level'))`, 'Mega bulk row controls');
  await browser.setLabeledControl('Row 1 Mega level', '2', 'select');
  await browser.setLabeledControl('Row 1 extra charged attack', '', 'select');
  await browser.assertNoHorizontalOverflow('Super Mega bulk controls mobile');
  await visual.capture(browser, 'super-mega-bulk-mobile', 320, 900, '.bulk-add-preview');
  await browser.clickButton('Add 1 Pokémon');
  await browser.waitFor(`document.querySelector('[role="status"]')?.textContent?.includes('Added 1 Pokémon')`, 'custom Mega bulk row');
  invariant(await browser.evaluate(`(async () => new Promise((resolve, reject) => {
    const open = indexedDB.open('team-lab');
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('inventory').objectStore('inventory').getAll();
      read.onsuccess = () => { const rows = read.result.filter(record => record.speciesId === 'chandelure_mega'); db.close();
        resolve(rows.some(record => record.currentBuild.megaLevel === 3 && record.currentBuild.moveset.extraChargedMoveId === 'OMINOUS_WIND_PLUS') &&
          rows.some(record => record.currentBuild.megaLevel === 2 && !record.currentBuild.moveset.extraChargedMoveId)); };
      read.onerror = () => reject(read.error);
    }; open.onerror = () => reject(open.error);
  }))()`), 'CSV or bulk add dropped Mega settings or restored a cleared default extra attack.');

  await browser.navigate('/battle', 'One matchup. Every turn.');
  await browser.waitFor(`document.querySelectorAll('.duel-build').length === 2`, 'Super Mega duel editors ready');
  await browser.setLabeledControl('Pokémon 1 / form', 'sableye_mega', 'input', 0, false);
  await browser.setLabeledControl('Pokémon 2 / form', 'azumarill', 'input', 0, false);
  await browser.waitFor(`Boolean(document.querySelector('[data-selected-species-id="sableye_mega"]') && document.querySelector('[data-selected-species-id="azumarill"]'))`, 'Super Mega duel contenders');
  await browser.setLabeledControl('Contender 1 Mega level', '4', 'select');
  await browser.setLabeledControl('Charged move 1', 'POWER_GEM', 'select');
  await browser.setLabeledControl('Charged move 2', '', 'select');
  await browser.setLabeledControl('Contender 1 extra charged attack', 'NIGHT_SHADE_PLUS', 'select');
  await browser.setLabeledControl('Shields', '0', 'select', 0);
  await browser.setLabeledControl('Shields', '0', 'select', 1);
  await browser.clickButton('Simulate matchup');
  await browser.waitFor(`Boolean(document.querySelector('.duel-replay'))`, 'Super Mega battle replay', ENGINE_TIMEOUT_MS);
  await browser.clickButton('Show result');
  invariant(await browser.evaluate(`document.querySelector('.duel-log')?.textContent?.includes('Night Shade+')`), 'The extra attack never appeared in the actual replay.');
  await browser.assertNoHorizontalOverflow('Super Mega replay narrow mobile');
  await visual.capture(browser, 'super-mega-replay-mobile', 320, 1000, '.duel-replay');
  await browser.setLabeledControl('Contender 1 extra charged attack', '', 'select');
  invariant(await browser.evaluate(`!document.querySelector('.duel-replay')`), 'Changing the extra attack kept a stale replay.');
  await browser.clickButton('Simulate matchup');
  await browser.waitFor(`Boolean(document.querySelector('.duel-replay'))`, 'cleared extra-attack replay', ENGINE_TIMEOUT_MS);
  await browser.clickButton('Show result');
  invariant(await browser.evaluate(`!document.querySelector('.duel-log')?.textContent?.includes('Night Shade+')`), 'Clearing the extra slot retained the default attack.');
  console.log('[browser-workflows] 1.3.2 upgrade, independent current/planned Mega settings, team matrix, recommendation/history backup and restore, CSV/bulk controls, extra-attack replay, clearing, and narrow mobile layout passed');
}

async function main(): Promise<void> {
  const projectRoot = process.cwd();
  const visualMode = resolveVisualMode();
  const buildTarget = resolveBrowserTestTarget();
  const deploymentBaseUrl = resolveDeploymentBaseUrl();
  const expectedCommitSha = resolveExpectedCommitSha(deploymentBaseUrl);
  const visual = new VisualRegression(visualMode, projectRoot);
  const temporaryRoot = await mkdtemp(
    resolve(tmpdir(), "teamlab-browser-workflows-"),
  );
  const chromeProfile = resolve(temporaryRoot, "chrome-profile");
  const downloadDirectory = resolve(temporaryRoot, "downloads");
  await Promise.all([
    mkdir(chromeProfile, { recursive: true }),
    mkdir(downloadDirectory, { recursive: true }),
  ]);

  let viteServer: ViteDevServer | PreviewServer | undefined;
  let chromeProcess: ChildProcessWithoutNullStreams | undefined;
  let client: DevToolsClient | undefined;
  const globalTimeout = setTimeout(() => {
    console.error(
      `Browser workflow exceeded ${GLOBAL_TIMEOUT_MS} ms and was terminated.`,
    );
    chromeProcess?.kill("SIGKILL");
    process.exit(2);
  }, GLOBAL_TIMEOUT_MS);

  try {
    const debuggingPort = await availablePort();
    const appPort = deploymentBaseUrl
      ? undefined
      : await availablePort();
    let appUrl = deploymentBaseUrl;

    if (!deploymentBaseUrl && buildTarget === "production") {
      viteServer = await createVitePreviewServer({
        configFile: resolve(projectRoot, "vite.config.ts"),
        logLevel: "error",
        mode: "production",
        preview: {
          host: HOST,
          port: appPort!,
          strictPort: true,
        },
      });
    } else if (!deploymentBaseUrl) {
      viteServer = await createViteServer({
        configFile: resolve(projectRoot, "vite.config.ts"),
        logLevel: "error",
        server: {
          host: HOST,
          port: appPort!,
          strictPort: true,
        },
      });
      await viteServer.listen();
    }

    appUrl ??= `http://${HOST}:${appPort!}${resolveConfiguredBasePath()}`;
    if (deploymentBaseUrl) {
      console.log(
        `[browser-workflows] testing deployed application ${deploymentBaseUrl}`,
      );
    }
    const chromeExecutable = await resolveChromeExecutable();
    const chrome = startChrome(
      chromeExecutable,
      debuggingPort,
      chromeProfile,
      appUrl,
    );
    chromeProcess = chrome.process;
    const webSocketUrl = await findPageWebSocket(
      debuggingPort,
      appUrl,
      chrome.process,
      chrome.output,
    );
    client = await DevToolsClient.connect(webSocketUrl);
    const browser = new BrowserWorkflow(client, appUrl);
    await browser.initializeDiagnostics();
    if (process.argv.includes('--roster-updates')) {
      await runRosterUpdateWorkflow(browser, visual);
      return;
    }
    if (process.argv.includes('--duel')) {
      await runDuelWorkflow(browser, buildTarget);
      return;
    }
    if (process.argv.includes('--release-notes')) {
      await runReleaseNotesWorkflow(browser, visual);
      return;
    }
    if (process.argv.includes('--super-mega')) {
      await runSuperMegaWorkflow(browser, client, appUrl, temporaryRoot, visual);
      return;
    }
    const report = await runCriticalWorkflows(
      browser,
      client,
      downloadDirectory,
      visual,
      buildTarget,
      deploymentBaseUrl ? 3 : 1,
      expectedCommitSha,
    );

    await runDuelWorkflow(browser, buildTarget);

    await runRosterUpdateWorkflow(browser, visual);
    await runSuperMegaWorkflow(browser, client, appUrl, temporaryRoot, visual);

    console.log(
      `[browser-workflows] ${JSON.stringify(report)}`,
    );
  } finally {
    clearTimeout(globalTimeout);
    client?.close();
    await Promise.race([stopChrome(chromeProcess), delay(3_000)]);
    await Promise.race([
      viteServer?.close() ?? Promise.resolve(),
      delay(3_000),
    ]);
    await rm(temporaryRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  },
);
