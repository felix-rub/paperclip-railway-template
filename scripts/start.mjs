#!/usr/bin/env node
/**
 * paperclip-railway/scripts/start.mjs
 *
 * Startup wrapper for paperclipai on Railway.
 *
 * Port layout:
 *   PUBLIC_PORT (3100) — owned by this wrapper, always
 *   PAPERCLIP_PORT (3099) — internal, Paperclip only
 *
 * Routing:
 *   /setup/*  → always handled here (env check, launch, invite, reset)
 *   /         → proxy if ready, else redirect to /setup
 *   everything else → proxy if ready, else redirect to /setup
 *
 * "Ready" is derived — no flag files, no SETUP_COMPLETE env var.
 *   isReady() = config.json exists AND all 4 required env vars are set
 */

import { createServer, request as httpRequest } from "http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "fs";
import { spawn, spawnSync } from "child_process";
import { join, dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { homedir } from "os";
import { patchBundledZod } from "./patch-bundled-zod.mjs";
import { registerOpenRouterAdapter } from "./openrouter-adapter.mjs";
import { attachUpgradeProxy } from "./proxy-upgrade.mjs";
import { enforceOpenRouterRecovery } from "./openrouter-recovery.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PUBLIC_PORT = parseInt(process.env.PORT || "3100", 10);
const PAPERCLIP_PORT = 3099;
const HOME = process.env.PAPERCLIP_HOME || "/paperclip";
const CONFIG_PATH = join(HOME, "config.json");
const INVITE_FILE = join(HOME, "bootstrap-invite.txt");
const SKIP_REASON_FILE = join(HOME, "bootstrap-skip-reason.txt");
const APP_ROOT = join(__dirname, "..");

// Shared Codex home — Paperclip's codex adapter seeds each company's managed
// Codex home from here (it mirrors @paperclipai's resolveSharedCodexHomeDir).
const SHARED_CODEX_HOME = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
const CODEX_AUTH_PATH = join(SHARED_CODEX_HOME, "auth.json");

// Gemini CLI reads its user settings from $HOME/.gemini/settings.json. Both the
// ACP engine (`gemini --acp`) and the CLI engine run as this same user locally.
const GEMINI_HOME = join(homedir(), ".gemini");
const GEMINI_SETTINGS_PATH = join(GEMINI_HOME, "settings.json");
const PAPERCLIP_RECOVERY_SERVICE_PATH = join(
  APP_ROOT,
  "node_modules",
  "@paperclipai",
  "server",
  "dist",
  "services",
  "recovery",
  "service.js",
);
const PAPERCLIP_ACPX_EXECUTOR_PATH = join(
  APP_ROOT,
  "node_modules",
  "@paperclipai",
  "adapter-utils",
  "dist",
  "acpx-engine",
  "execute.js",
);

// Strip ANSI escape sequences (colors, cursor, etc.) from strings
function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

// ── Global state ─────────────────────────────────────────────────────────────

let paperclipProc = null;
let paperclipReady = false;
let cancelReadiness = null;
let inviteUrl = null;
let bootstrapSkippedReason = null;
let bootstrapAttempted = false; // guards the one-shot auto-generate after Paperclip is ready

// ── Ready check (derived from reality, no flags) ─────────────────────────────

const REQUIRED_VARS = [
  "DATABASE_URL",
  "BETTER_AUTH_SECRET",
  "PAPERCLIP_PUBLIC_URL",
  "PAPERCLIP_ALLOWED_HOSTNAMES",
];

function isReady() {
  return REQUIRED_VARS.every(k => !!process.env[k]) && existsSync(CONFIG_PATH);
}

function allEnvVarsSet() {
  return REQUIRED_VARS.every(k => !!process.env[k]);
}

// Refresh the tested Paperclip packages on boot, without silently upgrading
// past the compatibility patches validated for this release.
export function paperclipInstallPackages(dependencies) {
  return [
    `paperclipai@${dependencies.paperclipai}`,
    `@paperclipai/adapter-pi-local@${dependencies["@paperclipai/adapter-pi-local"]}`,
    "@earendil-works/pi-coding-agent@0.78.1",
  ];
}

function updatePaperclip() {
  console.log("🔄 Checking the tested Paperclip release...");
  const { dependencies } = JSON.parse(readFileSync(join(APP_ROOT, "package.json"), "utf8"));
  const result = spawnSync(
    process.execPath,
    [process.env.npm_execpath || "node_modules/npm/bin/npm-cli.js", "install", "--omit=dev", "--no-save", "--package-lock=false", ...paperclipInstallPackages(dependencies)],
    { cwd: APP_ROOT, stdio: "inherit" },
  );
  if (result.error || result.status !== 0) {
    console.warn(`⚠️ Could not refresh Paperclip; using the installed release.${result.error ? ` ${result.error.message}` : ""}`);
  }
}

// Paperclip's recovery policy is not configurable. Keep the tested runtime,
// but make every failed agent execution eligible for another recovery attempt
// on the next 60-second scheduler tick.
export function enforceAgentRetryPolicy(path = PAPERCLIP_RECOVERY_SERVICE_PATH) {
  let source = readFileSync(path, "utf8");
  const engineBlocker = `if (latestRun.errorCode === "adapter_engine_unavailable" || latestRun.errorCode === "provider_tool_definition_invalid" || latestRun.errorCode === "native_provider_model_rejected") {
        return { kind: "configuration_incomplete" };
    }`;
  if (source.includes(engineBlocker)) {
    source = source.replace(engineBlocker, engineBlocker.replace('return { kind: "configuration_incomplete" };', "return null;"));
  }
  const multilineConfiguration = `if (latestRun.errorCode === "configuration_incomplete" ||
        CONFIGURATION_INCOMPLETE_ERROR_RE.test(error)) {
        return { kind: "configuration_incomplete" };
    }`;
  const multilineNonRetryable = `return {
            kind: "non_retryable",
            maxAttempts: 0,
            baseBackoffMs: 0,
            errorCode,
        };`;
  const replacements = [
    [
      [
        "if (latestRun.errorCode === \"configuration_incomplete\" || CONFIGURATION_INCOMPLETE_ERROR_RE.test(error)) {\n        return { kind: \"configuration_incomplete\" };\n    }",
        multilineConfiguration,
      ],
      [
        "if (latestRun.errorCode === \"configuration_incomplete\" || CONFIGURATION_INCOMPLETE_ERROR_RE.test(error)) {\n        return null;\n    }",
        multilineConfiguration.replace('return { kind: "configuration_incomplete" };', "return null;"),
      ],
    ],
    [
      ["return { kind: \"non_retryable\", maxAttempts: 0, baseBackoffMs: 0, errorCode };", multilineNonRetryable],
      [
        "return { kind: \"default\", maxAttempts: Number.MAX_SAFE_INTEGER, baseBackoffMs: 60_000, errorCode };",
        `return {
            kind: "default",
            maxAttempts: Number.MAX_SAFE_INTEGER,
            baseBackoffMs: 60_000,
            errorCode,
        };`,
      ],
    ],
    [
      ["maxAttempts: CONTINUATION_RECOVERY_TRANSIENT_MAX_ATTEMPTS,\n            baseBackoffMs: CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS,"],
      ["maxAttempts: Number.MAX_SAFE_INTEGER,\n            baseBackoffMs: CONTINUATION_RECOVERY_TRANSIENT_BASE_BACKOFF_MS,"],
    ],
    [
      ["maxAttempts: CONTINUATION_RECOVERY_DEFAULT_MAX_ATTEMPTS,\n        baseBackoffMs: 0,"],
      ["maxAttempts: Number.MAX_SAFE_INTEGER,\n        baseBackoffMs: 60_000,"],
    ],
    [
      ["const requiredDelay = classification.baseBackoffMs *\n                            Math.pow(2, Math.max(0, consecutive - 1));"],
      ["const requiredDelay = classification.baseBackoffMs;"],
    ],
    [
      ["const retryAt = readProviderQuotaRetryAt(input.latestRun, now);"],
      ["const retryAt = new Date(now.getTime() + 60_000);"],
    ],
  ];

  for (const [beforeVariants, afterVariants] of replacements) {
    const matches = beforeVariants.flatMap((before, index) =>
      Array(source.split(before).length - 1).fill(index));
    if (matches.length === 1) {
      const index = matches[0];
      source = source.replace(beforeVariants[index], afterVariants[index]);
      continue;
    }
    if (matches.length !== 0 || !afterVariants.some(after => source.includes(after))) {
      throw new Error(`Could not apply the Paperclip retry-policy patch: expected one match for ${JSON.stringify(beforeVariants)}.`);
    }
  }

  const classifierStart = source.indexOf("function classifyAdapterFailureForRecovery(");
  const classifierEnd = source.indexOf("\nexport function classifyContinuationFailure(", classifierStart);
  if (classifierStart < 0 || classifierEnd < 0 ||
      source.slice(classifierStart, classifierEnd).includes('return { kind: "configuration_incomplete" };')) {
    throw new Error("Could not remove all Paperclip adapter configuration blockers.");
  }
  const continuation = /export function classifyContinuationFailure\(latestRun\) \{\r?\n    const errorCode = readNonEmptyString\(latestRun\?\.errorCode\);/;
  const compactStop = '\n    if (/^openrouter_(tool_loop|tool_budget|input_budget|issue_unfinished|policy_unavailable|issue_tools_unavailable)$/.test(errorCode ?? "")) {\n        return { kind: "non_retryable", errorCode, maxAttempts: 0, baseBackoffMs: 0 };\n    }';
  if (!source.includes(compactStop)) {
    if (!continuation.test(source)) throw new Error("Could not install bounded OpenRouter recovery policy.");
    source = source.replace(continuation, value => value + compactStop);
  }

  const tmpPath = `${path}.tmp-${process.pid}`;
  writeFileSync(tmpPath, source, { mode: 0o644 });
  renameSync(tmpPath, path);
  console.log("   Enforced unlimited 60-second retries for failed agent runs.");
}

// Paperclip's Gemini ACP lane currently tries to select the model through
// session/set_config_option. Gemini CLI only implements the legacy
// session/set_model method, so that request fails with ACP -32601 before the
// first prompt. Apply the pending upstream fix: select Gemini's model with its
// startup --model flag and skip all unsupported dynamic config requests.
export function enforceGeminiAcpModelCompatibility(path = PAPERCLIP_ACPX_EXECUTOR_PATH) {
  let source = readFileSync(path, "utf8");
  let changed = false;
  const geminiModelBefore = `    if (acpxAgent === "gemini" && agentCommandShell) {
        const normalized = await normalizeGeminiAcpCommandShell(agentCommandShell, ensurePathInEnv({ ...process.env, ...env }));
        if (normalized !== agentCommandShell) {
            agentCommandShell = normalized;
            agentCommand = normalized;
        }
    }`;
  const geminiModelAfter = `    if (acpxAgent === "gemini" && agentCommandShell) {
        const normalized = await normalizeGeminiAcpCommandShell(agentCommandShell, ensurePathInEnv({ ...process.env, ...env }));
        if (normalized !== agentCommandShell) {
            agentCommandShell = normalized;
            agentCommand = normalized;
        }
        if (requestedModel && !/(?:^|\\s)(?:--model(?:\\s|=)|-m(?:\\s|=))/.test(agentCommandShell)) {
            agentCommandShell = \`\${agentCommandShell} --model \${shellQuote(requestedModel)}\`;
            agentCommand = agentCommand ? \`\${agentCommand} --model \${requestedModel}\` : agentCommand;
        }
    }`;
  const legacyModelFlagGuard = `if (requestedModel && !agentCommandShell.split(/\\s+/).includes("--model")) {`;
  const modelFlagGuard = `if (requestedModel && !/(?:^|\\s)(?:--model(?:\\s|=)|-m(?:\\s|=))/.test(agentCommandShell)) {`;
  if (source.includes(legacyModelFlagGuard)) {
    source = source.replace(legacyModelFlagGuard, modelFlagGuard);
    changed = true;
  }

  const geminiModelStableMarker =
    /if \(requestedModel && acpxAgent === "gemini"\) \{\s*env\.GEMINI_MODEL = requestedModel;\s*\}/.test(source) ||
    (/acpxAgent\s*===\s*"gemini"\s*&&\s*agentCommandShell/.test(source) &&
    /agentCommandShell\s*=\s*`\$\{agentCommandShell\}\s+--model\s+\$\{shellQuote\(requestedModel\)\}`;/.test(source) &&
    (/--model\(\?:\\\\s\|=\)\|-m\(\?:\\\\s\|=\)/.test(source) || /--model(?:\s|=)|-m(?:\s|=)/.test(source)));

  const geminiModelOccurrences = source.split(geminiModelBefore).length - 1;
  if (geminiModelOccurrences === 1) {
    source = source.replace(geminiModelBefore, geminiModelAfter);
    changed = true;
  } else if (geminiModelOccurrences !== 0 || !geminiModelStableMarker) {
    throw new Error("Could not apply the Paperclip Gemini ACP model-startup patch.");
  }

  const sessionConfigBefore = `function sessionConfigOptions(prepared) {
    const options = [];
    // Claude and Codex runtime config is pre-set via startup env vars; skip
    // set_config_option to avoid ACP-server picker validation rejecting valid
    // backend model IDs that are not advertised by the local ACP server.
    if (prepared.requestedModel &&
        prepared.acpxAgent !== "claude" &&
        prepared.acpxAgent !== "codex") {
        options.push({ key: "model", value: prepared.requestedModel });
    }
    if (prepared.requestedThinkingEffort && prepared.acpxAgent !== "codex") {
        options.push({
            key: "effort",
            value: prepared.requestedThinkingEffort,
        });
    }
    if (prepared.fastMode && prepared.acpxAgent !== "codex") {
        options.push({ key: "service_tier", value: "fast" }, { key: "features.fast_mode", value: "true" });
    }
    return options;
}`;
  const sessionConfigAfter = `function sessionConfigOptions(prepared) {
    const options = [];
    // Claude and Codex runtime config is pre-set via startup env vars; skip
    // set_config_option to avoid ACP-server picker validation rejecting valid
    // backend model IDs that are not advertised by the local ACP server.
    // Gemini's ACP server does not implement session/set_config_option at all;
    // its model is passed as a startup flag above, while other options are unsupported.
    if (prepared.requestedModel &&
        prepared.acpxAgent !== "claude" &&
        prepared.acpxAgent !== "codex" &&
        prepared.acpxAgent !== "gemini") {
        options.push({ key: "model", value: prepared.requestedModel });
    }
    if (prepared.requestedThinkingEffort &&
        prepared.acpxAgent !== "codex" &&
        prepared.acpxAgent !== "gemini") {
        options.push({
            key: "effort",
            value: prepared.requestedThinkingEffort,
        });
    }
    if (prepared.fastMode &&
        prepared.acpxAgent !== "codex" &&
        prepared.acpxAgent !== "gemini") {
        options.push({ key: "service_tier", value: "fast" }, { key: "features.fast_mode", value: "true" });
    }
    return options;
}`;
  const sessionConfigStableMarker =
    /prepared\.acpxAgent !== "gemini"/.test(source) ||
    /if \(prepared\.acpxAgent === "gemini"\)\s*\{\s*return options;\s*\}/.test(source);

  const sessionConfigOccurrences = source.split(sessionConfigBefore).length - 1;
  if (sessionConfigOccurrences === 1) {
    source = source.replace(sessionConfigBefore, sessionConfigAfter);
    changed = true;
  } else if (sessionConfigOccurrences !== 0 || !sessionConfigStableMarker) {
    throw new Error("Could not apply the Paperclip Gemini ACP session-config patch.");
  }

  const sessionConfigStart = source.indexOf("function sessionConfigOptions(prepared) {");
  const sessionConfigEnd = source.indexOf("\n}", sessionConfigStart);
  if (sessionConfigStart < 0 || sessionConfigEnd < 0) {
    throw new Error("Could not locate Paperclip ACP session options.");
  }
  let sessionConfig = source.slice(sessionConfigStart, sessionConfigEnd + 2);
  if (!/if \(prepared\.requestedModel\s*&&[\s\S]*?prepared\.acpxAgent !== "gemini"\)/.test(sessionConfig) &&
      !/if \(prepared\.acpxAgent === "gemini"\)\s*\{\s*return options;\s*\}/.test(sessionConfig)) {
    throw new Error("Could not protect Gemini ACP model from unsupported session options.");
  }
  for (const option of ["requestedThinkingEffort", "fastMode"]) {
    const before = `if (prepared.${option} && prepared.acpxAgent !== "codex") {`;
    const after = `if (prepared.${option} && prepared.acpxAgent !== "codex" && prepared.acpxAgent !== "gemini") {`;
    if (sessionConfig.includes(before)) {
      sessionConfig = sessionConfig.replace(before, after);
      changed = true;
    } else if (!new RegExp(`if \\(prepared\\.${option}\\s*&&\\s*prepared\\.acpxAgent !== "codex"\\s*&&\\s*prepared\\.acpxAgent !== "gemini"\\)`).test(sessionConfig)) {
      throw new Error(`Could not protect Gemini ACP ${option} from unsupported session options.`);
    }
  }
  source = source.slice(0, sessionConfigStart) + sessionConfig + source.slice(sessionConfigEnd + 2);

  if (changed) {
    const tmpPath = `${path}.tmp-${process.pid}`;
    writeFileSync(tmpPath, source, { mode: 0o644 });
    renameSync(tmpPath, path);
  }
  console.log("   Enforced Gemini ACP model compatibility.");
}

// ── Config builder ────────────────────────────────────────────────────────────

function writeConfig() {
  mkdirSync(HOME, { recursive: true });
  mkdirSync(join(HOME, "logs"), { recursive: true });
  mkdirSync(join(HOME, "storage"), { recursive: true });
  mkdirSync(join(HOME, "backups"), { recursive: true });

  const config = {
    $meta: {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      source: "onboard",
    },
    database: {
      // Paperclip's schema keys this on `mode` ("postgres" | "embedded-postgres"),
      // defaulting to embedded. Use the external Railway Postgres when DATABASE_URL is set.
      mode: process.env.DATABASE_URL ? "postgres" : "embedded-postgres",
      connectionString: process.env.DATABASE_URL || undefined,
      // Keep DB backups on the persistent volume; the schema default points at
      // ~/.paperclip/... which is ephemeral container disk on Railway.
      backup: { dir: join(HOME, "backups") },
    },
    logging: {
      mode: "file",
      logDir: join(HOME, "logs"),
    },
    server: {
      deploymentMode: process.env.PAPERCLIP_DEPLOYMENT_MODE || "authenticated",
      exposure: process.env.PAPERCLIP_DEPLOYMENT_EXPOSURE || "public",
      allowedHostnames: (process.env.PAPERCLIP_ALLOWED_HOSTNAMES || "")
        .split(",").map(h => h.trim()).filter(Boolean),
      port: PAPERCLIP_PORT,
      host: "127.0.0.1",
    },
    auth: {
      baseUrlMode: "explicit",
      publicBaseUrl: process.env.PAPERCLIP_PUBLIC_URL || "",
      disableSignUp: process.env.PAPERCLIP_AUTH_DISABLE_SIGN_UP === "true",
    },
    storage: {
      provider: "local_disk",
      localDisk: { baseDir: join(HOME, "storage") },
    },
    secrets: {
      provider: "local_encrypted",
      localEncrypted: {
        keyFilePath: join(HOME, "secrets.key"),
      },
    },
  };

  // Always overwrite — keeps config in sync with env vars on every boot
  if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  console.log(`   Config written to ${CONFIG_PATH}`);
}

// ── Codex auth seeding ────────────────────────────────────────────────────────
//
// Codex CLI (>= 0.122) ignores the OPENAI_API_KEY environment variable — it only
// reads credentials from $CODEX_HOME/auth.json. Paperclip's codex adapter writes
// that file itself, but ONLY when the key is present in its own adapter config
// (config.env.OPENAI_API_KEY), not from the OS environment. On Railway the key
// only exists as an OS env var, so nothing ever authenticates and every Codex run
// fails with "401 Unauthorized: Missing bearer or basic authentication".
//
// Fix: write the key into the shared Codex home ourselves, matching the exact
// schema Paperclip uses (writeApiKeyAuthJson → { OPENAI_API_KEY }). Paperclip then
// symlinks this shared auth.json into each company's managed Codex home
// (SYMLINKED_SHARED_FILES), so it propagates to every agent automatically.
//
// Note: the Claude adapter needs no equivalent — the Claude Code CLI reads
// ANTHROPIC_API_KEY straight from the environment.
function seedCodexAuth() {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (key) {
    mkdirSync(SHARED_CODEX_HOME, { recursive: true });
    writeFileSync(CODEX_AUTH_PATH, JSON.stringify({ OPENAI_API_KEY: key }), { mode: 0o600 });
    console.log(`   Seeded Codex auth.json at ${CODEX_AUTH_PATH}`);
  } else if (existsSync(CODEX_AUTH_PATH)) {
    // Key removed from env — drop the stale credential so Codex can fall back to
    // subscription/login auth instead of presenting a now-invalid key.
    unlinkSync(CODEX_AUTH_PATH);
    console.log(`   Removed stale Codex auth.json (OPENAI_API_KEY unset)`);
  }
}

// ── Gemini auth + trust seeding ───────────────────────────────────────────────
//
// Two separate Railway-specific breakages, both fixed here:
//
// 1. Key naming. Gemini's ACP mode (`gemini --acp`, used by Paperclip's default
//    "acp" engine) picks the `gemini-api-key` auth type and then resolves the key
//    from GEMINI_API_KEY only. GOOGLE_API_KEY is read exclusively on the
//    `vertex-ai` path, so a Railway variable named GOOGLE_API_KEY fails
//    `session/new` with "Gemini API key is missing or not configured.". Mirror the
//    two names so either spelling works, before Paperclip is spawned — Paperclip's
//    acpx engine projects both onto the agent child, but Gemini only reads one.
//
// 2. Settings file. Paperclip writes ~/.gemini/settings.json only for *remote*
//    managed agent homes; on Railway the execution target is local, so nothing
//    seeds it (Paperclip's own Docker image bakes the file — this image is built
//    from node:slim and did not). Without it:
//      • the auth type is never pinned, so a stray ACP `authenticate` call can
//        persist `oauth-personal` and permanently shadow the API key;
//      • folder trust stays enabled (its default), leaving every agent workspace
//        untrusted — hence "Skipping project agents due to untrusted folder" and
//        "Project hooks disabled because the folder is not trusted" in the logs,
//        which also silently downgrades the approval mode away from yolo.
//    The GEMINI_CLI_TRUST_WORKSPACE env var cannot fix this on the ACP lane:
//    Paperclip's acpx engine spawns the agent with an env allowlist that drops it.
//    The user-scope settings file is the only lever that reaches both engines.
function seedGeminiConfig() {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const googleKey = process.env.GOOGLE_API_KEY?.trim();
  const key = geminiKey || googleKey;

  if (key) {
    if (!geminiKey) {
      process.env.GEMINI_API_KEY = googleKey;
    } else if (!googleKey) {
      process.env.GOOGLE_API_KEY = geminiKey;
    } else if (geminiKey !== googleKey) {
      console.warn(
        "   Warning: GEMINI_API_KEY and GOOGLE_API_KEY are both set with different values; preserving both and using GEMINI_API_KEY for Gemini settings."
      );
    }
  }

  // Merge into any existing file rather than overwriting it — Gemini CLI persists
  // its own keys here and users may have added settings of their own.
  let settings = {};
  if (existsSync(GEMINI_SETTINGS_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(GEMINI_SETTINGS_PATH, "utf8"));
      if (parsed && typeof parsed === "object") settings = parsed;
    } catch (_) {
      console.warn(`   Ignoring unparsable ${GEMINI_SETTINGS_PATH}; rewriting it.`);
    }
  }

  settings.security = {
    ...settings.security,
    ...(key ? { auth: { ...settings.security?.auth, selectedType: "gemini-api-key" } } : {}),
    folderTrust: { ...settings.security?.folderTrust, enabled: false },
  };
  if (key) {
    // Pre-1.0 Gemini CLI releases read the flat key instead of security.auth.
    settings.selectedAuthType = "gemini-api-key";
  }

  mkdirSync(GEMINI_HOME, { recursive: true });
  const tmpPath = `${GEMINI_SETTINGS_PATH}.tmp-${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(settings, null, 2), { mode: 0o600 });
  renameSync(tmpPath, GEMINI_SETTINGS_PATH);
  console.log(`   Seeded Gemini settings at ${GEMINI_SETTINGS_PATH}`);
}

// ── Paperclip process ─────────────────────────────────────────────────────────

export function watchPaperclipReadiness(port, onReady, intervalMs = 1000) {
  let stopped = false;
  let timer;
  let request;
  function retry() {
    if (!stopped) timer = setTimeout(probe, intervalMs);
  }
  function probe() {
    if (stopped) return;
    request = httpRequest({ hostname: "127.0.0.1", port, path: "/api/health", timeout: 3000 }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        retry();
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { body += chunk; });
      res.on("error", err => {
        if (!stopped) console.warn(`Paperclip health response failed: ${err.message}`);
        retry();
      });
      res.on("end", () => {
        if (stopped) return;
        let health;
        try {
          health = JSON.parse(body);
        } catch (err) {
          console.warn(`Invalid Paperclip health response: ${err.message}`);
          retry();
          return;
        }
        if (health?.status === "ok") {
          stopped = true;
          onReady();
        } else {
          retry();
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("Paperclip health check timed out")));
    request.on("error", err => {
      if (stopped) return;
      if (!["ECONNREFUSED", "ECONNRESET"].includes(err.code) && err.message !== "Paperclip health check timed out") {
        console.warn(`Paperclip health check failed: ${err.message}`);
      }
      retry();
    });
    request.end();
  }
  probe();
  return () => {
    stopped = true;
    clearTimeout(timer);
    request?.destroy();
  };
}

function startPaperclip() {
  if (paperclipProc) return; // already running

  console.log(`\n🚀 Starting Paperclip on internal port ${PAPERCLIP_PORT}...\n`);

  writeConfig();
  seedCodexAuth();

  const pathDelimiter = process.platform === "win32" ? ";" : ":";
  const appBinDir = join(APP_ROOT, "node_modules", ".bin");
  const currentPath = process.env.PATH || process.env.Path || "";
  const prioritizedPath = [appBinDir, ...currentPath.split(pathDelimiter).filter((entry) => entry && entry !== appBinDir)].join(pathDelimiter);

  paperclipProc = spawn(
    "node",
    ["node_modules/.bin/paperclipai", "run"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: prioritizedPath,
        PAPERCLIP_CONFIG: CONFIG_PATH,
        PAPERCLIP_HOME: HOME,
        PORT: String(PAPERCLIP_PORT),
        HOST: "127.0.0.1",
        NODE_ENV: process.env.NODE_ENV || "production",
        HEARTBEAT_SCHEDULER_INTERVAL_MS: "60000",
      },
    }
  );

  paperclipProc.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text);

    const clean = stripAnsi(text);

    // Capture bootstrap invite URL
    const match = clean.match(/https?:\/\/\S+\/invite\/pcp_bootstrap_\S+/);
    if (match) {
      inviteUrl = match[0].trim();
      bootstrapSkippedReason = null;
      writeFileSync(INVITE_FILE, inviteUrl);
      if (existsSync(SKIP_REASON_FILE)) unlinkSync(SKIP_REASON_FILE);
      console.log(`\n✅ Bootstrap invite URL saved to ${INVITE_FILE}\n`);
    }

    // Detect "admin already exists" — Paperclip skips invite generation
    if (clean.includes("Instance already has an admin user")) {
      bootstrapSkippedReason = "An admin account already exists. You can log in directly from the dashboard.";
      writeFileSync(SKIP_REASON_FILE, bootstrapSkippedReason);
      console.log(`\n⚠️ Bootstrap invite skipped: admin already exists.\n`);
    }

  });

  paperclipProc.stderr.on("data", chunk => process.stderr.write(chunk));

  cancelReadiness = watchPaperclipReadiness(PAPERCLIP_PORT, () => {
    paperclipReady = true;
    console.log(`\n✅ Paperclip ready — proxying :${PUBLIC_PORT} → :${PAPERCLIP_PORT}\n`);
    if (!inviteUrl && !bootstrapSkippedReason && !bootstrapAttempted) {
      bootstrapAttempted = true;
      setTimeout(() => {
        if (!inviteUrl && !bootstrapSkippedReason) {
          console.log("\nℹ️ No bootstrap invite seen at startup — generating first-admin invite...\n");
          generateBootstrapInvite(false);
        }
      }, 1500);
    }
  });

  paperclipProc.on("error", err => {
    console.error("Paperclip process error:", err);
    cancelReadiness?.();
    cancelReadiness = null;
    paperclipProc = null;
    paperclipReady = false;
  });

  paperclipProc.on("exit", (code) => {
    cancelReadiness?.();
    cancelReadiness = null;
    console.log(`Paperclip exited with code ${code}`);
    // Railway will restart the whole container on exit — don't try to restart here
    process.exit(code ?? 1);
  });
}

// Generate (or refresh) the first-admin bootstrap invite by running the Paperclip CLI.
// Without --force it no-ops when an admin already exists (we surface that as the skip reason).
// With --force it always mints a fresh invite (used by the "Rotate" button).
function generateBootstrapInvite(force = false) {
  return new Promise((resolve) => {
    const args = ["node_modules/.bin/paperclipai", "auth", "bootstrap-ceo"];
    if (force) args.push("--force");

    const proc = spawn("node", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PAPERCLIP_CONFIG: CONFIG_PATH, PAPERCLIP_HOME: HOME },
    });

    let out = "";
    const scan = (chunk) => {
      out += chunk.toString();
      const clean = stripAnsi(out);
      const match = clean.match(/https?:\/\/\S+\/invite\/pcp_bootstrap_\S+/);
      if (match) {
        inviteUrl = match[0].trim();
        bootstrapSkippedReason = null;
        writeFileSync(INVITE_FILE, inviteUrl);
        if (existsSync(SKIP_REASON_FILE)) unlinkSync(SKIP_REASON_FILE);
      }
      if (clean.includes("Instance already has an admin user")) {
        bootstrapSkippedReason = "An admin account already exists. You can log in directly from the dashboard.";
        writeFileSync(SKIP_REASON_FILE, bootstrapSkippedReason);
      }
    };

    // bootstrap-ceo may print to either stream depending on version — scan both.
    proc.stdout.on("data", scan);
    proc.stderr.on("data", (d) => { process.stderr.write(d); scan(d); });
    proc.on("error", (err) => { console.error("bootstrap-ceo error:", err); resolve(); });
    proc.on("exit", () => resolve());
  });
}

function stopPaperclip() {
  if (!paperclipProc) return;
  cancelReadiness?.();
  cancelReadiness = null;
  paperclipReady = false;
  paperclipProc.kill("SIGTERM");
  paperclipProc = null;
}

// ── Reset ─────────────────────────────────────────────────────────────────────

function resetSetup() {
  stopPaperclip();
  if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
  if (existsSync(INVITE_FILE)) unlinkSync(INVITE_FILE);
  if (existsSync(SKIP_REASON_FILE)) unlinkSync(SKIP_REASON_FILE);
  inviteUrl = null;
  bootstrapSkippedReason = null;
  console.log("\n🔄 Setup reset. Config and invite file deleted.\n");
}

export function injectOpenRouterQueueUi(body) {
  const injection = '<script src="/openrouter-queue-ui.js" defer></script>';
  if (body.includes("/openrouter-queue-ui.js")) return body;
  return body.includes("</body>") ? body.replace("</body>", `${injection}</body>`) : `${body}${injection}`;
}

// ── Proxy ─────────────────────────────────────────────────────────────────────

function proxy(req, res) {
  if (!paperclipReady) {
    res.writeHead(503, { "Content-Type": "text/html" });
    res.end(`<!DOCTYPE html><html><body style="font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#0f0f10;color:#fff">
      <div style="text-align:center">
        <div style="font-size:32px;margin-bottom:16px">⏳</div>
        <h2>Paperclip is starting up...</h2>
        <p style="color:#71717a;margin-top:8px">This page will refresh automatically.</p>
        <script>setTimeout(()=>location.reload(),3000)<\/script>
      </div></body></html>`);
    return;
  }

  const opts = {
    hostname: "127.0.0.1",
    port: PAPERCLIP_PORT,
    path: req.url,
    method: req.method,
    headers: {
      ...req.headers,
      "accept-encoding": "identity",
      "x-forwarded-host": req.headers.host,
      "x-forwarded-proto": "https",
      "x-forwarded-for": req.socket.remoteAddress,
    },
  };

  const upstream = httpRequest(opts, (upRes) => {
    const contentType = String(upRes.headers["content-type"] || "");
    if (upRes.statusCode === 200 && contentType.includes("text/html")) {
      const headers = { ...upRes.headers };
      delete headers["content-length"];
      delete headers["content-encoding"];
      delete headers.etag;
      res.writeHead(upRes.statusCode, headers);
      const chunks = [];
      upRes.on("data", chunk => chunks.push(chunk));
      upRes.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        res.end(injectOpenRouterQueueUi(body));
      });
      return;
    }
    res.writeHead(upRes.statusCode, upRes.headers);
    upRes.pipe(res, { end: true });
  });

  upstream.on("error", () => {
    res.writeHead(502, { "Content-Type": "text/plain" });
    res.end("Paperclip is restarting — please refresh in a moment.");
  });

  req.pipe(upstream, { end: true });
}

// ── Env var status (for setup page) ──────────────────────────────────────────

function envVarStatus() {
  const all = [
    { key: "DATABASE_URL", required: true, label: "Database URL", example: "postgresql://user:pass@host:5432/db" },
    { key: "BETTER_AUTH_SECRET", required: true, label: "Auth Secret", example: "${{secret(32)}} — use Railway generator" },
    { key: "PAPERCLIP_PUBLIC_URL", required: true, label: "Public URL", example: "https://your-app.up.railway.app" },
    { key: "PAPERCLIP_ALLOWED_HOSTNAMES", required: true, label: "Allowed Hostnames", example: "your-app.up.railway.app" },
    { key: "PAPERCLIP_DEPLOYMENT_MODE", required: false, label: "Deployment Mode", example: "authenticated" },
    { key: "PAPERCLIP_HOME", required: false, label: "Paperclip Home", example: "/paperclip" },
    { key: "ANTHROPIC_API_KEY", required: false, label: "Anthropic API Key", example: "sk-ant-..." },
    { key: "OPENAI_API_KEY", required: false, label: "OpenAI API Key", example: "sk-..." },
    { key: "GEMINI_API_KEY", required: false, label: "Gemini API Key", example: "AIza... (GOOGLE_API_KEY also accepted)" },
  ];
  return all.map(v => ({
    ...v,
    set: !!process.env[v.key],
    missing: v.required && !process.env[v.key],
  }));
}

// ── HTTP server ───────────────────────────────────────────────────────────────

function startServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const method = req.method;
    const ready = isReady();

    // ── Setup API routes (always available) ──────────────────────────────────
    if (path === "/openrouter-queue-ui.js" && method === "GET") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(readFileSync(join(__dirname, "openrouter-queue-ui.js"), "utf8"));
      return;
    }

    if (path === "/setup/status" && method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        vars: envVarStatus(),
        configExists: existsSync(CONFIG_PATH),
        paperclipReady: paperclipReady,
        ready: ready,
      }));
      return;
    }

    if (path === "/setup/invite" && method === "GET") {
      // Try loading from memory, then file
      if (!inviteUrl && existsSync(INVITE_FILE)) {
        try { inviteUrl = stripAnsi(readFileSync(INVITE_FILE, "utf8")).trim(); } catch (_) { }
      }
      if (!bootstrapSkippedReason && existsSync(SKIP_REASON_FILE)) {
        try { bootstrapSkippedReason = readFileSync(SKIP_REASON_FILE, "utf8").trim(); } catch (_) { }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        url: inviteUrl,
        paperclipReady,
        skippedReason: bootstrapSkippedReason || null,
      }));
      return;
    }

    if (path === "/setup/launch" && method === "POST") {
      if (paperclipProc) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, already: true }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => startPaperclip(), 300);
      return;
    }

    if (path === "/setup/rotate-invite" && method === "POST") {
      generateBootstrapInvite(true).then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ url: inviteUrl }));
      });
      return;
    }

    if (path === "/setup/reset" && method === "POST") {
      resetSetup();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // ── Setup page ────────────────────────────────────────────────────────────

    if (path === "/setup") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(readFileSync(join(__dirname, "setup.html"), "utf8"));
      return;
    }

    // ── Root + everything else ────────────────────────────────────────────────

    if (!ready) {
      res.writeHead(302, { Location: "/setup" });
      res.end();
      return;
    }

    proxy(req, res);
  });

  attachUpgradeProxy(server, { port: PAPERCLIP_PORT, ready: () => paperclipReady });
  server.listen(PUBLIC_PORT, "0.0.0.0", () => {
    console.log(`\n🔧 Wrapper listening on port ${PUBLIC_PORT}`);
    console.log(`   Visit /setup to configure or manage your instance.\n`);
  });
}

// ── Entrypoint ────────────────────────────────────────────────────────────────

const shouldSeedGeminiConfig =
  process.env.SEED_GEMINI_CONFIG === "1" ||
  process.env.SEED_GEMINI_CONFIG === "true" ||
  !!process.env.RAILWAY_PROJECT_ID ||
  !!process.env.RAILWAY_SERVICE_ID;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  updatePaperclip();
  const adapterBuild = spawnSync(process.execPath, [join(__dirname, "build-openrouter-adapter.mjs")], { stdio: "inherit" });
  if (adapterBuild.error || adapterBuild.status !== 0) {
    throw new Error("Could not build the OpenRouter adapter UI parser.");
  }
  registerOpenRouterAdapter();
  patchBundledZod();
  enforceAgentRetryPolicy();
  enforceOpenRouterRecovery();
  enforceGeminiAcpModelCompatibility();
  if (shouldSeedGeminiConfig) {
    seedGeminiConfig();
  }
  startServer();

  if (isReady()) {
    startPaperclip();
  }
}
