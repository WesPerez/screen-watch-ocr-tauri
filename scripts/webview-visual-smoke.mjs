import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const windowsProjectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const defaultExePath = path.join(
  windowsProjectRoot,
  "target",
  "release",
  "screen-watch-ocr-tauri.exe",
);
const evidenceDir = path.join(
  windowsProjectRoot,
  "target",
  "webview-visual-smoke-evidence",
);
const evidenceLogDir = path.join(evidenceDir, "logs");

const args = new Set(process.argv.slice(2));
const shouldWriteRecords = args.has("--record") && !args.has("--no-record");
const gateMode = valueArg("--gate") || "all";
const exePath = path.resolve(
  valueArg("--exe-path") || process.env.SCREENWATCH_WEBVIEW_SMOKE_EXE || defaultExePath,
);
const buildInfoPath = exePath.replace(/\.exe$/i, ".build-info.json");
const monitoringSoakMs = clampNumber(
  numberArg(
    "--soak-ms",
    Number(process.env.SCREENWATCH_MONITORING_SOAK_MS || 60000),
  ),
  10000,
  48 * 60 * 60 * 1000,
);
const changingSource = args.has("--changing-source");
const previewContractGate = gateMode === "preview-contract";
const hideAfterMs = valueArg("--hide-after-ms")
  ? clampNumber(numberArg("--hide-after-ms", 0), 0, monitoringSoakMs)
  : null;
const runStamp = timestamp();
const runRoot = path.join(
  windowsProjectRoot,
  "target",
  "webview-visual-smoke",
  runStamp,
);
const localAppData = path.join(runRoot, "localappdata");
const inputDir = path.join(runRoot, "inputs");
const appLogPath = path.join(evidenceLogDir, `webview-visual-smoke-${runStamp}-app.log`);
const resultPath = path.join(
  evidenceLogDir,
  `webview-visual-smoke-${runStamp}-result.json`,
);

const cdpPort = 9300 + Math.floor(Math.random() * 500);
const singleInstancePort = 48000 + Math.floor(Math.random() * 1000);
const helperTitle = `Screen Watch OCR Visual Smoke Source ${runStamp}`;
const logs = [];
const screenshots = [];
const gateResults = {
  source: null,
  gallery: null,
  clipboard: null,
  scan: null,
  ocrLiteBoundary: null,
  legacyProfile: null,
  legacyLateWindow: null,
  monitoring: null,
  monitoringSoak: null,
  layout: null,
};

let appProcess = null;
let helperProcess = null;
let clipboardSession = null;
let cdp = null;
let stageLegacyFixture = null;
let resourceSampler = null;
const resourceSamplesPath = path.join(runRoot, "process-resources.jsonl");
const resourceStopPath = path.join(runRoot, "stop-resource-sampler");

async function startResourceSampler() {
  const child = spawn("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    path.join(windowsProjectRoot, "scripts", "measure-process-resources.ps1"),
    "-RootProcessId", String(appProcess.pid),
    "-OutputPath", resourceSamplesPath,
    "-StopPath", resourceStopPath,
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const sampler = { child, error: "", exited: false, exitCode: null };
  resourceSampler = sampler;
  child.stderr.on("data", (chunk) => { sampler.error += chunk.toString(); });
  child.on("error", (error) => { sampler.error = String(error); });
  child.on("exit", (code) => { sampler.exited = true; sampler.exitCode = code; });
  await waitFor(() => {
    if (sampler.exited || sampler.error) {
      throw new Error(`resource sampler failed: ${sampler.error || sampler.exitCode}`);
    }
    return fs.existsSync(resourceSamplesPath) && fs.statSync(resourceSamplesPath).size > 0;
  }, "first process resource sample", 20000, 250);
}

async function stopResourceSampler() {
  if (!resourceSampler) return null;
  const sampler = resourceSampler;
  fs.writeFileSync(resourceStopPath, "stop\n");
  await waitFor(() => sampler.exited, "resource sampler exit", 10000, 100);
  resourceSampler = null;
  if (sampler.exitCode !== 0 || sampler.error) {
    throw new Error(`resource sampler failed: ${sampler.error || sampler.exitCode}`);
  }
  const samples = fs.readFileSync(resourceSamplesPath, "utf8").trim().split(/\r?\n/).map(JSON.parse);
  const summarize = (role) => {
    const values = samples.map((sample) => {
      const processes = sample.processes.filter((item) => !role || item.role === role);
      const sum = (key) => processes.reduce((total, item) => total + item[key], 0);
      return {
        elapsedMs: sample.elapsedMs, intervalMs: sample.intervalMs,
        cpuCorePercent: sum("cpuCorePercent"),
        privateMiB: sum("privateBytes") / 1024 ** 2,
        workingSetMiB: sum("workingSetBytes") / 1024 ** 2,
        handles: sum("handles"), threads: sum("threads"),
        gdiObjects: sum("gdiObjects"), userObjects: sum("userObjects"),
        hotThreadCorePercent: Math.max(0, ...processes.map((item) => item.hotThreadCorePercent)),
      };
    });
    const timed = values.slice(1);
    const duration = timed.reduce((sum, item) => sum + item.intervalMs, 0);
    const peak = (key) => Math.max(...values.map((item) => item[key]));
    const averageCpuCorePercent = duration > 0
      ? timed.reduce((sum, item) => sum + item.cpuCorePercent * item.intervalMs, 0) / duration : 0;
    return {
      averageCpuCorePercent,
      averageCpuMachinePercent: averageCpuCorePercent / samples[0].logicalProcessors,
      peakCpuCorePercent: peak("cpuCorePercent"), peakHotThreadCorePercent: peak("hotThreadCorePercent"),
      peakPrivateMiB: peak("privateMiB"), peakWorkingSetMiB: peak("workingSetMiB"),
      peakHandles: peak("handles"), peakThreads: peak("threads"),
      peakGdiObjects: peak("gdiObjects"), peakUserObjects: peak("userObjects"),
      first: values[0], last: values.at(-1),
    };
  };
  return {
    path: resourceSamplesPath, sampleCount: samples.length,
    logicalProcessors: samples[0].logicalProcessors,
    app: summarize("app"), webview: summarize("webview"), total: summarize(null),
  };
}

function valueArg(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || index + 1 >= process.argv.length) {
    return "";
  }
  return process.argv[index + 1];
}

function numberArg(name, fallback) {
  const raw = valueArg(name);
  if (raw === "") {
    return fallback;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function clampNumber(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function timestamp() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function log(message, extra = null) {
  const item = {
    time: new Date().toISOString(),
    message,
    ...(extra ? { extra } : {}),
  };
  logs.push(item);
  console.log(message);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function gateEnabled(...names) {
  return gateMode === "all" || names.includes(gateMode);
}

function lateStartGateEnabled() {
  return gateMode === "legacy-late-window" || gateMode === "legacy-late";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, description, timeoutMs = 20000, intervalMs = 250) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError ? ` Last error: ${lastError.message}` : "";
  throw new Error(`Timed out waiting for ${description}.${suffix}`);
}

function readBuildInfo(actualExeHash = "") {
  if (!fs.existsSync(buildInfoPath)) {
    return {
      path: buildInfoPath,
      exists: false,
      executableSha256: "",
      matchesActual: false,
    };
  }
  const parsed = JSON.parse(fs.readFileSync(buildInfoPath, "utf8").replace(/^\uFEFF/, ""));
  const executableSha256 = String(parsed.executableSha256 || "");
  const normalizedActual = String(actualExeHash || "").toLowerCase();
  return {
    path: buildInfoPath,
    exists: true,
    ...parsed,
    executableSha256,
    matchesActual:
      Boolean(normalizedActual) && executableSha256.toLowerCase() === normalizedActual,
  };
}

function encodeCommand(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

function startHelperWindow() {
  const script = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SmokeHelperVisibility {
  [DllImport("user32.dll")]
  public static extern bool ShowWindow(IntPtr window, int command);
}
"@
$form = New-Object System.Windows.Forms.Form
$form.Text = '${helperTitle.replaceAll("'", "''")}'
$form.StartPosition = 'Manual'
$form.Left = 80
$form.Top = 80
$form.Width = 420
$form.Height = 260
$form.BackColor = [System.Drawing.Color]::FromArgb(24, 68, 113)
$label = New-Object System.Windows.Forms.Label
$label.Dock = 'Fill'
$label.TextAlign = 'MiddleCenter'
$label.Font = New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)
$label.ForeColor = [System.Drawing.Color]::White
$label.Text = "WINDOW SOURCE\`r\`n${runStamp}"
$form.Controls.Add($label)
$form.Add_Shown({ [SmokeHelperVisibility]::ShowWindow($form.Handle, 5) | Out-Null })
${changingSource ? `
$marker = New-Object System.Windows.Forms.Panel
$marker.SetBounds(4, 4, 12, 12)
$form.Controls.Add($marker)
$marker.BringToFront()
$script:smokeTick = 0
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 400
$timer.Add_Tick({
  $script:smokeTick += 1
  $marker.BackColor = [System.Drawing.Color]::FromArgb(($script:smokeTick * 17) % 255, 44, 88)
})
$timer.Start()
` : ""}
[System.Windows.Forms.Application]::Run($form)
`;
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodeCommand(script)],
    {
      cwd: windowsProjectRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  child.stdout?.on("data", (chunk) => {
    fs.appendFileSync(appLogPath, `[helper stdout] ${chunk}`);
  });
  child.stderr?.on("data", (chunk) => {
    fs.appendFileSync(appLogPath, `[helper stderr] ${chunk}`);
  });
  log("started helper window", { pid: child.pid, title: helperTitle });
  return child;
}

function stageLegacyProfileFixture() {
  const dataDir = path.join(localAppData, "ScreenWatchOCR");
  const profilesDir = path.join(dataDir, "profiles");
  const templatesDir = path.join(dataDir, "templates");
  ensureDir(profilesDir);
  ensureDir(templatesDir);

  const templatePath = path.join(templatesDir, "1-1-legacy-window-colour.png");
  fs.writeFileSync(templatePath, pngBuffer(24, 24, [24, 68, 113]));
  const profile = {
    targets: [
      {
        name: "1-1-legacy-window-colour",
        path: templatePath,
        enabled: true,
        hit_count: 0,
        thumb: "legacy-thumb-should-be-ignored.png",
        legacyTargetNote: "preserve target fields",
      },
    ],
    monitors: [],
    windows: [
      {
        title: helperTitle,
        ordinal: 1,
        legacyWindowNote: "saved by Python selected_apps",
      },
    ],
    region: {
      left: "0",
      top: "0",
      width: "",
      height: "",
    },
    match: {
      threshold: 0.9,
      scales: "1.0",
      interval_ms: 450,
      cooldown: 0,
      beep: false,
      beep_seconds: 1,
      beep_volume: 0,
      max_templates: 10,
      max_alerts: 9,
    },
    legacyProfileNote: "preserve profile fields",
  };
  const state = {
    last_profile: 1,
    max_alerts: 9,
    layout: {
      geometry: "1120x820+120+80",
    },
    legacyStateNote: "preserve state fields",
  };
  const profileFile = path.join(profilesDir, "profile_1.json");
  const stateFile = path.join(dataDir, "state.json");
  fs.writeFileSync(profileFile, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  log("staged legacy Python-shaped profile fixture", {
    profileFile,
    stateFile,
    templatePath,
  });
  return { dataDir, profileFile, stateFile, templatePath };
}

function startApp() {
  if (!fs.existsSync(exePath)) {
    throw new Error(`Missing release executable: ${exePath}`);
  }
  const env = {
    ...process.env,
    LOCALAPPDATA: localAppData,
    APPDATA: path.join(runRoot, "roaming"),
    WEBVIEW2_USER_DATA_FOLDER: path.join(runRoot, "webview2"),
    SCREENWATCH_TAURI_SINGLE_INSTANCE_PORT: String(singleInstancePort),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
  };
  const child = spawn(exePath, [], {
    cwd: windowsProjectRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: false,
  });
  child.stdout?.on("data", (chunk) => {
    fs.appendFileSync(appLogPath, `[app stdout] ${chunk}`);
  });
  child.stderr?.on("data", (chunk) => {
    fs.appendFileSync(appLogPath, `[app stderr] ${chunk}`);
  });
  log("started app", {
    pid: child.pid,
    cdpPort,
    singleInstancePort,
    localAppData,
  });
  return child;
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}`);
  }
  return response.json();
}

async function waitForWebviewTarget() {
  return waitFor(async () => {
    const targets = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`);
    const pages = Array.isArray(targets) ? targets : [targets];
    return pages.find(
      (target) =>
        target.type === "page" &&
        String(target.url || "").startsWith("http://tauri.localhost/") &&
        target.webSocketDebuggerUrl,
    );
  }, "WebView2 CDP target", 20000, 300);
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    this.socket.addEventListener("message", (event) => this.onMessage(event));
    this.socket.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error("CDP socket closed"));
      }
      this.pending.clear();
    });
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
  }

  close() {
    this.socket?.close();
  }

  onMessage(event) {
    const message = JSON.parse(String(event.data));
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) {
        reject(new Error(`${message.error.message || "CDP error"}`));
      } else {
        resolve(message.result || {});
      }
      return;
    }
    if (message.method && this.listeners.has(message.method)) {
      for (const listener of this.listeners.get(message.method)) {
        listener(message.params || {});
      }
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(payload);
      setTimeout(() => {
        if (!this.pending.has(id)) {
          return;
        }
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, 15000);
    });
  }

  once(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const listeners = this.listeners.get(method) || [];
        this.listeners.set(
          method,
          listeners.filter((listener) => listener !== onEvent),
        );
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const onEvent = (params) => {
        clearTimeout(timeout);
        const listeners = this.listeners.get(method) || [];
        this.listeners.set(
          method,
          listeners.filter((listener) => listener !== onEvent),
        );
        resolve(params);
      };
      const listeners = this.listeners.get(method) || [];
      listeners.push(onEvent);
      this.listeners.set(method, listeners);
    });
  }
}

async function evalJs(expression) {
  const result = await cdp.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.text ||
        result.exceptionDetails.exception?.description ||
        "Runtime.evaluate failed",
    );
  }
  return result.result?.value;
}

async function clickSelector(selector) {
  return evalJs(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)});
    if (!item) return false;
    item.click();
    return true;
  })()`);
}

async function buttonState(selector) {
  return evalJs(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)});
    return item ? {
      exists: true,
      disabled: Boolean(item.disabled),
      text: item.textContent || '',
      title: item.getAttribute('title') || '',
    } : { exists: false };
  })()`);
}

async function pressCtrlV() {
  await evalJs(`(() => {
    document.activeElement?.blur?.();
    document.body.setAttribute('tabindex', '-1');
    document.body.focus();
    return document.activeElement === document.body;
  })()`);
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Control",
    code: "ControlLeft",
    windowsVirtualKeyCode: 17,
    nativeVirtualKeyCode: 17,
    modifiers: 2,
  });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "v",
    code: "KeyV",
    text: "v",
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
    modifiers: 2,
  });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "v",
    code: "KeyV",
    windowsVirtualKeyCode: 86,
    nativeVirtualKeyCode: 86,
    modifiers: 2,
  });
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Control",
    code: "ControlLeft",
    windowsVirtualKeyCode: 17,
    nativeVirtualKeyCode: 17,
    modifiers: 0,
  });
}

async function mouseDrag(from, to, steps = 8) {
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: from.x,
    y: from.y,
    button: "none",
    buttons: 0,
  });
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: from.x,
    y: from.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  });
  for (let index = 1; index <= steps; index += 1) {
    const ratio = index / steps;
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: from.x + (to.x - from.x) * ratio,
      y: from.y + (to.y - from.y) * ratio,
      button: "left",
      buttons: 1,
    });
    await sleep(35);
  }
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: to.x,
    y: to.y,
    button: "left",
    buttons: 0,
    clickCount: 1,
  });
  await sleep(350);
}

async function dragSelector(selector, delta) {
  const rect = await evalJs(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)});
    if (!item) return null;
    const rect = item.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      centerX: rect.left + rect.width / 2,
      centerY: rect.top + rect.height / 2,
    };
  })()`);
  if (!rect) {
    throw new Error(`Cannot drag missing selector ${selector}`);
  }
  await mouseDrag(
    { x: rect.centerX, y: rect.centerY },
    { x: rect.centerX + (delta.dx || 0), y: rect.centerY + (delta.dy || 0) },
  );
}

async function dragControlGroupResizeHandle(selector, delta) {
  const rect = await evalJs(`(() => {
    const item = document.querySelector(${JSON.stringify(selector)});
    if (!item) return null;
    const rect = item.getBoundingClientRect();
    return {
      x: rect.right - 4,
      y: rect.bottom - 4,
      width: rect.width,
      height: rect.height,
    };
  })()`);
  if (!rect) {
    throw new Error(`Cannot resize missing selector ${selector}`);
  }
  await mouseDrag(
    { x: rect.x, y: rect.y },
    { x: rect.x + (delta.dx || 0), y: rect.y + (delta.dy || 0) },
    10,
  );
}

async function resetStoredWorkbenchLayoutForSmoke() {
  await evalJs(`(() => {
    const key = "screen-watch-ocr-tauri:workbench-layout:v1";
    window.localStorage.removeItem(key);
    window.dispatchEvent(new Event("resize"));
    return {
      storedLayout: window.localStorage.getItem(key),
      viewport: { width: window.innerWidth, height: window.innerHeight },
    };
  })()`);
  await sleep(500);
}

async function captureScreenshot(name) {
  const file = path.join(evidenceLogDir, `${name}-${runStamp}.png`);
  try {
    await captureNativeWindow(file);
    screenshots.push(file);
    log("captured native window screenshot", { file });
    return file;
  } catch (error) {
    log("native window screenshot failed; falling back to CDP screenshot", {
      error: error.message,
    });
  }
  const result = await cdp.send("Page.captureScreenshot", {
    format: "png",
    captureBeyondViewport: false,
  });
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  screenshots.push(file);
  log("captured screenshot", { file });
  return file;
}

function psHereString(value) {
  return `@'\n${String(value).replaceAll("'@", "' + \"@\" + '")}\n'@`;
}

async function captureNativeWindow(file) {
  const script = `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SmokeScreenshotUser32 {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }
  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")]
  public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$file = ${psHereString(file)}
[SmokeScreenshotUser32]::SetProcessDPIAware() | Out-Null
$process = Get-Process -Id ${appProcess.pid} -ErrorAction Stop
$deadline = (Get-Date).AddSeconds(10)
while ($process.MainWindowHandle -eq 0 -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 250
  $process.Refresh()
}
if ($process.MainWindowHandle -eq 0) {
  throw "main window handle unavailable"
}
[SmokeScreenshotUser32]::SetForegroundWindow($process.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 250
$rect = New-Object SmokeScreenshotUser32+RECT
if (-not [SmokeScreenshotUser32]::GetWindowRect($process.MainWindowHandle, [ref]$rect)) {
  throw "GetWindowRect failed"
}
$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
if ($width -le 0 -or $height -le 0) {
  throw "invalid window rect $width x $height"
}
$bitmap = New-Object System.Drawing.Bitmap $width, $height
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bitmap.Size)
  $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
`;
  await runPowershell(script, "capture native window screenshot");
}

async function resizeAppWindow(width, height) {
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SmokeUser32 {
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
}

"@
$process = Get-Process -Id ${appProcess.pid} -ErrorAction Stop
$deadline = (Get-Date).AddSeconds(10)
while ($process.MainWindowHandle -eq 0 -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 250
  $process.Refresh()
}
if ($process.MainWindowHandle -eq 0) {
  throw "main window handle unavailable"
}
[SmokeUser32]::SetWindowPos($process.MainWindowHandle, [IntPtr]::Zero, 120, 80, ${width}, ${height}, 0x0040) | Out-Null
`;
  await runPowershell(script, "resize app window");
  log("resized app window", { width, height });
}

async function setAppMinimized(minimized) {
  const previewCallsBefore = await evalJs("window.__soakPreviewCalls || 0");
  const title = JSON.parse(fs.readFileSync(path.join(windowsProjectRoot, "src-tauri", "tauri.conf.json"), "utf8"))
    .app.windows.find((item) => item.label === "main").title;
  const nativeOutput = await runPowershell(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SmokeVisibilityUser32 {
  private delegate bool EnumWindowProc(IntPtr window, IntPtr parameter);
  [DllImport("user32.dll")]
  private static extern bool EnumWindows(EnumWindowProc callback, IntPtr parameter);
  [DllImport("user32.dll")]
  private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern int GetWindowText(IntPtr window, StringBuilder text, int count);
  [DllImport("user32.dll")]
  public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
  [DllImport("user32.dll")]
  public static extern bool IsIconic(IntPtr hWnd);
  public static IntPtr FindMainWindow(uint processId, string title) {
    IntPtr found = IntPtr.Zero;
    int matches = 0;
    EnumWindows((window, parameter) => {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (owner != processId) return true;
      var text = new StringBuilder(512);
      GetWindowText(window, text, text.Capacity);
      if (text.ToString() == title) { found = window; matches++; }
      return true;
    }, IntPtr.Zero);
    if (matches != 1) throw new InvalidOperationException("Expected one owned main window, got " + matches);
    return found;
  }
}
"@
$process = Get-Process -Id ${appProcess.pid} -ErrorAction Stop
$mainWindow = [SmokeVisibilityUser32]::FindMainWindow(${appProcess.pid}, '${title.replaceAll("'", "''")}')
[SmokeVisibilityUser32]::ShowWindowAsync($mainWindow, ${minimized ? 6 : 9}) | Out-Null
$deadline = [Diagnostics.Stopwatch]::StartNew()
while ([SmokeVisibilityUser32]::IsIconic($mainWindow) -ne $${Boolean(minimized)} -and $deadline.ElapsedMilliseconds -lt 10000) {
  Start-Sleep -Milliseconds 50
}
if ([SmokeVisibilityUser32]::IsIconic($mainWindow) -ne $${Boolean(minimized)}) {
  throw "Native minimized state did not reach ${Boolean(minimized)}"
}
[pscustomobject]@{
  hwnd = $mainWindow.ToInt64()
  processMainWindowHandle = $process.MainWindowHandle.ToInt64()
  minimized = [SmokeVisibilityUser32]::IsIconic($mainWindow)
} | ConvertTo-Json -Compress
`, minimized ? "minimize test app" : "restore test app");
  log("native window visibility verified", {
    minimized, native: JSON.parse(nativeOutput.trim()), documentHidden: await evalJs("document.hidden"),
  });
  if (minimized) {
    if (previewCallsBefore === 0) throw new Error("No visible preview calls were observed before minimization");
    let lastCount = previewCallsBefore;
    let quietSince = Date.now();
    await waitFor(async () => {
      const count = await evalJs("window.__soakPreviewCalls || 0");
      if (count !== lastCount) {
        lastCount = count;
        quietSince = Date.now();
      }
      return Date.now() - quietSince >= 2000;
    }, "preview requests suspended while minimized", 15000, 200);
  } else {
    try {
      await waitFor(async () => (await evalJs("window.__soakPreviewCalls || 0")) > previewCallsBefore,
        "preview requests resumed after restore", 15000, 200);
    } catch (error) {
      const visibility = await evalJs(`(async () => ({
        documentHidden: document.hidden,
        visible: await window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible', { label: 'main' }),
        minimized: await window.__TAURI_INTERNALS__.invoke('plugin:window|is_minimized', { label: 'main' }),
        previewCalls: window.__soakPreviewCalls,
        controls: window.__soakControlTrace,
      }))()`);
      throw new Error(`${error.message}: ${JSON.stringify(visibility)}`);
    }
  }
}

function runPowershell(script, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodeCommand(script)],
      {
        cwd: windowsProjectRoot,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("exit", (code) => {
      fs.appendFileSync(
        appLogPath,
        `[${label}] exit=${code}\nstdout:\n${stdout}\nstderr:\n${stderr}\n`,
      );
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(`${label} failed with exit ${code}: ${stderr || stdout}`));
      }
    });
  });
}

class ClipboardSession {
  constructor() {
    this.buffer = "";
    this.pending = [];
    this.ready = false;
    this.restored = false;
    this.readyPromise = null;
    this.resolveReady = null;
    this.rejectReady = null;
    this.child = null;
  }

  start() {
    if (this.readyPromise) {
      return this.readyPromise;
    }
    const script = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
function Invoke-ClipboardRetry([scriptblock]$Action) {
  $last = $null
  for ($i = 0; $i -lt 15; $i++) {
    try {
      return & $Action
    } catch {
      $last = $_
      Start-Sleep -Milliseconds 120
    }
  }
  throw $last
}
function Write-SmokeJson($Value) {
  $Value | ConvertTo-Json -Compress | Write-Output
}
function Get-ClipboardFormatNames {
  $data = Invoke-ClipboardRetry { [System.Windows.Forms.Clipboard]::GetDataObject() }
  if ($null -eq $data) {
    return @()
  }
  return @($data.GetFormats())
}
$oldClipboard = Invoke-ClipboardRetry { [System.Windows.Forms.Clipboard]::GetDataObject() }
Write-Output "READY"
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) {
    break
  }
  try {
    $cmd = $line | ConvertFrom-Json
    switch ([string]$cmd.action) {
      "image" {
        $image = New-Object System.Drawing.Bitmap([string]$cmd.path)
        $bmpStream = New-Object System.IO.MemoryStream
        $dibStream = $null
        try {
          $image.Save($bmpStream, [System.Drawing.Imaging.ImageFormat]::Bmp)
          $bmpBytes = $bmpStream.ToArray()
          $dibBytes = New-Object byte[] ($bmpBytes.Length - 14)
          [Array]::Copy($bmpBytes, 14, $dibBytes, 0, $dibBytes.Length)
          $dibStream = New-Object System.IO.MemoryStream(,$dibBytes)
          $dataObject = New-Object System.Windows.Forms.DataObject
          $dataObject.SetData([System.Windows.Forms.DataFormats]::Dib, $dibStream)
          $dataObject.SetData([System.Windows.Forms.DataFormats]::Bitmap, $image)
          Invoke-ClipboardRetry { [System.Windows.Forms.Clipboard]::SetDataObject($dataObject, $true) } | Out-Null
        } finally {
          if ($null -ne $dibStream) { $dibStream.Dispose() }
          $bmpStream.Dispose()
          $image.Dispose()
        }
        Write-SmokeJson @{
          ok = $true
          action = "image"
          formats = @(Get-ClipboardFormatNames)
        }
      }
      "files" {
        $list = New-Object System.Collections.Specialized.StringCollection
        foreach ($path in @($cmd.paths)) {
          [void]$list.Add([string]$path)
        }
        Invoke-ClipboardRetry { [System.Windows.Forms.Clipboard]::SetFileDropList($list) } | Out-Null
        Write-SmokeJson @{
          ok = $true
          action = "files"
          count = $list.Count
          formats = @(Get-ClipboardFormatNames)
        }
      }
      "restore" {
        Invoke-ClipboardRetry {
          if ($null -ne $oldClipboard) {
            [System.Windows.Forms.Clipboard]::SetDataObject($oldClipboard, $true)
          } else {
            [System.Windows.Forms.Clipboard]::Clear()
          }
        } | Out-Null
        Write-SmokeJson @{ ok = $true; action = "restore" }
        exit 0
      }
      default {
        throw "unknown clipboard action: $($cmd.action)"
      }
    }
  } catch {
    Write-SmokeJson @{ ok = $false; error = $_.Exception.Message }
  }
}
`;
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
      this.child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-STA",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          encodeCommand(script),
        ],
        {
          cwd: windowsProjectRoot,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      this.child.stdout.on("data", (chunk) => this.onStdout(chunk));
      this.child.stderr.on("data", (chunk) => {
        fs.appendFileSync(appLogPath, `[clipboard stderr] ${chunk}`);
      });
      this.child.on("exit", (code) => {
        fs.appendFileSync(appLogPath, `[clipboard helper] exit=${code}\n`);
        if (!this.ready) {
          this.rejectReady?.(new Error(`clipboard helper exited before ready: ${code}`));
        }
        while (this.pending.length) {
          const pending = this.pending.shift();
          pending.reject(new Error(`clipboard helper exited: ${code}`));
        }
      });
    });
    return this.readyPromise;
  }

  onStdout(chunk) {
    this.buffer += String(chunk);
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() || "";
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        continue;
      }
      fs.appendFileSync(appLogPath, `[clipboard stdout] ${line}\n`);
      if (line === "READY") {
        this.ready = true;
        this.resolveReady?.();
        continue;
      }
      const pending = this.pending.shift();
      if (!pending) {
        continue;
      }
      try {
        const parsed = JSON.parse(line);
        if (parsed.ok) {
          pending.resolve(parsed);
        } else {
          pending.reject(new Error(parsed.error || "clipboard helper failed"));
        }
      } catch (error) {
        pending.reject(error);
      }
    }
  }

  async request(payload) {
    await this.start();
    if (!this.child || !this.child.stdin.writable) {
      throw new Error("clipboard helper stdin is not writable");
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
    });
  }

  setImage(file) {
    return this.request({ action: "image", path: file });
  }

  setFiles(files) {
    return this.request({ action: "files", paths: files });
  }

  async restore() {
    if (this.restored) {
      return;
    }
    this.restored = true;
    try {
      await this.request({ action: "restore" });
    } finally {
      this.child?.stdin?.end?.();
    }
  }
}

async function ensureClipboardSession() {
  if (!clipboardSession) {
    clipboardSession = new ClipboardSession();
  }
  await clipboardSession.start();
  return clipboardSession;
}

async function waitForReadyStatus() {
  return waitFor(async () => {
    const status = await evalJs("document.querySelector('#status')?.textContent || ''");
    return status.startsWith("Ready") ? status : "";
  }, "Ready status", 25000, 300);
}

async function sourcePreviewState() {
  return evalJs(`(() => ({
    status: document.querySelector('#status')?.textContent || '',
    scrollY: window.scrollY,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    cards: [...document.querySelectorAll('.source-preview-card')].map((card) => {
      const frame = card.querySelector('.source-preview-frame');
      const img = card.querySelector('img');
      const rect = frame?.getBoundingClientRect();
      return {
        key: card.dataset.sourceKey || '',
        title: card.querySelector('strong')?.textContent || '',
        meta: card.querySelector('small')?.textContent || '',
        usesDwm: card.classList.contains('uses-dwm'),
        isError: card.classList.contains('is-error'),
        hasImage: Boolean(img?.getAttribute('src')),
        message: card.querySelector('.source-preview-message')?.textContent || '',
        rect: rect ? {
          left: Math.round(rect.left),
          top: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        } : null,
      };
    })
  }))()`);
}

async function galleryState() {
  return evalJs(`(() => ({
    status: document.querySelector('#status')?.textContent || '',
    summary: document.querySelector('#profile-summary')?.textContent || '',
    selectedIndex: [...document.querySelectorAll('.target-card')].findIndex((card) => card.classList.contains('is-selected')),
    scrollbarState: document.querySelector('#profile-targets')?.dataset.scrollbarState || '',
    cards: [...document.querySelectorAll('.target-card')].map((card, index) => ({
      index,
      title: card.querySelector('.target-text strong')?.textContent || '',
      meta: card.querySelector('.target-text small')?.textContent || '',
      disabled: card.classList.contains('is-disabled'),
      selected: card.classList.contains('is-selected'),
      hasImage: card.querySelector('.target-thumb')?.classList.contains('has-image') || false,
      hasBottomBorder: getComputedStyle(card).borderBottomWidth !== '0px',
      hitText: card.querySelector('.target-hit-badge')?.textContent || '',
      hitCount: Number(card.querySelector('.target-hit-badge')?.textContent || 0),
      card: {
        width: Math.round(card.getBoundingClientRect().width || 0),
        height: Math.round(card.getBoundingClientRect().height || 0),
      },
      thumb: {
        width: Math.round(card.querySelector('.target-thumb')?.getBoundingClientRect().width || 0),
        height: Math.round(card.querySelector('.target-thumb')?.getBoundingClientRect().height || 0),
      },
    })),
    menuVisible: Boolean(document.querySelector('.target-menu')),
    menuText: document.querySelector('.target-menu')?.textContent || '',
  }))()`);
}

const COMPACT_TARGET_CARD_LIMIT = {
  cardWidth: 96,
  cardHeight: 96,
  thumbHeight: 72,
};

function assertCompactTargetGallery(state, description) {
  const oversized = (state.cards || []).filter((card) =>
    card.card?.width > COMPACT_TARGET_CARD_LIMIT.cardWidth ||
    card.card?.height > COMPACT_TARGET_CARD_LIMIT.cardHeight ||
    card.thumb?.height > COMPACT_TARGET_CARD_LIMIT.thumbHeight
  );
  if (oversized.length > 0) {
    throw new Error(
      `${description} target cards are too large: ${JSON.stringify({
        limit: COMPACT_TARGET_CARD_LIMIT,
        oversized,
      })}`,
    );
  }
}

async function monitoringState() {
  return evalJs(`(() => {
    const resultText = document.querySelector('#scan-result')?.textContent || '';
    let parsed = null;
    try {
      parsed = resultText.trim() ? JSON.parse(resultText) : null;
    } catch (_error) {
      parsed = null;
    }
    const session = parsed?.snapshot && typeof parsed.snapshot === 'object'
      ? parsed.snapshot
      : parsed;
    const rows = [...document.querySelectorAll('#event-log tr')].map((row) => row.textContent || '');
    return {
      status: document.querySelector('#status')?.textContent || '',
      buttonText: document.querySelector('#profile-monitor-start')?.textContent || '',
      buttonDisabled: Boolean(document.querySelector('#profile-monitor-start')?.disabled),
      logRows: rows,
      progressRows: rows.filter((text) => text.includes('第 ') && text.includes('轮') && text.includes('累计')),
      startedRows: rows.filter((text) => text.includes('监控中')).length,
      stoppedRows: rows.filter((text) => text.includes('停止')).length,
      event: parsed?.snapshot ? parsed : null,
      session,
      generation: Number(session?.generation || session?.sessionGeneration || session?.session_generation || 0),
      tickCount: Number(session?.tickCount || session?.tick_count || 0),
      hitCount: Number(session?.hitCount || session?.hit_count || 0),
      running: Boolean(session?.running),
    };
  })()`);
}

async function rawConfigState() {
  return evalJs(`(() => ({
    status: document.querySelector('#status')?.textContent || '',
    resultText: document.querySelector('#scan-result')?.textContent || '',
    scanConfig: document.querySelector('#scan-config')?.value || '',
    profileMonitorButton: {
      text: document.querySelector('#profile-monitor-start')?.textContent || '',
      disabled: Boolean(document.querySelector('#profile-monitor-start')?.disabled),
    },
    rawMonitorStartButton: {
      text: document.querySelector('#monitor-start')?.textContent || '',
      disabled: Boolean(document.querySelector('#monitor-start')?.disabled),
    },
    logRows: [...document.querySelectorAll('#event-log tr')].map((row) => row.textContent || ''),
  }))()`);
}

async function scanState() {
  return evalJs(`(() => {
    const resultText = document.querySelector('#scan-result')?.textContent || '';
    let scan = null;
    try {
      scan = resultText.trim() ? JSON.parse(resultText) : null;
    } catch (_error) {
      scan = null;
    }
    const rows = [...document.querySelectorAll('#event-log tr')].map((row) => row.textContent || '');
    const cards = [...document.querySelectorAll('.target-card')].map((card, index) => ({
      index,
      title: card.querySelector('.target-text strong')?.textContent || '',
      hitText: card.querySelector('.target-hit-badge')?.textContent || '',
      hitCount: Number(card.querySelector('.target-hit-badge')?.textContent || 0),
      selected: card.classList.contains('is-selected'),
      hasImage: card.querySelector('.target-thumb')?.classList.contains('has-image') || false,
    }));
    return {
      status: document.querySelector('#status')?.textContent || '',
      logRows: rows,
      scanRows: rows.filter((text) => text.includes('Ready -') && text.includes('hits')),
      scan,
      hitCount: Number(scan?.hitCount || scan?.hit_count || 0),
      skippedWindows: Number(scan?.skippedWindows || scan?.skipped_windows || 0),
      skippedWindowApps: Number(scan?.skippedWindowApps || scan?.skipped_window_apps || 0),
      windowResultCount: Array.isArray(scan?.windows) ? scan.windows.length : 0,
      regionResultCount: Array.isArray(scan?.regions) ? scan.regions.length : 0,
      cards,
    };
  })()`);
}

async function layoutState() {
  return evalJs(`(() => {
    const rectFor = (selector) => {
      const item = document.querySelector(selector);
      if (!item) return null;
      const rect = item.getBoundingClientRect();
      return {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        right: Math.round(rect.right),
        bottom: Math.round(rect.bottom),
      };
    };
    const styleFor = (selector) => {
      const item = document.querySelector(selector);
      if (!item) return null;
      const style = getComputedStyle(item);
      return {
        resize: style.resize,
        overflow: style.overflow,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        height: Math.round(item.getBoundingClientRect().height),
      };
    };
    const targetButtons = [...document.querySelectorAll('.target-toolbar button')].map((button) => ({
      text: button.textContent,
      clientWidth: button.clientWidth,
      scrollWidth: button.scrollWidth,
      clipped: button.scrollWidth > button.clientWidth + 1,
    }));
    const horizontalOverflow = document.documentElement.scrollWidth > window.innerWidth + 1 ||
      document.body.scrollWidth > window.innerWidth + 1;
    return {
      status: document.querySelector('#status')?.textContent || '',
      viewport: { width: window.innerWidth, height: window.innerHeight },
      appGrid: rectFor('#app-grid'),
      targetPanel: rectFor('.target-panel'),
      controlPanel: rectFor('.control-panel'),
      previewPanel: rectFor('.preview-panel'),
      targetList: rectFor('#profile-targets'),
      logPanel: rectFor('.log-panel'),
      splitters: {
        targetsControls: rectFor('[data-splitter="targets-controls"]'),
        controlsPreview: rectFor('[data-splitter="controls-preview"]'),
        targetsLog: rectFor('[data-splitter="targets-log"]'),
        control0: rectFor('[data-splitter="control-0"]'),
        control1: rectFor('[data-splitter="control-1"]'),
        control2: rectFor('[data-splitter="control-2"]'),
        control3: rectFor('[data-splitter="control-3"]'),
      },
      controlGroups: [...document.querySelectorAll('.control-panel .control-group')].map((item) => {
        const rect = item.getBoundingClientRect();
        const style = getComputedStyle(item);
        return {
          title: item.querySelector('h2')?.textContent || '',
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          resize: style.resize,
          overflow: style.overflow,
          overflowX: style.overflowX,
          overflowY: style.overflowY,
        };
      }),
      firstControlGroup: styleFor('.control-panel .control-group:not(.run-group)'),
      targetButtons,
      horizontalOverflow,
      bodyResizeClass: document.body.classList.contains('is-resizing-layout'),
      storedLayout: (() => {
        try {
          return JSON.parse(localStorage.getItem('screen-watch-ocr-tauri:workbench-layout:v1') || '{}');
        } catch (_error) {
          return {};
        }
      })(),
    };
  })()`);
}

async function scrollProfileTargetsIntoView() {
  await evalJs(`(() => {
    const target = document.querySelector('#profile-targets') || document.querySelector('#profile-summary');
    target?.scrollIntoView({ block: 'center' });
    window.dispatchEvent(new Event('scroll'));
    return {
      scrollY: window.scrollY,
      targetTop: target?.getBoundingClientRect().top ?? null,
    };
  })()`);
  await sleep(500);
}

async function selectVisualSources() {
  return evalJs(`(() => {
    const monitorChecks = [...document.querySelectorAll('#monitors input[type="checkbox"]:not(:disabled)')];
    if (!monitorChecks.some((item) => item.checked) && monitorChecks[0]) {
      monitorChecks[0].checked = true;
      monitorChecks[0].dispatchEvent(new Event('change', { bubbles: true }));
    }
    const labels = [...document.querySelectorAll('#windows label')];
    const helperTitle = ${JSON.stringify(helperTitle)};
    const label = labels.find((item) => item.textContent.includes(helperTitle)) || labels[0];
    if (!label) {
      return { ok: false, reason: 'no window source labels' };
    }
    const checkbox = label.querySelector('input[type="checkbox"]');
    if (!checkbox.checked) {
      checkbox.checked = true;
      checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return {
      ok: true,
      selectedWindow: label.textContent,
      monitorCount: monitorChecks.length,
    };
  })()`);
}

async function selectOnlyHelperWindowSource() {
  return evalJs(`(() => {
    const monitorChecks = [...document.querySelectorAll('#monitors input[type="checkbox"]:not(:disabled)')];
    for (const checkbox of monitorChecks) {
      if (checkbox.checked) {
        checkbox.checked = false;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    const remembered = document.querySelector('#profile-use-remembered-windows');
    if (remembered && !remembered.checked) {
      remembered.checked = true;
      remembered.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const labels = [...document.querySelectorAll('#windows label')];
    const helperTitle = ${JSON.stringify(helperTitle)};
    const label = labels.find((item) => item.textContent.includes(helperTitle));
    if (!label) {
      return { ok: false, reason: 'helper window source not found' };
    }
    for (const item of labels) {
      const checkbox = item.querySelector('input[type="checkbox"]');
      const shouldCheck = item === label;
      if (checkbox && checkbox.checked !== shouldCheck) {
        checkbox.checked = shouldCheck;
        checkbox.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    return {
      ok: true,
      selectedWindow: label.textContent,
      monitorCount: monitorChecks.length,
    };
  })()`);
}

async function selectedProfileSourceCounts() {
  return evalJs(`(() => ({
    monitors: [...document.querySelectorAll('#monitors input[type="checkbox"]')].filter((item) => item.checked).length,
    windows: [...document.querySelectorAll('#windows input[type="checkbox"]')].filter((item) => item.checked).length,
  }))()`);
}

async function ensureOnlyHelperWindowSourceSelected(description) {
  const selected = await waitFor(async () => {
    const result = await selectOnlyHelperWindowSource();
    if (!result.ok) {
      return null;
    }
    const counts = await selectedProfileSourceCounts();
    return counts.windows > 0 && counts.monitors === 0
      ? { ...result, selectedCounts: counts }
      : null;
  }, `${description} helper window source selected`, 20000, 500);
  log(`${description} helper window source selected`, selected);
  return selected;
}

async function runSourcePreviewGate() {
  log("running source preview visual gate");
  await waitForReadyStatus();
  await clickSelector("#refresh-windows");
  await waitForReadyStatus();
  const selected = await waitFor(async () => {
    const result = await selectVisualSources();
    return result.ok ? result : null;
  }, "helper window source in app window list", 20000, 500);
  log("selected visual sources", selected);
  await evalJs(`(() => {
    document.querySelector('#source-previews')?.scrollIntoView({ block: 'center' });
    window.dispatchEvent(new Event('scroll'));
    return window.scrollY;
  })()`);
  await sleep(900);
  await clickSelector("#refresh-source-previews");
  await waitFor(async () => {
    const state = await sourcePreviewState();
    const hasScreen = state.cards.some((card) => card.key.startsWith("screen:"));
    const hasWindow = state.cards.some((card) => card.key.startsWith("app:"));
    const hasError = state.cards.some((card) => card.isError);
    const rendered = state.cards.every((card) => card.hasImage || card.usesDwm);
    return hasScreen && hasWindow && !hasError && rendered
      ? state
      : null;
  }, "screen and window preview cards without errors", 25000, 500);
  const firstState = await sourcePreviewState();
  const initialScreenshot = await captureScreenshot("webview-source-preview-initial");

  await resizeAppWindow(900, 620);
  await sleep(750);
  await evalJs(`(() => {
    const target = document.querySelector('#source-previews');
    const y = target.getBoundingClientRect().top + window.scrollY + 48;
    window.scrollTo(0, Math.max(0, y));
    window.dispatchEvent(new Event('scroll'));
    return { scrollY: window.scrollY, top: target.getBoundingClientRect().top };
  })()`);
  await sleep(750);
  const partialState = await sourcePreviewState();
  const partialScreenshot = await captureScreenshot("webview-source-preview-partial-scroll");
  await evalJs(`(() => {
    document.querySelector('#source-previews')?.scrollIntoView({ block: 'center' });
    window.dispatchEvent(new Event('scroll'));
    return window.scrollY;
  })()`);
  await sleep(750);
  await clickSelector("#refresh-source-previews");
  const restoredState = await waitFor(async () => {
    const state = await sourcePreviewState();
    const hasError = state.cards.some((card) => card.isError);
    const rendered = state.cards.every((card) => card.hasImage || card.usesDwm);
    return !hasError && rendered ? state : null;
  }, "restored source previews without errors", 25000, 500);
  const restoredScreenshot = await captureScreenshot("webview-source-preview-restored");

  const result = {
    status: "pass",
    selected,
    firstState,
    partialState,
    restoredState,
    screenshots: [initialScreenshot, partialScreenshot, restoredScreenshot],
  };
  gateResults.source = result;
  return result;
}

async function runPreviewContractGate() {
  if (!changingSource) {
    throw new Error("preview-contract requires --changing-source");
  }
  log("running changing-window preview contract gate");
  const helper = await waitFor(async () => {
    const windows = await evalJs("window.__TAURI_INTERNALS__.invoke('list_app_windows')");
    return windows.find((item) => item.title?.includes(helperTitle)) || null;
  }, "changing helper window enumerated", 20000, 250);

  // Only raise our isolated helper. Window preview prefers visible desktop
  // pixels, so another app covering the marker would invalidate this fixture.
  await runPowershell(`
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class PreviewContractWindow {
  [DllImport("user32.dll")]
  public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
}
"@
[PreviewContractWindow]::SetWindowPos([IntPtr]::new(${Number(helper.hwnd)}), [IntPtr]::new(-1), 0, 0, 0, 0, 0x0013) | Out-Null
`, "raise isolated changing helper");

  const invokePreview = () => waitFor(() => evalJs(`window.__TAURI_INTERNALS__.invoke('capture_window_preview_cached', {
    sourceKey: ${JSON.stringify(`contract:${helper.hwnd}`)},
    hwnd: ${Number(helper.hwnd)}
  })`), "window preview capture", 15000, 150);
  const first = await invokePreview();
  await sleep(1000);
  const second = await invokePreview();
  if (first.cached || second.cached) {
    throw new Error(`changing window preview unexpectedly reused a stale image (cached: ${first.cached}, ${second.cached})`);
  }
  if (first.width < 2 || first.height < 2 || first.width !== second.width || first.height !== second.height || first.sourceSignature !== second.sourceSignature) {
    throw new Error("window source geometry changed during content-only refresh");
  }
  const pngDimensions = async (dataUrl) => evalJs(`(() => {
    const data = ${JSON.stringify(dataUrl)}.split(',')[1];
    const bytes = Uint8Array.from(atob(data), (value) => value.charCodeAt(0));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return [view.getUint32(16), view.getUint32(20)];
  })()`);
  const firstBitmap = await pngDimensions(first.dataUrl);
  const secondBitmap = await pngDimensions(second.dataUrl);
  if (firstBitmap[0] > 1280 || firstBitmap[1] > 720 || secondBitmap[0] > 1280 || secondBitmap[1] > 720) {
    throw new Error(`preview bitmap exceeds 1280x720: ${firstBitmap} / ${secondBitmap}`);
  }
  if (first.dataUrl === second.dataUrl) {
    throw new Error("preview bitmap did not change when the source window content was changing");
  }
  const monitor = await evalJs("window.__TAURI_INTERNALS__.invoke('list_monitors').then((items) => items.find((item) => !item.isVirtual && item.width > 1280 && item.height > 720))");
  if (!monitor) throw new Error("preview-contract requires a monitor larger than 1280x720");
  const screen = await waitFor(() => evalJs(`window.__TAURI_INTERNALS__.invoke('capture_screen_region_preview', {
    left: ${monitor.left}, top: ${monitor.top}, width: ${monitor.width}, height: ${monitor.height}
  })`), "large screen preview capture", 15000, 150);
  const screenBitmap = await pngDimensions(screen.dataUrl);
  if (screen.width !== monitor.width || screen.height !== monitor.height || screenBitmap[0] > 1280 || screenBitmap[1] > 720) {
    throw new Error(`screen preview failed original-size/bitmap-size contract: ${screen.width}x${screen.height} / ${screenBitmap}`);
  }
  const result = {
    status: "pass",
    hwnd: helper.hwnd,
    sourceSize: [first.width, first.height],
    bitmapSize: [firstBitmap, secondBitmap],
    screenSourceSize: [screen.width, screen.height],
    screenBitmapSize: screenBitmap,
    refreshedAfterSourceChange: true,
  };
  gateResults.source = result;
  return result;
}

function pngBuffer(width, height, color) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function bmpBuffer(width, height, color) {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerBytes = 54;
  const buffer = Buffer.alloc(headerBytes + pixelBytes);
  buffer.write("BM", 0, "ascii");
  buffer.writeUInt32LE(buffer.length, 2);
  buffer.writeUInt32LE(headerBytes, 10);
  buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(height, 22);
  buffer.writeUInt16LE(1, 26);
  buffer.writeUInt16LE(24, 28);
  buffer.writeUInt32LE(0, 30);
  buffer.writeUInt32LE(pixelBytes, 34);
  buffer.writeInt32LE(2835, 38);
  buffer.writeInt32LE(2835, 42);

  for (let y = 0; y < height; y += 1) {
    const row = headerBytes + (height - 1 - y) * rowStride;
    for (let x = 0; x < width; x += 1) {
      const offset = row + x * 3;
      buffer[offset] = color[2];
      buffer[offset + 1] = color[1];
      buffer[offset + 2] = color[0];
    }
  }

  return buffer;
}

function writeJpegImage(file, width, height, color) {
  const script = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
$Spec = $env:SCREENWATCH_SMOKE_JPEG_SPEC | ConvertFrom-Json
$Path = [string]$Spec.path
$Width = [int]$Spec.width
$Height = [int]$Spec.height
$Red = [int]$Spec.color[0]
$Green = [int]$Spec.color[1]
$Blue = [int]$Spec.color[2]
$bitmap = New-Object System.Drawing.Bitmap($Width, $Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
try {
  $graphics.Clear([System.Drawing.Color]::FromArgb($Red, $Green, $Blue))
  $bitmap.Save($Path, [System.Drawing.Imaging.ImageFormat]::Jpeg)
} finally {
  $graphics.Dispose()
  $bitmap.Dispose()
}
`;
  const result = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        SCREENWATCH_SMOKE_JPEG_SPEC: JSON.stringify({ path: file, width, height, color }),
      },
    },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `failed to generate jpeg smoke input ${file}: ${result.stderr || result.stdout}`,
    );
  }
}

const WEBP_SMOKE_IMAGE_BASE64 =
  "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AA/vuUAAA=";

function writeWebpImage(file) {
  fs.writeFileSync(file, Buffer.from(WEBP_SMOKE_IMAGE_BASE64, "base64"));
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

let crcTable = null;
function crc32(buffer) {
  if (!crcTable) {
    crcTable = Array.from({ length: 256 }, (_, index) => {
      let c = index;
      for (let k = 0; k < 8; k += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      return c >>> 0;
    });
  }
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createInputImages() {
  ensureDir(inputDir);
  const specs = [
    { name: "target-red.png", format: "png", color: [210, 62, 62] },
    { name: "target-green.jpg", format: "jpeg", color: [45, 150, 95] },
    { name: "target-blue.jpeg", format: "jpeg", color: [55, 107, 210] },
    { name: "target-gold.bmp", format: "bmp", color: [218, 162, 48] },
    { name: "target-violet.webp", format: "webp" },
  ];
  return specs.map((spec) => {
    const file = path.join(inputDir, spec.name);
    if (spec.format === "png") {
      fs.writeFileSync(file, pngBuffer(96, 64, spec.color));
    } else if (spec.format === "bmp") {
      fs.writeFileSync(file, bmpBuffer(96, 64, spec.color));
    } else if (spec.format === "jpeg") {
      writeJpegImage(file, 96, 64, spec.color);
    } else if (spec.format === "webp") {
      writeWebpImage(file);
    } else {
      throw new Error(`unsupported smoke image format: ${spec.format}`);
    }
    return file;
  });
}

async function importProfileImages(imagePaths) {
  const pathText = imagePaths.join("\n");
  await evalJs(`(() => {
    const input = document.querySelector('#profile-import-paths');
    input.value = ${JSON.stringify(pathText)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#profile-add-paths').click();
    return true;
  })()`);
  return waitFor(async () => {
    const state = await galleryState();
    return state.cards.length >= imagePaths.length && state.status.startsWith("Ready -")
      ? state
      : null;
  }, "imported profile image targets", 25000, 500);
}

function profilePath() {
  return path.join(localAppData, "ScreenWatchOCR", "profiles", "profile_1.json");
}

function alertEvidenceState() {
  const dataDir = path.join(localAppData, "ScreenWatchOCR");
  const alertsPath = path.join(dataDir, "alerts.jsonl");
  const screenshotsDir = path.join(dataDir, "screenshots");
  const alertLines = fs.existsSync(alertsPath)
    ? fs.readFileSync(alertsPath, "utf8").split(/\r?\n/).filter(Boolean)
    : [];
  const screenshots = fs.existsSync(screenshotsDir)
    ? fs.readdirSync(screenshotsDir).filter((name) => name.toLowerCase().endsWith(".png"))
    : [];
  let profileTargets = [];
  if (fs.existsSync(profilePath())) {
    try {
      const profile = JSON.parse(fs.readFileSync(profilePath(), "utf8"));
      profileTargets = Array.isArray(profile.targets) ? profile.targets : [];
    } catch (_error) {
      profileTargets = [];
    }
  }
  return {
    alertsPath,
    screenshotsDir,
    alertLineCount: alertLines.length,
    alertLines,
    screenshotCount: screenshots.length,
    screenshots,
    profileHitCounts: profileTargets.map((target) =>
      Number(target.hit_count ?? target.hitCount ?? 0),
    ),
  };
}

function setFirstTargetHitCount(count) {
  const file = profilePath();
  const profile = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(profile.targets) && profile.targets[0]) {
    profile.targets[0].hit_count = count;
  }
  fs.writeFileSync(file, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
  return file;
}

async function waitForCardCount(count) {
  return waitFor(async () => {
    const state = await galleryState();
    return state.cards.length === count ? state : null;
  }, `${count} profile target card(s)`, 25000, 500);
}

async function captureProfileTargetForSmoke(description) {
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await ensureOnlyHelperWindowSourceSelected(`${description} capture attempt ${attempt}`);
    await waitFor(async () => {
      const state = await buttonState("#profile-capture-target");
      return state.exists && !state.disabled ? state : null;
    }, `${description} capture button ready`, 10000, 250);
    await clickSelector("#profile-capture-target");
    try {
      return await waitForCardCount(1);
    } catch (error) {
      lastError = error;
      const state = await evalJs(`(() => ({
        gallery: {
          status: document.querySelector('#status')?.textContent || '',
          summary: document.querySelector('#profile-summary')?.textContent || '',
          cards: document.querySelectorAll('.target-card').length,
        },
        captureButton: {
          exists: Boolean(document.querySelector('#profile-capture-target')),
          disabled: Boolean(document.querySelector('#profile-capture-target')?.disabled),
          text: document.querySelector('#profile-capture-target')?.textContent || '',
        },
        selectedSources: {
          monitors: [...document.querySelectorAll('#monitors input[type="checkbox"]')].filter((item) => item.checked).length,
          windows: [...document.querySelectorAll('#windows input[type="checkbox"]')].filter((item) => item.checked).length,
        },
      }))()`);
      log(`${description} capture attempt ${attempt} did not create a card`, state);
      if (attempt < 2) {
        await sleep(1000);
      }
    }
  }
  throw new Error(
    `${description} failed to capture a profile target after retry: ${lastError?.message || lastError}`,
  );
}

async function setMonitoringSmokeInputs() {
  await evalJs(`(() => {
    const setValue = (selector, value) => {
      const input = document.querySelector(selector);
      if (!input) return;
      input.value = value;
    };
    setValue('#profile-interval-ms', '500');
    setValue('#profile-cooldown', '0');
    setValue('#profile-threshold', '0.9');
    setValue('#profile-scales', '1.0');
    setValue('#profile-max-templates', '10');
    setValue('#profile-max-alerts', '10');
    const beep = document.querySelector('#profile-beep');
    if (beep) {
      beep.checked = false;
      // Persist one complete snapshot after all fields are set.
      beep.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  })()`);
  await waitFor(async () => {
    const uiReady = await evalJs(`(() => {
      return document.querySelector('#profile-interval-ms').value === '500' &&
        document.querySelector('#profile-cooldown').value === '0' &&
        !document.querySelector('#profile-beep').checked;
    })()`);
    if (!uiReady) return false;
    try {
      const profile = JSON.parse(fs.readFileSync(
        path.join(localAppData, 'ScreenWatchOCR', 'profiles', 'profile_1.json'), 'utf8',
      ));
      return profile.match?.interval_ms === 500 && profile.match?.cooldown === 0 &&
        profile.match?.beep === false && profile.match?.max_templates === 10;
    } catch (_error) {
      return false;
    }
  }, "monitoring settings persisted before scanning", 10000, 100);
}

async function clearAllProfileTargetsForSmoke() {
  await evalJs(`(() => {
    window.confirm = () => true;
    document.querySelector('#profile-clear-all')?.click();
    return true;
  })()`);
  await waitForCardCount(0);
  await waitForReadyStatus();
}

async function waitForMonitoringStart(description) {
  return waitFor(async () => {
    const state = await monitoringState();
    return state.buttonText === "停止监控" &&
      !state.buttonDisabled &&
      state.running &&
      state.generation > 0 &&
      state.tickCount > 0 &&
      state.hitCount > 0 &&
      state.progressRows.length > 0
      ? state
      : null;
  }, description, 35000, 500);
}

async function stopMonitoringFromUi(description) {
  const current = await monitoringState();
  if (current.buttonText === "开始监控" && !current.buttonDisabled && !current.running) {
    return current;
  }
  await clickSelector("#profile-monitor-start");
  return waitFor(async () => {
    const state = await monitoringState();
    return state.buttonText === "开始监控" && !state.buttonDisabled && !state.running
      ? state
      : null;
  }, description, 20000, 300);
}

function ocrLiteBoundaryConfig() {
  return {
    poll_interval_seconds: 0.12,
    cooldown_seconds: 0,
    window_apps: [
      {
        title: helperTitle,
        ordinal: 1,
      },
    ],
    targets: [
      {
        kind: "ocr_text",
        id: "ocr-lite-ready",
        name: "ocr-lite-ready",
        text: "READY",
        min_score: 0.5,
      },
    ],
    alarm: {
      beep: false,
      beep_seconds: 1,
      beep_volume: 0,
      save_dir: "screenshots",
      jsonl: "alerts.jsonl",
      max_alerts: 3,
    },
  };
}

async function setRawScanConfig(config) {
  await evalJs(`(() => {
    const input = document.querySelector('#scan-config');
    input.value = ${JSON.stringify(JSON.stringify(config, null, 2))};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('#scan-result').textContent = '';
    return input.value;
  })()`);
}

function assertEvidenceUnchanged(before, after, description) {
  if (
    before.alertLineCount !== after.alertLineCount ||
    before.screenshotCount !== after.screenshotCount
  ) {
    throw new Error(`${description} wrote unexpected evidence: ${JSON.stringify({ before, after })}`);
  }
}

function isOcrLiteBoundaryError(state) {
  const text = `${state.status}\n${state.resultText}`;
  return text.includes("OCR target requires an available OCR backend") &&
    text.includes("lite build: OCR module disabled");
}

async function runOcrLiteBoundaryGate() {
  log("running OCR lite boundary gate");
  await waitForReadyStatus();
  await clickSelector("#refresh-windows");
  await waitForReadyStatus();
  const selected = await waitFor(async () => {
    const result = await selectOnlyHelperWindowSource();
    return result.ok ? result : null;
  }, "helper window source for OCR lite boundary", 20000, 500);

  const config = ocrLiteBoundaryConfig();
  const beforeEvidence = alertEvidenceState();
  await setRawScanConfig(config);
  await clickSelector("#scan-once");
  const scanErrorState = await waitFor(async () => {
    const state = await rawConfigState();
    return isOcrLiteBoundaryError(state) ? state : null;
  }, "one-shot OCR lite boundary error", 10000, 250);
  const afterScanEvidence = alertEvidenceState();
  assertEvidenceUnchanged(beforeEvidence, afterScanEvidence, "one-shot OCR lite boundary");
  const scanScreenshot = await captureScreenshot("ocr-lite-boundary-scan-error");

  await setRawScanConfig(config);
  await clickSelector("#monitor-start");
  const monitorErrorState = await waitFor(async () => {
    const state = await rawConfigState();
    return isOcrLiteBoundaryError(state) &&
      state.profileMonitorButton.text === "开始监控" &&
      !state.profileMonitorButton.disabled
      ? state
      : null;
  }, "monitoring OCR lite boundary error and restored button", 10000, 250);
  const afterMonitorEvidence = alertEvidenceState();
  assertEvidenceUnchanged(afterScanEvidence, afterMonitorEvidence, "monitoring OCR lite boundary");

  await clickSelector("#monitor-status");
  const stoppedState = await waitFor(async () => {
    const state = await monitoringState();
    return !state.running &&
      state.buttonText === "开始监控" &&
      !state.buttonDisabled
      ? state
      : null;
  }, "monitoring status remains stopped after OCR lite boundary", 10000, 250);
  const monitorScreenshot = await captureScreenshot("ocr-lite-boundary-monitor-error");

  const result = {
    status: "pass",
    selected,
    config,
    scanErrorState,
    monitorErrorState,
    stoppedState,
    beforeEvidence,
    afterScanEvidence,
    afterMonitorEvidence,
    screenshots: [scanScreenshot, monitorScreenshot],
  };
  gateResults.ocrLiteBoundary = result;
  return result;
}

async function legacyProfileUiState() {
  return evalJs(`(() => {
    const parseJson = (selector) => {
      const text = document.querySelector(selector)?.textContent || '';
      try {
        return text.trim() ? JSON.parse(text) : null;
      } catch (_error) {
        return null;
      }
    };
    const monitorChecks = [...document.querySelectorAll('#monitors input[type="checkbox"]:not(:disabled)')];
    const windowRows = [...document.querySelectorAll('#windows label')].map((label) => ({
      text: label.textContent || '',
      checked: Boolean(label.querySelector('input[type="checkbox"]')?.checked),
    }));
    return {
      status: document.querySelector('#status')?.textContent || '',
      summary: document.querySelector('#profile-summary')?.textContent || '',
      profileResult: parseJson('#profile-result'),
      scanResult: parseJson('#scan-result'),
      cards: [...document.querySelectorAll('.target-card')].map((card) => ({
        title: card.querySelector('.target-text strong')?.textContent || '',
        disabled: card.classList.contains('is-disabled'),
        hasImage: card.querySelector('.target-thumb')?.classList.contains('has-image') || false,
        hitCount: Number(card.querySelector('.target-hit-badge')?.textContent || 0),
      })),
      form: {
        rememberedWindows: Boolean(document.querySelector('#profile-use-remembered-windows')?.checked),
        monitorCheckedCount: monitorChecks.filter((item) => item.checked).length,
        selectedWindows: windowRows.filter((item) => item.checked).map((item) => item.text),
        windowRows,
        left: document.querySelector('#profile-region-left')?.value || '',
        top: document.querySelector('#profile-region-top')?.value || '',
        width: document.querySelector('#profile-region-width')?.value || '',
        height: document.querySelector('#profile-region-height')?.value || '',
        threshold: document.querySelector('#profile-threshold')?.value || '',
        scales: document.querySelector('#profile-scales')?.value || '',
        intervalMs: document.querySelector('#profile-interval-ms')?.value || '',
        cooldown: document.querySelector('#profile-cooldown')?.value || '',
        beep: Boolean(document.querySelector('#profile-beep')?.checked),
        beepSeconds: document.querySelector('#profile-beep-seconds')?.value || '',
        beepVolume: document.querySelector('#profile-beep-volume')?.value || '',
        maxTemplates: document.querySelector('#profile-max-templates')?.value || '',
        maxAlerts: document.querySelector('#profile-max-alerts')?.value || '',
      },
    };
  })()`);
}

function legacyProfileFileState() {
  const profileFile = profilePath();
  const profile = JSON.parse(fs.readFileSync(profileFile, "utf8").replace(/^\uFEFF/, ""));
  return {
    profileFile,
    profile,
    targetCount: Array.isArray(profile.targets) ? profile.targets.length : 0,
    targetHitCounts: Array.isArray(profile.targets)
      ? profile.targets.map((target) => Number(target.hit_count ?? target.hitCount ?? 0))
      : [],
    legacyProfileNote: profile.legacyProfileNote || "",
    legacyTargetNote: profile.targets?.[0]?.legacyTargetNote || "",
    windows: Array.isArray(profile.windows) ? profile.windows : [],
    match: profile.match || {},
  };
}

async function runLegacyProfileGate() {
  log("running legacy Python profile end-to-end gate");
  await waitForReadyStatus();
  await clickSelector("#refresh-windows");
  await waitForReadyStatus();
  await clickSelector("#profile-load");
  const loadedState = await waitFor(async () => {
    const state = await legacyProfileUiState();
    const selectedHelper = state.form.selectedWindows.some((text) =>
      text.includes(helperTitle),
    );
    return state.cards.length === 1 &&
      state.form.rememberedWindows &&
      state.form.monitorCheckedCount === 0 &&
      selectedHelper &&
      state.form.intervalMs === "450" &&
      state.form.cooldown === "0" &&
      state.form.beep === false &&
      state.form.maxTemplates === "10" &&
      state.form.maxAlerts === "9"
      ? state
      : null;
  }, "legacy Python profile restored into the visible UI", 25000, 500);
  await scrollProfileTargetsIntoView();
  const preparedScreenshot = await captureScreenshot("legacy-profile-loaded");

  await clickSelector("#profile-scan-once");
  const scanHitState = await waitFor(async () => {
    const state = await scanState();
    const evidence = alertEvidenceState();
    const profileFile = legacyProfileFileState();
    return state.hitCount > 0 &&
      state.windowResultCount > 0 &&
      state.skippedWindows === 0 &&
      state.skippedWindowApps === 0 &&
      evidence.alertLineCount > 0 &&
      evidence.screenshotCount > 0 &&
      evidence.profileHitCounts.some((count) => count > 0) &&
      profileFile.legacyProfileNote === "preserve profile fields" &&
      profileFile.legacyTargetNote === "preserve target fields"
      ? { state, evidence, profileFile }
      : null;
  }, "legacy profile one-shot scan hit and evidence", 30000, 500);
  await scrollProfileTargetsIntoView();
  const scanScreenshot = await captureScreenshot("legacy-profile-scan-hit");

  await clickSelector("#profile-monitor-start");
  const monitorStartState = await waitForMonitoringStart(
    "legacy profile monitoring start with hits",
  );
  const monitorProgressState = await waitFor(async () => {
    const state = await monitoringState();
    return state.progressRows.length >= 2 &&
      state.tickCount > monitorStartState.tickCount &&
      state.hitCount > monitorStartState.hitCount
      ? state
      : null;
  }, "legacy profile monitoring progress rows", 20000, 500);
  const monitorScreenshot = await captureScreenshot("legacy-profile-monitoring");
  const monitorStopState = await stopMonitoringFromUi("legacy profile monitoring stop");
  const finalProfileFile = legacyProfileFileState();

  const result = {
    status: "pass",
    fixture: stageLegacyFixture,
    loadedState,
    scanHitState,
    monitorStartState,
    monitorProgressState,
    monitorStopState,
    finalProfileFile,
    screenshots: [preparedScreenshot, scanScreenshot, monitorScreenshot],
  };
  gateResults.legacyProfile = result;
  return result;
}

async function ensureHelperWindowStarted() {
  if (!helperProcess || helperProcess.killed) {
    helperProcess = startHelperWindow();
    await sleep(1200);
  }
  return helperProcess;
}

async function runLegacyLateWindowGate() {
  log("running legacy late-start remembered app-window gate");
  await waitForReadyStatus();
  await clickSelector("#profile-load");
  const loadedWithoutWindowState = await waitFor(async () => {
    const state = await legacyProfileUiState();
    return state.cards.length === 1 &&
      state.form.rememberedWindows &&
      state.form.monitorCheckedCount === 0 &&
      state.form.selectedWindows.length === 0 &&
      state.form.intervalMs === "450" &&
      state.form.cooldown === "0" &&
      state.form.beep === false
      ? state
      : null;
  }, "legacy profile loaded before remembered app window starts", 25000, 500);
  await scrollProfileTargetsIntoView();
  const loadedScreenshot = await captureScreenshot("legacy-late-window-loaded-missing");

  await clickSelector("#profile-scan-once");
  let lastMissingWindowScanState = null;
  const missingWindowScanState = await waitFor(async () => {
    const state = await scanState();
    lastMissingWindowScanState = state;
    return state.hitCount === 0 &&
      state.skippedWindowApps === 1 &&
      state.status.includes("缺失 1 个应用窗口")
      ? state
      : null;
  }, "legacy remembered app source remains runnable while window is absent", 25000, 500).catch((error) => {
    throw new Error(
      `${error.message}; last scan state: ${JSON.stringify(lastMissingWindowScanState)}`,
    );
  });

  await ensureHelperWindowStarted();
  await sleep(1500);
  const helperAppeared = {
    pid: helperProcess?.pid || null,
    title: helperTitle,
    uiWindowListRefreshed: false,
  };

  await clickSelector("#profile-scan-once");
  const scanHitState = await waitFor(async () => {
    const state = await scanState();
    const evidence = alertEvidenceState();
    const profileFile = legacyProfileFileState();
    return state.hitCount > 0 &&
      state.windowResultCount > 0 &&
      state.skippedWindowApps === 0 &&
      evidence.alertLineCount > 0 &&
      evidence.screenshotCount > 0 &&
      evidence.profileHitCounts.some((count) => count > 0) &&
      profileFile.legacyProfileNote === "preserve profile fields" &&
      profileFile.legacyTargetNote === "preserve target fields"
      ? { state, evidence, profileFile }
      : null;
  }, "legacy remembered app scan resolves late-start window without reselecting", 30000, 500);
  await scrollProfileTargetsIntoView();
  const scanScreenshot = await captureScreenshot("legacy-late-window-scan-hit");

  await clickSelector("#profile-monitor-start");
  const monitorStartState = await waitForMonitoringStart(
    "legacy remembered app monitoring resolves late-start window",
  );
  const monitorProgressState = await waitFor(async () => {
    const state = await monitoringState();
    return state.progressRows.length >= 2 &&
      state.tickCount > monitorStartState.tickCount &&
      state.hitCount > monitorStartState.hitCount &&
      state.session?.skippedWindowApps === 0
      ? state
      : null;
  }, "legacy late-start monitoring progress rows", 20000, 500);
  const monitorScreenshot = await captureScreenshot("legacy-late-window-monitoring");
  const monitorStopState = await stopMonitoringFromUi("legacy late-start monitoring stop");

  const result = {
    status: "pass",
    fixture: stageLegacyFixture,
    loadedWithoutWindowState,
    missingWindowScanState,
    helperAppeared,
    scanHitState,
    monitorStartState,
    monitorProgressState,
    monitorStopState,
    screenshots: [loadedScreenshot, scanScreenshot, monitorScreenshot],
  };
  gateResults.legacyLateWindow = result;
  return result;
}

async function runOneShotScanGate() {
  log("running profile one-shot scan gate");
  await waitForReadyStatus();
  await clickSelector("#refresh-windows");
  await waitForReadyStatus();
  const selected = await waitFor(async () => {
    const result = await selectOnlyHelperWindowSource();
    return result.ok ? result : null;
  }, "exclusive helper window source for one-shot scan", 20000, 500);
  await clearAllProfileTargetsForSmoke();
  const capturedTargetState = await captureProfileTargetForSmoke("one-shot scan");
  await setMonitoringSmokeInputs();
  await scrollProfileTargetsIntoView();
  const preparedScreenshot = await captureScreenshot("profile-one-shot-scan-prepared");

  await clickSelector("#profile-scan-once");
  const hitState = await waitFor(async () => {
    const state = await scanState();
    const cardHit = state.cards.some((card) => card.hitCount > 0);
    return state.hitCount > 0 &&
      state.windowResultCount > 0 &&
      state.skippedWindows === 0 &&
      state.skippedWindowApps === 0 &&
      state.scanRows.length > 0 &&
      cardHit
      ? state
      : null;
  }, "profile one-shot scan hit through visible UI", 30000, 500);

  const evidenceState = await waitFor(async () => {
    const state = alertEvidenceState();
    const profileHit = state.profileHitCounts.some((count) => count > 0);
    return state.alertLineCount > 0 && state.screenshotCount > 0 && profileHit
      ? state
      : null;
  }, "one-shot scan alert evidence files", 10000, 250);
  await scrollProfileTargetsIntoView();
  const hitScreenshot = await captureScreenshot("profile-one-shot-scan-hit");

  const result = {
    status: "pass",
    selected,
    capturedTargetState,
    hitState,
    evidenceState,
    screenshots: [preparedScreenshot, hitScreenshot],
  };
  gateResults.scan = result;
  return result;
}

async function runMonitoringGate() {
  log("running profile monitoring restart gate");
  await waitForReadyStatus();
  await clickSelector("#refresh-windows");
  await waitForReadyStatus();
  const selected = await waitFor(async () => {
    const result = await selectOnlyHelperWindowSource();
    return result.ok ? result : null;
  }, "exclusive helper window source", 20000, 500);
  await clearAllProfileTargetsForSmoke();
  const capturedTargetState = await captureProfileTargetForSmoke("monitoring restart");
  await setMonitoringSmokeInputs();
  await scrollProfileTargetsIntoView();
  const preparedScreenshot = await captureScreenshot("profile-monitoring-prepared");

  await clickSelector("#profile-monitor-start");
  const firstRunState = await waitForMonitoringStart("first monitoring run with hits");
  await sleep(2200);
  const firstProgressState = await waitFor(async () => {
    const state = await monitoringState();
    return state.progressRows.length >= 2 && state.tickCount > firstRunState.tickCount
      ? state
      : null;
  }, "heartbeat progress log rows during first run", 15000, 500);
  const firstRunScreenshot = await captureScreenshot("profile-monitoring-running");
  const firstStopState = await stopMonitoringFromUi("first monitoring stop");

  await sleep(100);
  await clickSelector("#profile-monitor-start");
  const secondRunState = await waitForMonitoringStart("second monitoring run after stop");
  if (secondRunState.generation <= firstRunState.generation) {
    throw new Error(`monitoring restart reused stale generation ${secondRunState.generation} after ${firstRunState.generation}`);
  }
  const secondProgressState = await waitFor(async () => {
    const state = await monitoringState();
    return state.progressRows.length > firstProgressState.progressRows.length &&
      state.tickCount > secondRunState.tickCount
      ? state
      : null;
  }, "heartbeat progress log rows during second run", 15000, 500);
  const secondStopState = await stopMonitoringFromUi("second monitoring stop");

  const result = {
    status: "pass",
    selected,
    capturedTargetState,
    firstRunState,
    firstProgressState,
    firstStopState,
    secondRunState,
    secondProgressState,
    secondStopState,
    screenshots: [preparedScreenshot, firstRunScreenshot],
  };
  gateResults.monitoring = result;
  return result;
}

function monitoringSample(elapsedMs, state) {
  return {
    elapsedMs,
    generation: state.generation,
    hitCount: state.hitCount,
    progressRows: state.progressRows.length,
    status: state.status,
    tickCount: state.tickCount,
  };
}

async function runMonitoringSoakGate() {
  log(`running profile monitoring soak gate for ${monitoringSoakMs}ms`);
  await waitForReadyStatus();
  await clickSelector("#refresh-windows");
  await waitForReadyStatus();
  const selected = await waitFor(async () => {
    const result = await selectOnlyHelperWindowSource();
    return result.ok ? result : null;
  }, "exclusive helper window source for monitoring soak", 20000, 500);
  await clearAllProfileTargetsForSmoke();
  const capturedTargetState = await captureProfileTargetForSmoke("monitoring soak");
  await setMonitoringSmokeInputs();
  await scrollProfileTargetsIntoView();
  const preparedScreenshot = await captureScreenshot("profile-monitoring-soak-prepared");

  let monitorStarted = false;
  let stoppedState = null;
  let minimized = false;
  let hiddenAtUtc = null;
  let hiddenPreviewCalls = null;
  try {
    await evalJs(`(() => {
      window.__soakControlTrace = [];
      window.__soakPreviewCalls = 0;
      const record = (entry) => {
        window.__soakControlTrace.push({ time: Date.now(), ...entry });
        if (window.__soakControlTrace.length > 64) window.__soakControlTrace.shift();
      };
      // Tauri defines invoke as non-writable; trace its fetch transport instead.
      const originalFetch = window.fetch;
      window.fetch = function(input, ...args) {
        let command = '';
        try {
          const url = new URL(typeof input === 'string' ? input : input.url);
          if (url.hostname === 'ipc.localhost') command = decodeURIComponent(url.pathname.slice(1));
        } catch (_error) { }
        if (command === 'sync_dwm_preview' || /^capture_.*_preview/.test(command)) {
          window.__soakPreviewCalls += 1;
        }
        if (/^(start_.*monitoring|stop_monitoring)/.test(command)) {
          record({ command, stack: new Error().stack });
        }
        const response = originalFetch.call(this, input, ...args);
        if (command === 'plugin:window|is_visible' || command === 'plugin:window|is_minimized') {
          response.then((value) => value.clone().text()).then((body) => {
            record({ visibilityCommand: command, result: body });
          }).catch((error) => record({ visibilityCommand: command, error: String(error) }));
        }
        return response;
      };
      document.addEventListener('click', (event) => {
        const button = event.target.closest?.('button');
        if (button?.id.includes('monitor')) {
          record({ click: button.id, trusted: event.isTrusted });
        }
      }, true);
      return true;
    })()`);
    await clickSelector("#profile-monitor-start");
    const startState = await waitForMonitoringStart("monitoring soak start with hits");
    monitorStarted = true;
    await startResourceSampler();
    await evalJs(`(() => {
      window.__soakGalleryNodes = [...document.querySelectorAll('#profile-targets .target-card')]
        .map((card) => ({ card, image: card.querySelector('img'), src: card.querySelector('img')?.src }));
      return window.__soakGalleryNodes.length;
    })()`);
    const initialDom = await cdp.send("Memory.getDOMCounters");
    const initialHeap = await cdp.send("Runtime.getHeapUsage");
    const startedAt = Date.now();
    const samples = [monitoringSample(0, startState)];
    let midScreenshot = null;
    let capturedMidpoint = false;
    while (Date.now() - startedAt < monitoringSoakMs) {
      const remaining = monitoringSoakMs - (Date.now() - startedAt);
      await sleep(Math.max(250, Math.min(2000, remaining)));
      const state = await monitoringState();
      const elapsedMs = Date.now() - startedAt;
      if (
        state.buttonText !== "停止监控" ||
        state.buttonDisabled ||
        !state.running ||
        state.generation !== startState.generation
      ) {
        const controls = await evalJs("window.__soakControlTrace");
        throw new Error(`monitoring soak became unhealthy at ${elapsedMs}ms: ${JSON.stringify({
          ...monitoringSample(elapsedMs, state), running: state.running,
          buttonText: state.buttonText, buttonDisabled: state.buttonDisabled,
          session: state.session, recentLogs: state.logRows.slice(0, 5), controls,
        })}`);
      }
      samples.push(monitoringSample(elapsedMs, state));
      if (minimized && (await evalJs("window.__soakPreviewCalls")) !== hiddenPreviewCalls) {
        throw new Error("preview requests continued while the app was minimized");
      }
      if (!capturedMidpoint && elapsedMs >= monitoringSoakMs / 2) {
        if (!minimized) midScreenshot = await captureScreenshot("profile-monitoring-soak-mid");
        capturedMidpoint = true;
      }
      if (!minimized && hideAfterMs !== null && elapsedMs >= hideAfterMs) {
        await setAppMinimized(true);
        minimized = true;
        hiddenAtUtc = new Date().toISOString();
        hiddenPreviewCalls = await evalJs("window.__soakPreviewCalls");
        log("monitoring soak continues with the app minimized", { hiddenAtUtc });
      }
    }

    const endState = await monitoringState();
    const tickDelta = endState.tickCount - startState.tickCount;
    const hitDelta = endState.hitCount - startState.hitCount;
    const progressDelta = endState.progressRows.length - startState.progressRows.length;
    const distinctTickCounts = new Set(samples.map((sample) => sample.tickCount)).size;
    const minTickDelta = Math.max(6, Math.floor(monitoringSoakMs / 3000));
    const minDistinctTicks = Math.max(4, Math.floor(monitoringSoakMs / 6000));
    if (tickDelta < minTickDelta) {
      throw new Error(`monitoring soak tick delta ${tickDelta} below expected ${minTickDelta}`);
    }
    if (hitDelta < minTickDelta) {
      throw new Error(`monitoring soak hit delta ${hitDelta} below expected ${minTickDelta}`);
    }
    if (distinctTickCounts < minDistinctTicks) {
      throw new Error(`monitoring soak distinct tick samples ${distinctTickCounts} below expected ${minDistinctTicks}`);
    }
    if (progressDelta < Math.min(8, minTickDelta)) {
      throw new Error(`monitoring soak progress log delta ${progressDelta} below expected ${Math.min(8, minTickDelta)}`);
    }
    const finalDom = await cdp.send("Memory.getDOMCounters");
    const finalHeap = await cdp.send("Runtime.getHeapUsage");
    const galleryStable = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#profile-targets .target-card')];
      return cards.length > 0 && cards.length === window.__soakGalleryNodes.length &&
        window.__soakGalleryNodes.every((item, index) => item.card === cards[index] &&
          item.image === cards[index].querySelector('img') && item.image?.src === item.src);
    })()`);
    if (!galleryStable) throw new Error("hit-count flush replaced gallery cards or thumbnails");
    // Preserve the completed monitoring evidence if a later restore/cleanup
    // assertion fails, instead of reporting an empty gate after a long run.
    gateResults.monitoringSoak = {
      status: "monitoring-complete-awaiting-restore",
      durationMs: monitoringSoakMs, changingSource, hiddenAtUtc, hiddenPreviewCalls,
      galleryStable, tickDelta, hitDelta, progressDelta, distinctTickCounts,
      startState: monitoringSample(0, startState),
      endState: monitoringSample(Date.now() - startedAt, endState),
      dom: { initial: initialDom, final: finalDom },
      heap: { initial: initialHeap, final: finalHeap },
      resourceSamplesPath,
      controls: await evalJs("window.__soakControlTrace"),
    };
    if (minimized) {
      await setAppMinimized(false);
      minimized = false;
    }
    const runningScreenshot = await captureScreenshot("profile-monitoring-soak-running");
    stoppedState = await stopMonitoringFromUi("monitoring soak stop");
    monitorStarted = false;
    const resources = await stopResourceSampler();

    const result = {
      status: "pass",
      selected,
      capturedTargetState,
      durationMs: monitoringSoakMs,
      changingSource,
      hiddenAtUtc,
      hiddenPreviewCalls,
      controls: await evalJs("window.__soakControlTrace"),
      galleryStable,
      dom: { initial: initialDom, final: finalDom },
      heap: { initial: initialHeap, final: finalHeap },
      startState,
      endState,
      stoppedState,
      tickDelta,
      hitDelta,
      progressDelta,
      distinctTickCounts,
      samples,
      resources,
      screenshots: [
        preparedScreenshot,
        ...(midScreenshot ? [midScreenshot] : []),
        runningScreenshot,
      ],
    };
    gateResults.monitoringSoak = result;
    return result;
  } finally {
    if (minimized) {
      try {
        await setAppMinimized(false);
      } catch (error) {
        log(`monitoring soak cleanup restore failed: ${error.message || error}`);
      }
    }
    if (monitorStarted) {
      try {
        await stopMonitoringFromUi("monitoring soak cleanup stop");
      } catch (error) {
        log(`monitoring soak cleanup stop failed: ${error.message || error}`);
      }
    }
  }
}

async function runLayoutGate() {
  log("running resizable layout visual gate");
  await waitForReadyStatus();
  await resizeAppWindow(1120, 820);
  await resetStoredWorkbenchLayoutForSmoke();
  await sleep(700);
  const initialState = await layoutState();
  if (initialState.viewport.width < 961) {
    throw new Error(`layout gate requires desktop viewport, got ${initialState.viewport.width}`);
  }
  if (initialState.horizontalOverflow) {
    throw new Error("initial layout has horizontal overflow");
  }
  const missingSplitters = Object.entries(initialState.splitters)
    .filter(([_name, rect]) => !rect || rect.width <= 0 || rect.height <= 0)
    .map(([name]) => name);
  if (missingSplitters.length > 0) {
    throw new Error(`expected all workbench splitters to be present, missing ${missingSplitters.join(", ")}`);
  }

  await dragSelector('[data-splitter="targets-controls"]', { dx: 78, dy: 0 });
  const afterTargetsControls = await waitFor(async () => {
    const state = await layoutState();
    return state.targetPanel.width >= initialState.targetPanel.width + 45 &&
      state.controlPanel.width <= initialState.controlPanel.width - 35 &&
      !state.horizontalOverflow
      ? state
      : null;
  }, "targets/settings splitter drag changed column widths", 8000, 250);

  await dragSelector('[data-splitter="controls-preview"]', { dx: 56, dy: 0 });
  const afterControlsPreview = await waitFor(async () => {
    const state = await layoutState();
    return state.controlPanel.width >= afterTargetsControls.controlPanel.width + 25 &&
      state.previewPanel.width <= afterTargetsControls.previewPanel.width - 20 &&
      !state.horizontalOverflow
      ? state
      : null;
  }, "settings/preview splitter drag changed column widths", 8000, 250);

  await dragSelector('[data-splitter="targets-log"]', { dx: 0, dy: 54 });
  const afterTargetsLog = await waitFor(async () => {
    const state = await layoutState();
    return state.targetList.height >= afterControlsPreview.targetList.height + 35 &&
      state.logPanel.height <= afterControlsPreview.logPanel.height - 30 &&
      !state.horizontalOverflow
      ? state
      : null;
  }, "target list/log splitter drag changed row heights", 8000, 250);

  const firstControlBefore = afterTargetsLog.controlGroups[0];
  const secondControlBefore = afterTargetsLog.controlGroups[1];
  await dragSelector('[data-splitter="control-0"]', { dx: 0, dy: 42 });
  const afterControlSplitter = await waitFor(async () => {
    const state = await layoutState();
    const first = state.controlGroups[0];
    const second = state.controlGroups[1];
    return first.height >= firstControlBefore.height + 25 &&
      second.height <= secondControlBefore.height - 20 &&
      !state.horizontalOverflow
      ? state
      : null;
  }, "control panel splitter drag changed group heights", 8000, 250);

  const screenshot = await captureScreenshot("webview-layout-resized");
  const result = {
    status: "pass",
    initialState,
    afterTargetsControls,
    afterControlsPreview,
    afterTargetsLog,
    afterControlSplitter,
    measurements: {
      targetPanelWidthDelta:
        afterTargetsControls.targetPanel.width - initialState.targetPanel.width,
      controlPanelWidthDelta:
        afterControlsPreview.controlPanel.width - afterTargetsControls.controlPanel.width,
      targetListHeightDelta:
        afterTargetsLog.targetList.height - afterControlsPreview.targetList.height,
      firstControlGroupHeightDelta:
        afterControlSplitter.controlGroups[0].height - firstControlBefore.height,
      secondControlGroupHeightDelta:
        afterControlSplitter.controlGroups[1].height - secondControlBefore.height,
    },
    screenshots: [screenshot],
  };
  gateResults.layout = result;
  return result;
}

async function runGalleryGate() {
  log("running template gallery visual gate");
  await waitForReadyStatus();
  await resizeAppWindow(1120, 820);
  await evalJs(`(() => {
    window.scrollTo(0, 0);
    window.dispatchEvent(new Event('scroll'));
    return window.scrollY;
  })()`);
  await sleep(500);
  await clearAllProfileTargetsForSmoke();
  const images = createInputImages();
  const importedCount = images.length;
  const importedState = await importProfileImages(images);
  assertCompactTargetGallery(importedState, "gallery import");
  setFirstTargetHitCount(7);
  await clickSelector("#profile-load");
  await waitForCardCount(importedCount);
  await scrollProfileTargetsIntoView();
  const importedScreenshot = await captureScreenshot("template-gallery-imported");

  await evalJs(`document.querySelector('.target-card .target-enable-check')?.click()`);
  const toggledOffState = await waitFor(async () => {
    const state = await galleryState();
    return state.cards.some((card) => card.disabled) ? state : null;
  }, "one disabled target", 20000, 500);

  await clickSelector("#profile-toggle-all");
  await waitFor(async () => {
    const state = await galleryState();
    return state.cards.length === importedCount && state.status.includes("启用") ? state : null;
  }, "toggle-all profile status", 20000, 500);

  await evalJs(`(() => {
    const cards = [...document.querySelectorAll('.target-card')];
    const firstDown = cards[0]?.querySelectorAll('.target-actions button')[1];
    firstDown?.click();
    return true;
  })()`);
  await sleep(800);
  const rowButtonState = await galleryState();

  await evalJs(`(() => {
    const cards = [...document.querySelectorAll('.target-card')];
    const from = cards[0];
    const to = cards[cards.length - 1];
    const data = new DataTransfer();
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data }));
    const rect = to.getBoundingClientRect();
    to.dispatchEvent(new DragEvent('dragover', { bubbles: true, dataTransfer: data, clientY: rect.bottom - 3 }));
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: data, clientY: rect.bottom - 3 }));
    from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
    return true;
  })()`);
  await sleep(1000);
  const dragDropState = await galleryState();
  await scrollProfileTargetsIntoView();
  const reorderedScreenshot = await captureScreenshot("template-gallery-reordered");

  await scrollProfileTargetsIntoView();
  await evalJs(`(() => {
    const card = document.querySelector('.target-card');
    const rect = card.getBoundingClientRect();
    card.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + 24,
      clientY: rect.top + 24,
    }));
    return true;
  })()`);
  const contextState = await waitFor(async () => {
    const state = await galleryState();
    return state.menuVisible ? state : null;
  }, "target context menu", 10000, 250);
  const contextScreenshot = await captureScreenshot("template-gallery-context-menu");

  await evalJs(`(() => {
    const buttons = [...document.querySelectorAll('.target-menu button')];
    const clear = buttons.find((button) => button.textContent.includes('清零'));
    clear?.click();
    return Boolean(clear);
  })()`);
  await sleep(800);
  const clearedHitsState = await galleryState();

  await evalJs(`(() => {
    window.confirm = () => true;
    const card = document.querySelector('.target-card');
    const buttons = [...card.querySelectorAll('.target-actions button')];
    const del = buttons.find((button) => button.textContent === '删除');
    del?.click();
    return Boolean(del);
  })()`);
  const afterDeleteState = await waitForCardCount(importedCount - 1);

  await evalJs(`(() => {
    window.confirm = () => true;
    document.querySelector('#profile-clear-all')?.click();
    return true;
  })()`);
  const afterClearState = await waitForCardCount(0);
  await scrollProfileTargetsIntoView();
  const clearedScreenshot = await captureScreenshot("template-gallery-cleared");

  await selectVisualSources();
  const capturedTargetState = await captureProfileTargetForSmoke("template gallery source capture");
  await scrollProfileTargetsIntoView();
  const capturedScreenshot = await captureScreenshot("template-gallery-captured-source");

  const result = {
    status: "pass",
    images,
    profilePath: profilePath(),
    importedState,
    toggledOffState,
    rowButtonState,
    dragDropState,
    contextState,
    clearedHitsState,
    afterDeleteState,
    afterClearState,
    capturedTargetState,
    screenshots: [
      importedScreenshot,
      reorderedScreenshot,
      contextScreenshot,
      clearedScreenshot,
      capturedScreenshot,
    ],
  };
  gateResults.gallery = result;
  return result;
}

async function runClipboardPasteGate() {
  log("running clipboard paste visual gate");
  await waitForReadyStatus();
  const images = createInputImages();
  const clipboard = await ensureClipboardSession();
  try {
    await clearAllProfileTargetsForSmoke();
    const imageClipboardState = await clipboard.setImage(images[0]);
    log("set clipboard bitmap image", imageClipboardState);
    const imageClickResult = await clickSelector("#profile-paste-images");
    log("clicked paste-images button", { ok: imageClickResult });
    let imagePasteState = null;
    try {
      imagePasteState = await waitFor(async () => {
        const state = await galleryState();
        if (
          state.status.includes("剪贴板") ||
          state.status.includes("cannot decode") ||
          state.status.includes("cannot open clipboard")
        ) {
          throw new Error(`clipboard bitmap paste failed with UI state: ${JSON.stringify(state)}`);
        }
        const card = state.cards[0];
        return state.cards.length === 1 &&
          state.status.includes("导入 1 张") &&
          card?.hasImage &&
          card?.thumb?.width > 0 &&
          card?.thumb?.height > 0
          ? state
          : null;
      }, "clipboard bitmap image paste through visible button", 25000, 500);
    } catch (error) {
      const lastState = await galleryState();
      throw new Error(`${error.message}; last gallery state: ${JSON.stringify(lastState)}`);
    }
    assertCompactTargetGallery(imagePasteState, "clipboard bitmap paste");
    await scrollProfileTargetsIntoView();
    const imagePasteScreenshot = await captureScreenshot("profile-clipboard-image-paste");

    await clearAllProfileTargetsForSmoke();
    const fileClipboardState = await clipboard.setFiles([images[1]]);
    log("set clipboard file list", fileClipboardState);
    await pressCtrlV();
    let fileDropPasteState = null;
    try {
      fileDropPasteState = await waitFor(async () => {
        const state = await galleryState();
        if (
          state.status.includes("剪贴板") ||
          state.status.includes("cannot decode") ||
          state.status.includes("cannot open clipboard")
        ) {
          throw new Error(`clipboard file-list paste failed with UI state: ${JSON.stringify(state)}`);
        }
        const card = state.cards[0];
        return state.cards.length === 1 &&
          state.status.includes("导入 1 张") &&
          card?.hasImage &&
          card?.thumb?.width > 0 &&
          card?.thumb?.height > 0
          ? state
          : null;
      }, "clipboard file-list paste through Ctrl+V", 25000, 500);
    } catch (error) {
      const lastState = await galleryState();
      throw new Error(`${error.message}; last gallery state: ${JSON.stringify(lastState)}`);
    }
    assertCompactTargetGallery(fileDropPasteState, "clipboard file-list paste");
    await scrollProfileTargetsIntoView();
    const fileDropPasteScreenshot = await captureScreenshot("profile-clipboard-file-paste");

    const result = {
      status: "pass",
      images,
      imageClipboardState,
      imageClickResult,
      imagePasteState,
      fileClipboardState,
      fileDropPasteState,
      compactTargetCardLimit: COMPACT_TARGET_CARD_LIMIT,
      screenshots: [imagePasteScreenshot, fileDropPasteScreenshot],
    };
    gateResults.clipboard = result;
    return result;
  } finally {
    await clipboard.restore();
    clipboardSession = null;
  }
}

function relativeList(files) {
  return files.map((file) => path.relative(windowsProjectRoot, file)).join("; ");
}

function relativePath(file) {
  const relative = path.relative(windowsProjectRoot, file);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
}

function fileSha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function smokeCommandText() {
  const quotedArgs = process.argv.slice(2).map((arg) =>
    /[\s"]/.test(arg) ? JSON.stringify(arg) : arg,
  );
  return `node scripts/webview-visual-smoke.mjs${quotedArgs.length ? ` ${quotedArgs.join(" ")}` : ""}`;
}

function buildInfoEvidenceText(buildInfo) {
  if (!buildInfo.exists) {
    return `build-info unavailable at ${buildInfo.path}`;
  }
  const parts = [
    `buildInfoExecutableSha256=${buildInfo.executableSha256 || "missing"}`,
    `buildInfo=${relativePath(buildInfo.path)}`,
    `buildInfoMatchesActual=${buildInfo.matchesActual ? "true" : "false"}`,
  ];
  if (!buildInfo.matchesActual) {
    parts.push("build-info describes the current target release build, not the supplied exe");
  }
  return parts.join("; ");
}

function modelImageEvidenceDirsText() {
  const parts = [];
  if (fs.existsSync(inputDir)) {
    parts.push(`inputDir=${inputDir}`);
  } else {
    parts.push("generated input fixture directory was not retained for this focused gate");
  }
  parts.push(`localAppData=${localAppData}`);
  parts.push(`evidenceLogDir=${evidenceLogDir}`);
  return parts.join("; ");
}

function evidenceRecord({ gateTitle, status, observed, evidenceFiles, remainingRisk }) {
  const actualExeHash = fs.existsSync(exePath) ? fileSha256(exePath) : "missing";
  const buildInfo = readBuildInfo(actualExeHash);
  const releaseHash = [
    `actualExeSha256=${actualExeHash}`,
    `exePath=${relativePath(exePath)}`,
    buildInfoEvidenceText(buildInfo),
  ].join("; ");
  return [
    `Gate: ${gateTitle}`,
    `Completion status: ${status}`,
    `Date/time: ${new Date().toISOString()}`,
    `Machine: ${os.hostname()}`,
    "Worktree note: self-contained Tauri smoke used isolated LOCALAPPDATA and generated ignored target evidence",
    `Command(s) and exit code(s): ${smokeCommandText()}; exit 0`,
    `Release build-info hash: ${releaseHash}`,
    `Model/image/evidence dirs: ${modelImageEvidenceDirsText()}`,
    `Observed result: ${observed}`,
    `Evidence files: ${relativeList(evidenceFiles)}`,
    "Cleanup performed: stopped the test-owned app process and helper window process; retained isolated target/webview-visual-smoke run directory and evidence screenshots/logs for audit",
    `Remaining risk: ${remainingRisk}`,
    "",
  ].join("\n");
}

function writeEvidenceRecords(summary) {
  ensureDir(evidenceDir);
  if (summary.gates.legacyProfile?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "legacy-profile-e2e-smoke.md"),
      evidenceRecord({
        gateTitle: "Legacy Profile End-to-End Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke staged a Python-shaped profile_1.json with an existing template, no selected monitors, remembered app-window source, legacy match settings, and unknown fields; launched the packaged Tauri app without changing configuration; verified the visible UI restored the old profile, clicked scan once, observed a positive window-source hit plus alerts.jsonl/screenshot/profile hit_count evidence, then started and stopped monitoring with continued tick/hit progress",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.legacyProfile.screenshots,
        ],
        remainingRisk:
          "proves old Python-shaped profile data works when the remembered app window is present at Tauri startup; the separate legacy-late-window gate covers apps launched after Tauri has already loaded the profile; broad third-party window capture behavior still depends on OS/window-class support",
      }),
      "utf8",
    );
  }
  if (summary.gates.legacyLateWindow?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "legacy-late-window-e2e-smoke.md"),
      evidenceRecord({
        gateTitle: "Legacy Late-Start Window End-to-End Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke staged a Python-shaped profile_1.json before launch while the remembered app window was absent; verified scan was still runnable and reported the missing remembered app instead of losing the source; started the remembered app window after Tauri had loaded the profile; then scanned and monitored without reselecting the window, producing positive hit/evidence/profile updates",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.legacyLateWindow.screenshots,
        ],
        remainingRisk:
          "proves late-start recovery for one generated remembered app window on this Windows desktop; broad third-party window capture behavior still depends on OS/window-class support",
      }),
      "utf8",
    );
  }
  if (summary.gates.source?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "webview-source-preview-visual-smoke.md"),
      evidenceRecord({
        gateTitle: "WebView Source Preview Visual Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke selected a physical screen and visible helper app-window source, refreshed source cards without unexpected failed previews, captured bitmap/DWM-backed cards, scrolled a preview card partially offscreen, resized the app window, restored the preview area, and refreshed again without stale/error cards",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.source.screenshots,
        ],
        remainingRisk:
          "proves the current packaged WebView2/runtime path on this interactive desktop; it does not prove every possible monitor topology or every third-party app window",
      }),
      "utf8",
    );
  }
  if (summary.gates.gallery?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "template-gallery-visual-workflow-smoke.md"),
      evidenceRecord({
        gateTitle: "Template Gallery Visual Workflow Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke imported generated PNG, JPG, JPEG, BMP, and WebP templates into an isolated profile through the visible path-import UI, preserved thumbnail geometry and selection, toggled target enablement, exercised select-all/invert, used row-button reorder, exercised drag/drop reorder, opened the hit-count context menu and cleared hits, deleted one target, cleared all targets, and captured the current source as a new template",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.gallery.screenshots,
        ],
        remainingRisk:
          "proves the current packaged WebView2/gallery workflow against generated PNG/JPG/JPEG/BMP/WebP images and a real screen capture source; broader user image corpora and long-running manual editing sessions are not exhaustively sampled",
      }),
      "utf8",
    );
  }
  if (summary.gates.clipboard?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "profile-clipboard-paste-smoke.md"),
      evidenceRecord({
        gateTitle: "Profile Clipboard Paste Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke saved the user's clipboard object, pasted a generated bitmap through the visible paste-images button, pasted a generated image file list through Ctrl+V, verified each paste created a selected template card with rendered thumbnail geometry, and restored the saved clipboard object before exit",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.clipboard.screenshots,
        ],
        remainingRisk:
          "proves CF_DIB bitmap paste and CF_HDROP image-file paste on this Windows interactive desktop; it does not exhaustively prove every clipboard producer application or every image codec",
      }),
      "utf8",
    );
  }
  if (summary.gates.scan?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "profile-one-shot-scan-smoke.md"),
      evidenceRecord({
        gateTitle: "Profile One Shot Scan Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke selected only the generated helper app-window source, captured that source as a template, clicked the visible profile scan-once button, observed a positive hit count and log row in the UI, verified the target hit badge/profile hit_count updated, and confirmed alerts.jsonl plus screenshot evidence were written",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.scan.screenshots,
        ],
        remainingRisk:
          "proves the packaged visible one-shot scan path on this Windows interactive desktop with a generated stable window source; it does not prove every third-party window capture implementation or every production image corpus",
      }),
      "utf8",
    );
  }
  if (summary.gates.ocrLiteBoundary?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "ocr-lite-boundary-smoke.md"),
      evidenceRecord({
        gateTitle: "OCR Lite Boundary Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke filled the hidden raw scan-config textarea with an old-style OCR text target config, clicked the packaged app's raw scan-once and raw monitor-start buttons, observed the explicit OCR backend unavailable error before any scan loop, verified alert evidence counts did not increase, queried monitoring status, and confirmed the session stayed stopped with the visible run button restored to start",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.ocrLiteBoundary.screenshots,
        ],
        remainingRisk:
          "proves the delivered lite packaged exe rejects OCR-target configs clearly instead of entering a failing monitor loop; it does not make lite OCR equivalent to the full OCR build",
      }),
      "utf8",
    );
  }
  if (summary.gates.monitoring?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "profile-monitoring-restart-smoke.md"),
      evidenceRecord({
        gateTitle: "Profile Monitoring Restart Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke selected only the generated helper app-window source, captured that source as a template, started profile monitoring, observed ticking progress log rows and positive hit counts, stopped monitoring through the main run button, started monitoring again, observed a second running session, and stopped cleanly with the button restored to start",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.monitoring.screenshots,
        ],
        remainingRisk:
          "proves start/stop/restart and progress logging on this Windows interactive desktop with a generated stable window source; it does not prove every third-party window capture implementation or every long-running production workload",
      }),
      "utf8",
    );
  }
  if (summary.gates.monitoringSoak?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "profile-monitoring-soak-smoke.md"),
      evidenceRecord({
        gateTitle: "Profile Monitoring Soak Smoke",
        status: "pass",
        observed:
          `automated real WebView2/CDP smoke selected only the generated helper app-window source, captured that source as a template, ran profile monitoring for ${summary.gates.monitoringSoak.durationMs}ms, sampled ${summary.gates.monitoringSoak.samples.length} UI states, observed tick delta ${summary.gates.monitoringSoak.tickDelta}, hit delta ${summary.gates.monitoringSoak.hitDelta}, progress-log delta ${summary.gates.monitoringSoak.progressDelta}, and stopped cleanly with the button restored to start`,
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.monitoringSoak.screenshots,
        ],
        remainingRisk:
          "proves a sustained packaged WebView2 monitoring run on this Windows interactive desktop with a generated stable window source; it is still not a multi-hour production soak or an exhaustive third-party window capture matrix",
      }),
      "utf8",
    );
  }
  if (summary.gates.layout?.status === "pass") {
    fs.writeFileSync(
      path.join(evidenceDir, "webview-layout-resize-smoke.md"),
      evidenceRecord({
        gateTitle: "WebView Layout Resize Smoke",
        status: "pass",
        observed:
          "automated real WebView2/CDP smoke dragged the target/settings splitter, settings/preview splitter, target-list/log splitter, and a control-panel group splitter; each drag produced measured dimension changes without horizontal overflow",
        evidenceFiles: [
          resultPath,
          appLogPath,
          ...summary.gates.layout.screenshots,
        ],
        remainingRisk:
          "proves the current packaged WebView2 layout resize path on this desktop viewport; it does not exhaustively cover every DPI scale or very narrow mobile layout",
      }),
      "utf8",
    );
  }
}

async function main() {
  if (process.platform !== "win32") {
    throw new Error("webview visual smoke requires Windows/WebView2");
  }
  ensureDir(evidenceLogDir);
  ensureDir(runRoot);
  ensureDir(localAppData);
  fs.writeFileSync(appLogPath, `webview visual smoke ${runStamp}\n`, "utf8");

  if (!lateStartGateEnabled()) {
    helperProcess = startHelperWindow();
  }
  if (gateEnabled("legacy-profile") || lateStartGateEnabled()) {
    stageLegacyFixture = stageLegacyProfileFixture();
  }
  appProcess = startApp();
  await sleep(1000);
  const target = await waitForWebviewTarget();
  cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.connect();
  cdp.listeners.set("Runtime.consoleAPICalled", [(event) => {
    if (["warning", "error"].includes(event.type)) {
      log("WebView console", { type: event.type, messages: event.args?.map((arg) => arg.value || arg.description) });
    }
  }]);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Page.bringToFront");
  await resizeAppWindow(1120, 820);
  await waitForReadyStatus();

  if (gateEnabled("legacy-profile")) {
    await runLegacyProfileGate();
  }
  if (lateStartGateEnabled()) {
    await runLegacyLateWindowGate();
  }
  if (gateEnabled("source")) {
    await runSourcePreviewGate();
  }
  if (previewContractGate) {
    await runPreviewContractGate();
  }
  if (gateEnabled("gallery")) {
    await runGalleryGate();
  }
  if (gateEnabled("clipboard")) {
    await runClipboardPasteGate();
  }
  if (gateEnabled("scan")) {
    await runOneShotScanGate();
  }
  if (gateEnabled("ocr-lite-boundary", "ocr-lite")) {
    await runOcrLiteBoundaryGate();
  }
  if (gateEnabled("monitoring")) {
    await runMonitoringGate();
  }
  if (gateMode === "monitoring-soak" || gateMode === "soak") {
    await runMonitoringSoakGate();
  }
  if (gateEnabled("layout")) {
    await runLayoutGate();
  }

  const actualExeHash = fs.existsSync(exePath) ? fileSha256(exePath) : "";
  const summary = {
    runStamp,
    exePath,
    buildInfo: readBuildInfo(actualExeHash),
    cdpPort,
    singleInstancePort,
    helperTitle,
    runRoot,
    localAppData,
    stageLegacyFixture,
    appLogPath,
    resultPath,
    screenshots,
    gates: gateResults,
    logs,
  };
  fs.writeFileSync(resultPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  if (shouldWriteRecords) {
    writeEvidenceRecords(summary);
  }
  console.log(JSON.stringify({
    webviewVisualSmoke: "passed",
    resultPath,
    source: gateResults.source?.status || "skipped",
    previewContract: previewContractGate ? gateResults.source?.status || "failed" : "skipped",
    gallery: gateResults.gallery?.status || "skipped",
    clipboard: gateResults.clipboard?.status || "skipped",
    scan: gateResults.scan?.status || "skipped",
    ocrLiteBoundary: gateResults.ocrLiteBoundary?.status || "skipped",
    legacyProfile: gateResults.legacyProfile?.status || "skipped",
    legacyLateWindow: gateResults.legacyLateWindow?.status || "skipped",
    monitoring: gateResults.monitoring?.status || "skipped",
    monitoringSoak: gateResults.monitoringSoak?.status || "skipped",
    layout: gateResults.layout?.status || "skipped",
  }, null, 2));
}

main()
  .catch((error) => {
    const failure = {
      runStamp,
      error: error.stack || error.message,
      gates: gateResults,
      logs,
      screenshots,
      appLogPath,
    };
    ensureDir(evidenceLogDir);
    fs.writeFileSync(resultPath, `${JSON.stringify(failure, null, 2)}\n`, "utf8");
    console.error(error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (resourceSampler) {
      try {
        await stopResourceSampler();
      } catch (error) {
        resourceSampler?.child.kill();
        console.error(`resource sampler cleanup failed: ${error.message}`);
      }
    }
    if (clipboardSession) {
      try {
        await clipboardSession.restore();
      } catch (error) {
        fs.appendFileSync(
          appLogPath,
          `[clipboard restore failed] ${error.stack || error.message}\n`,
        );
      }
    }
    try {
      cdp?.close();
    } catch (_error) {
      // best effort
    }
    if (appProcess && !appProcess.killed) {
      appProcess.kill("SIGKILL");
    }
    if (helperProcess && !helperProcess.killed) {
      helperProcess.kill("SIGKILL");
    }
    await sleep(300);
  });
