import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  statSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const flavor = process.argv[2] === "full" ? "full" : "lite";
const tauriConfig = JSON.parse(readFileSync(join("src-tauri", "tauri.conf.json"), "utf8"));
const productName = tauriConfig.productName;
const version = tauriConfig.version;
if (!productName || !version) {
  throw new Error("tauri.conf.json must define productName and version");
}
const args = ["tauri", "build"];
if (flavor === "full") {
  args.push("--features", "ocr");
}
if (process.platform === "win32") {
  const close = spawnSync("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-File", join("scripts", "tray-menu-smoke.ps1"),
    "-ExitRunningBuild",
  ], { stdio: "inherit" });
  if (close.error) throw close.error;
  if (close.status !== 0) process.exit(close.status ?? 1);
}
const buildStartedMs = Date.now();
const result = spawnSync("npx", args, {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...process.env,
    SCREENWATCH_BUILD_FLAVOR: flavor,
  },
});

if (result.status === 0) {
  const exePath = join("target", "release", "screen-watch-ocr-tauri.exe");
  const exe = statSync(exePath);
  const executableSha256 = createHash("sha256")
    .update(readFileSync(exePath))
    .digest("hex");
  const buildInfo = {
    executable: "screen-watch-ocr-tauri.exe",
    flavor,
    executableBytes: exe.size,
    executableSha256,
    builtUtc: new Date().toISOString(),
    buildFlavorEnv: "SCREENWATCH_BUILD_FLAVOR",
    compiledBuildFlavorEnv: "SCREENWATCH_COMPILED_BUILD_FLAVOR",
  };
  const nsisDir = join("target", "release", "bundle", "nsis");
  const setupName = `${productName}_${version}_x64-setup.exe`;
  const setupPath = join(nsisDir, setupName);
  if (!existsSync(setupPath)) {
    throw new Error(`Tauri build did not produce the expected NSIS installer: ${setupPath}`);
  }
  const setup = statSync(setupPath);
  if (setup.mtimeMs < buildStartedMs) {
    throw new Error(`NSIS installer is stale and was not rebuilt: ${setupPath}`);
  }
  const flavorSetupName = `${productName}_${version}_x64-${flavor}-setup.exe`;
  copyFileSync(setupPath, join(nsisDir, flavorSetupName));

  const buildInfoText = `${JSON.stringify(buildInfo, null, 2)}\n`;
  writeFileSync(join("target", "release", "screen-watch-ocr-tauri.build-info.json"), buildInfoText);
  writeFileSync(
    join("target", "release", `screen-watch-ocr-tauri.${flavor}.build-info.json`),
    buildInfoText,
  );

  if (flavor === "lite") {
    const deliveryDir = "release-single";
    const deliveryPath = join(deliveryDir, "ScreenWatchOCRTauri.exe");
    mkdirSync(deliveryDir, { recursive: true });
    copyFileSync(exePath, deliveryPath);
    writeFileSync(
      join(deliveryDir, "ScreenWatchOCRTauri.build-info.json"),
      `${JSON.stringify({ ...buildInfo, executable: "ScreenWatchOCRTauri.exe" }, null, 2)}\n`,
    );
    const deliverySha256 = createHash("sha256")
      .update(readFileSync(deliveryPath))
      .digest("hex");
    if (deliverySha256 !== executableSha256) {
      throw new Error(`Copied delivery executable hash mismatch: ${deliveryPath}`);
    }
    console.log(`releaseSingle: ${deliveryPath}`);
  }
}

process.exit(result.status ?? 1);
