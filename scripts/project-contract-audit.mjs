#!/usr/bin/env node
// Self-contained static contract audit over a fixed set of repository files.
// It uses no external runtime or implementation and exits with a precise diff on failure.

import { readFileSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..");

const FRONTEND_SOURCES = ["src/main.js", "src/ui-behavior.js"];
const DOC_FILES = ["README.md", "docs/ACCEPTANCE.md", "docs/MANUAL_GATES.md"];

function read(relativePath) {
  const absolute = path.join(ROOT, relativePath);
  if (!existsSync(absolute)) {
    throw new Error(
      `project-contract-audit FAILED: missing file ${relativePath}`,
    );
  }
  return readFileSync(absolute, "utf8");
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function quoteList(values) {
  return values.map((value) => `"${value}"`).join(", ");
}

function fail(details) {
  throw new Error(`project-contract-audit FAILED: ${details}`);
}

function checkTauriCommandContract() {
  const frontend = read("src/main.js");
  const backend = read("src-tauri/src/lib.rs");

  // Extract every literal invoke("command") call from src/main.js.
  const invoked = uniqueSorted(
    [...frontend.matchAll(
      /invoke\s*\(\s*(['"`])([A-Za-z_][A-Za-z0-9_]*)\1/g,
    )].map((match) => match[2]),
  );
  if (invoked.length === 0) {
    fail('no invoke("command") calls found in src/main.js');
  }

  const handler = backend.match(/tauri::generate_handler!\s*\[([\s\S]*?)\]/);
  if (!handler) {
    fail("tauri::generate_handler![...] not found in src-tauri/src/lib.rs");
  }
  const handlerText = handler[1]
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  const registered = uniqueSorted(
    [...handlerText.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)].map(
      (match) => match[0],
    ),
  );
  if (registered.length === 0) {
    fail("generate_handler![...] contains no command names");
  }

  const missing = invoked.filter((name) => !registered.includes(name));
  if (missing.length > 0) {
    fail(
      `src/main.js invokes unregistered Tauri command(s): ${quoteList(missing)}`,
    );
  }

  // Keep the registered-but-unused command surface limited to intentional backend APIs:
  // 1) resolve_config_text_sources: screen/region source variant; the UI calls the window variant.
  // 2) capture_screen_region_preview: uncached variant; the UI calls the cached variant.
  // 3) capture_window_preview: uncached variant; the UI calls the cached variant.
  // 4) validate_config_text: standalone validation; scan/build flows validate internally.
  // 5) record_profile_hits: standalone persistence; monitor sessions persist hits internally.
  const REGISTERED_UNUSED_ALLOWLIST = new Map([
    ["resolve_config_text_sources", "screen/region source variant"],
    ["capture_screen_region_preview", "uncached screen-region preview"],
    ["capture_window_preview", "uncached window preview"],
    ["validate_config_text", "standalone config validation"],
    ["record_profile_hits", "standalone hit persistence"],
    ["profile_target_thumbnail", "single-thumbnail compatibility API"],
  ]);

  const unused = registered.filter(
    (name) => !invoked.includes(name) && !REGISTERED_UNUSED_ALLOWLIST.has(name),
  );
  if (unused.length > 0) {
    fail(
      `generate_handler![...] registers command(s) unused by src/main.js and not allowlisted: ${quoteList(unused)}`,
    );
  }

  // Every #[tauri::command] function must be registered, and every registered
  // entry must name a function carrying #[tauri::command].
  const commandFns = uniqueSorted(
    [...backend.matchAll(
      /#\[\s*tauri::command(?:\([^)]*\))?\s*\]\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g,
    )].map((match) => match[1]),
  );
  const fnsMissing = commandFns.filter((name) => !registered.includes(name));
  const registeredExtra = registered.filter((name) => !commandFns.includes(name));
  if (fnsMissing.length > 0) {
    fail(
      `#[tauri::command] function(s) missing from generate_handler![...]: ${quoteList(fnsMissing)}`,
    );
  }
  if (registeredExtra.length > 0) {
    fail(
      `generate_handler![...] entry(ies) without #[tauri::command]: ${quoteList(registeredExtra)}`,
    );
  }

  return {
    invokedCount: invoked.length,
    registeredCount: registered.length,
    allowlistedCount: REGISTERED_UNUSED_ALLOWLIST.size,
  };
}

function checkDomContract() {
  const html = read("index.html");
  const htmlIds = uniqueSorted(
    [...html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)].map(
      (match) => match[1],
    ),
  );
  if (htmlIds.length === 0) {
    fail("index.html contains no id attributes");
  }

  const staticIds = new Set();
  const dynamicSelectors = [];
  for (const sourcePath of FRONTEND_SOURCES) {
    const source = read(sourcePath);
    // Collect static "#id" literals, including direct selector arguments and
    // values passed indirectly through arrays or variables.
    for (const match of source.matchAll(/(['"`])#([A-Za-z][A-Za-z0-9_-]*)\1/g)) {
      staticIds.add(match[2]);
    }
    for (const match of source.matchAll(
      /getElementById\(\s*(['"`])([A-Za-z_][A-Za-z0-9_-]*)\1\s*\)/g,
    )) {
      staticIds.add(match[2]);
    }
    // Collect selectors constructed with template interpolation.
    for (const match of source.matchAll(
      /querySelector(?:All)?\(\s*`([^`]*\$\{[^}]*\}[^`]*)`\s*,?\s*\)/g,
    )) {
      dynamicSelectors.push(match[1]);
    }
  }

  if (staticIds.size === 0) {
    fail("no static #id selectors found in src/main.js / src/ui-behavior.js");
  }

  const missingIds = [...staticIds].filter((id) => !htmlIds.includes(id));
  if (missingIds.length > 0) {
    fail(`static DOM id selector(s) missing from index.html: ${quoteList(missingIds)}`);
  }

  // Minimal dynamic-selector allowlist. Target cards are rendered by index, so
  // this runtime selector cannot be checked against a static HTML id.
  const DYNAMIC_SELECTOR_ALLOWLIST = [
    /^img\[data-profile-target-index="\$\{index\}"\]$/,
  ];
  const unexpectedDynamic = dynamicSelectors.filter(
    (selector) =>
      !DYNAMIC_SELECTOR_ALLOWLIST.some((pattern) => pattern.test(selector)),
  );
  if (unexpectedDynamic.length > 0) {
    fail(`dynamic DOM selector(s) not allowlisted: ${quoteList(unexpectedDynamic)}`);
  }

  return {
    staticIdCount: staticIds.size,
    htmlIdCount: htmlIds.length,
    dynamicCount: dynamicSelectors.length,
  };
}

function checkScriptEntryFiles() {
  const packageJson = JSON.parse(read("package.json"));
  const scripts = packageJson.scripts;
  if (!scripts || Object.keys(scripts).length === 0) {
    fail("package.json has no scripts section");
  }

  const missing = [];
  const found = new Set();
  for (const [name, command] of Object.entries(scripts)) {
    const value = String(command ?? "");
    for (const match of value.matchAll(/\bscripts\/[A-Za-z0-9_.\/-]+/g)) {
      const relative = match[0];
      found.add(relative);
      const absolute = path.join(ROOT, relative);
      if (!existsSync(absolute) || !statSync(absolute).isFile()) {
        missing.push(`${name} -> ${relative}`);
      }
    }
  }

  if (missing.length > 0) {
    fail(`package.json script entry file(s) missing: ${missing.join(", ")}`);
  }
  return { entryCount: found.size };
}

function checkDocsNpmRunCommands() {
  const packageJson = JSON.parse(read("package.json"));
  const scripts = packageJson.scripts || {};
  const missing = [];
  const found = new Set();
  for (const docFile of DOC_FILES) {
    const source = read(docFile);
    for (const match of source.matchAll(/npm\s+run\s+([A-Za-z0-9:_-]+)/g)) {
      const command = match[1];
      found.add(command);
      if (!Object.prototype.hasOwnProperty.call(scripts, command)) {
        missing.push(`${command} (${docFile})`);
      }
    }
  }
  if (found.size === 0) {
    fail("no npm run commands found in README.md / docs/ACCEPTANCE.md / docs/MANUAL_GATES.md");
  }
  if (missing.length > 0) {
    fail(`npm run command(s) in docs missing from package.json scripts: ${missing.join(", ")}`);
  }
  return { commandCount: found.size };
}

function main() {
  const command = checkTauriCommandContract();
  const dom = checkDomContract();
  const scripts = checkScriptEntryFiles();
  const docs = checkDocsNpmRunCommands();

  console.log(
    "PASS Tauri command contract: " +
      `${command.invokedCount} invoked, ${command.registeredCount} registered, ` +
      `${command.allowlistedCount} registered-unused allowlisted, #[tauri::command] parity ok`,
  );
  console.log(
    "PASS DOM id contract: " +
      `${dom.staticIdCount} static #id selectors, ${dom.htmlIdCount} ids in index.html, ` +
      `${dom.dynamicCount} dynamic selectors allowlisted`,
  );
  console.log(
    "PASS package script entries: " +
      `${scripts.entryCount} scripts/ entry file(s) exist`,
  );
  console.log(
    "PASS docs npm run commands: " +
      `${docs.commandCount} command(s) all present in package.json scripts`,
  );
  console.log("PASS project-contract-audit");
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
