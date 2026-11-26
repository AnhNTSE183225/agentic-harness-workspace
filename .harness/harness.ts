// .harness/harness.ts
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const AGENT_DIR = path.join(ROOT, ".agent");
const SESSIONS_DIR = path.join(AGENT_DIR, "sessions");
const ACTIVE_SESSION_FILE = path.join(AGENT_DIR, "active-session");
const ARTIFACTS_DIR = path.join(AGENT_DIR, "artifacts");
const STATE_FILE = path.join(AGENT_DIR, "state.json");
const HISTORY_LOG = path.join(AGENT_DIR, "history.jsonl");
const CURSOR_RULE_FILE = path.join(ROOT, ".cursor", "rules", "00-projected-state.mdc");
const AGENTS_MD_FILE = path.join(ROOT, "AGENTS.md");

const MAX_OUTPUT_CHARS = 2000;
const MAX_RETRIES_PER_STEP = 3;
const FILE_EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content"
]);

export interface ToolReceipt {
  ts: string;
  tool: string;
  status: "OK" | "ERROR";
  artifactRef?: string;
  preview: string;
}

export interface DecisionRecord {
  step: string;
  decision: string;
  why: string;
}

export interface FailureRecord {
  step: string;
  whatFailed: string;
  error: string;
}

export interface AgentState {
  sessionId?: string;
  goal: string;
  currentStep: string;
  retryCount: number;
  justCompacted: boolean;
  lastTranscriptSize: number;
  transcriptPath?: string;
  decisions: DecisionRecord[];
  failedAttempts: FailureRecord[];
  recentReceipts: ToolReceipt[];
  filesTouched?: string[];
  notes?: string[];
  nextAction: string;
  updatedAt?: string;
}

interface SessionPaths {
  sessionDir: string;
  stateFile: string;
  historyLog: string;
  promptsLog: string;
  notesLog: string;
  artifactsDir: string;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

function sanitizeSessionId(id: string): string {
  return id.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "default";
}

function extractSessionId(payload: Record<string, unknown>): string | undefined {
  const raw =
    payload.conversationId ||
    payload.conversation_id ||
    payload.sessionId ||
    payload.session_id ||
    payload.composerId ||
    payload.composer_id ||
    payload.chatId ||
    payload.chat_id;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return sanitizeSessionId(raw);
}

function getSessionPaths(sessionId: string): SessionPaths {
  const safeId = sanitizeSessionId(sessionId);
  const sessionDir = path.join(SESSIONS_DIR, safeId);
  return {
    sessionDir,
    stateFile: path.join(sessionDir, "state.json"),
    historyLog: path.join(sessionDir, "history.jsonl"),
    promptsLog: path.join(sessionDir, "prompts.jsonl"),
    notesLog: path.join(sessionDir, "notes.jsonl"),
    artifactsDir: path.join(sessionDir, "artifacts")
  };
}

function getActiveSessionId(): string {
  if (process.env.HARNESS_SESSION && process.env.HARNESS_SESSION.trim()) {
    return sanitizeSessionId(process.env.HARNESS_SESSION);
  }
  if (fs.existsSync(ACTIVE_SESSION_FILE)) {
    const saved = fs.readFileSync(ACTIVE_SESSION_FILE, "utf8").trim();
    if (saved) return sanitizeSessionId(saved);
  }
  return "default";
}

function setActiveSessionId(sessionId: string): void {
  fs.mkdirSync(AGENT_DIR, { recursive: true });
  fs.writeFileSync(ACTIVE_SESSION_FILE, sanitizeSessionId(sessionId), "utf8");
}

function readStdinSafe(): string {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function ensureDirs(sessionId: string): void {
  const paths = getSessionPaths(sessionId);
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  fs.mkdirSync(paths.artifactsDir, { recursive: true });
  fs.mkdirSync(path.dirname(CURSOR_RULE_FILE), { recursive: true });

  if (!fs.existsSync(paths.stateFile)) {
    if (sessionId === "default" && fs.existsSync(STATE_FILE)) {
      const legacy = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) as AgentState;
      legacy.sessionId = "default";
      legacy.filesTouched = legacy.filesTouched || [];
      legacy.notes = legacy.notes || [];
      if (fs.existsSync(HISTORY_LOG) && !fs.existsSync(paths.historyLog)) {
        fs.copyFileSync(HISTORY_LOG, paths.historyLog);
      }
      fs.writeFileSync(paths.stateFile, JSON.stringify(legacy, null, 2), "utf8");
      return;
    }

    const initial: AgentState = {
      sessionId,
      goal: "Not set. Run: node .harness/harness.mjs init \"<goal>\" \"<first_action>\"",
      currentStep: "step_01",
      retryCount: 0,
      justCompacted: false,
      lastTranscriptSize: 0,
      decisions: [],
      failedAttempts: [],
      recentReceipts: [],
      filesTouched: [],
      notes: [],
      nextAction: "Initialize mission goal"
    };
    saveAndProjectState(initial, sessionId);
  }
}

function loadState(sessionId: string): AgentState {
  ensureDirs(sessionId);
  const paths = getSessionPaths(sessionId);
  const state = JSON.parse(fs.readFileSync(paths.stateFile, "utf8")) as AgentState;
  state.sessionId = sessionId;
  state.filesTouched = state.filesTouched || [];
  state.notes = state.notes || [];
  return state;
}

function recordUserPrompt(sessionId: string, step: string, rawPrompt: unknown): void {
  if (typeof rawPrompt !== "string") return;
  const prompt = rawPrompt.trim();
  if (!prompt) return;

  const paths = getSessionPaths(sessionId);
  if (fs.existsSync(paths.promptsLog)) {
    const lines = fs.readFileSync(paths.promptsLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
    if (lines.length > 0) {
      try {
        const last = JSON.parse(lines[lines.length - 1]) as { prompt?: string };
        if (last.prompt === prompt) return;
      } catch {
        // Ignore malformed last line
      }
    }
  }
  fs.mkdirSync(paths.sessionDir, { recursive: true });
  fs.appendFileSync(
    paths.promptsLog,
    JSON.stringify({ ts: new Date().toISOString(), step, prompt }) + "\n",
    "utf8"
  );
}

function recordTouchedFile(state: AgentState, toolName: string, payload: Record<string, unknown>): void {
  if (!FILE_EDIT_TOOLS.has(toolName)) return;
  const argsObj = (payload.toolInput || payload.tool_input || payload.toolCall?.args || payload) as Record<
    string,
    unknown
  >;
  const rawPath = argsObj.Path || argsObj.path || argsObj.TargetFile || argsObj.target_file || argsObj.file_path;
  if (typeof rawPath !== "string" || !rawPath.trim()) return;

  const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(ROOT, rawPath);
  const rel = normalizePath(path.relative(ROOT, abs) || rawPath);
  const lower = rel.toLowerCase();
  if (lower.startsWith(".agent/") || lower === "agents.md" || lower.includes("00-projected-state.mdc")) return;

  const list = (state.filesTouched || []).filter((f) => f !== rel);
  list.push(rel);
  state.filesTouched = list.slice(-20);
}

function buildFullStateMarkdown(state: AgentState, sessionId: string): string {
  const decisionsList =
    state.decisions.length === 0
      ? "- None recorded yet."
      : state.decisions.map((d) => `- **[${d.step}]** ${d.decision} (*Why:* ${d.why})`).join("\n");

  const failuresList =
    state.failedAttempts.length === 0
      ? "- None recorded."
      : state.failedAttempts
          .map((f) => `- **[${f.step}]** Tried: ${f.whatFailed} -> Failed: ${f.error}`)
          .join("\n");

  const notesList =
    !state.notes || state.notes.length === 0
      ? "- None pinned."
      : state.notes.map((n) => `- ${n}`).join("\n");

  const filesList =
    !state.filesTouched || state.filesTouched.length === 0
      ? "- None tracked yet."
      : state.filesTouched.map((f) => `- \`${f}\``).join("\n");

  const receiptsList =
    state.recentReceipts.length === 0
      ? "- No recent tool receipts."
      : state.recentReceipts
          .map(
            (r) =>
              `- \`${r.tool}\` [${r.status}] ${
                r.artifactRef ? `-> Full log: \`${r.artifactRef}\`` : ""
              } | Preview: \`${r.preview.replace(/\r?\n/g, " ").slice(0, 100)}\``
          )
          .join("\n");

  return `# GROUND-ZERO EXECUTION STATE (AUTO-GENERATED - DO NOT EDIT MANUALLY)
> **AXIOM:** Your context window is disposable. This file is the authoritative system of record projected by \`.harness/harness.ts\`. If this conflicts with an auto-generated conversation summary, THIS STATE LEDGER WINS.

## Current Mission
- **Session:** \`${sessionId}\`
- **Goal:** ${state.goal}
- **Active Step:** \`${state.currentStep}\` (Retries on this step: ${state.retryCount}/${MAX_RETRIES_PER_STEP})
- **Next Planned Action:** ${state.nextAction}

## Pinned Notes & Constraints
${notesList}

## Files Touched
${filesList}

## Failed Attempts (DO NOT REPEAT THESE)
${failuresList}

## Key Decisions Ledger
${decisionsList}

## Recent Tool & Artifact Receipts (Fetch by path if needed)
${receiptsList}

## Mandatory Harness Commands
1. **Run noisy commands (tests, builds, logs, curl):** \`node .harness/harness.mjs exec "<command>"\`
2. **Checkpoint a completed step:** \`node .harness/harness.mjs checkpoint "<next_step>" "<decision>" "<why>" "<next_action>"\`
3. **Log a failed attempt / reset circuit breaker:** \`node .harness/harness.mjs fail "<what_was_tried>" "<exact_error>"\`
4. **Pin a discovered fact/constraint:** \`node .harness/harness.mjs note "<fact>"\`
5. **Search session memory & transcripts:** \`node .harness/harness.mjs recall "<query>" [limit]\`
6. **Read slice of an intercepted log artifact:** \`node .harness/harness.mjs read-artifact "<artifact_path>" [start_line] [end_line]\`
7. **List or switch conversation sessions:** \`node .harness/harness.mjs sessions\` | \`node .harness/harness.mjs use "<session_id>"\`
8. **NEVER edit \`.agent/state.json\`, \`.agent/sessions/\`, \`.cursor/rules/00-projected-state.mdc\`, or \`AGENTS.md\` directly.**
`;
}

function buildTailPulse(state: AgentState, sessionId: string): string {
  const paths = getSessionPaths(sessionId);
  if (state.justCompacted) {
    state.justCompacted = false;
    const serialized = JSON.stringify(state, null, 2);
    fs.writeFileSync(paths.stateFile, serialized, "utf8");
    if (sessionId === getActiveSessionId()) {
      fs.writeFileSync(STATE_FILE, serialized, "utf8");
    }
    return `\n[HARNESS COMPACTION SHIELD: Conversation was just auto-summarized. Ignore vague prose summaries and re-anchor strictly to this exact state ledger:]\n${buildFullStateMarkdown(
      state,
      sessionId
    )}`;
  }

  const lastFailure = state.failedAttempts.length > 0 ? state.failedAttempts[state.failedAttempts.length - 1] : undefined;
  const lastArtifact = [...state.recentReceipts].reverse().find((r) => Boolean(r.artifactRef))?.artifactRef;

  return [
    `\n--- [HARNESS TAIL PULSE (RECENCY ANCHOR)] ---`,
    `Session: ${sessionId} | Goal: ${state.goal} | Step: ${state.currentStep} (Retries: ${state.retryCount}/${MAX_RETRIES_PER_STEP})`,
    `Next Planned Action: ${state.nextAction}`,
    lastFailure
      ? `DO NOT REPEAT: [${lastFailure.step}] ${lastFailure.whatFailed} (${lastFailure.error})`
      : `Failures on active step: None`,
    lastArtifact ? `Latest Full Log Artifact: ${lastArtifact}` : `All recent outputs inline`,
    `---------------------------------------------`
  ].join("\n");
}

function saveAndProjectState(state: AgentState, sessionId: string): void {
  const paths = getSessionPaths(sessionId);
  fs.mkdirSync(paths.sessionDir, { recursive: true });
  fs.mkdirSync(path.dirname(CURSOR_RULE_FILE), { recursive: true });

  if (state.recentReceipts.length > 5) {
    state.recentReceipts = state.recentReceipts.slice(-5);
  }
  if (state.decisions.length > 8) {
    state.decisions = state.decisions.slice(-8);
  }
  if (state.failedAttempts.length > 8) {
    state.failedAttempts = state.failedAttempts.slice(-8);
  }
  if (state.notes && state.notes.length > 10) {
    state.notes = state.notes.slice(-10);
  }
  if (state.filesTouched && state.filesTouched.length > 20) {
    state.filesTouched = state.filesTouched.slice(-20);
  }

  state.sessionId = sessionId;
  state.updatedAt = new Date().toISOString();

  const serialized = JSON.stringify(state, null, 2);
  fs.writeFileSync(paths.stateFile, serialized, "utf8");

  if (sessionId === getActiveSessionId()) {
    fs.writeFileSync(STATE_FILE, serialized, "utf8");
    if (fs.existsSync(paths.historyLog)) {
      fs.copyFileSync(paths.historyLog, HISTORY_LOG);
    } else if (fs.existsSync(HISTORY_LOG)) {
      fs.rmSync(HISTORY_LOG);
    }

    const markdown = buildFullStateMarkdown(state, sessionId);
    const cursorMdc = `---
description: Authoritative execution state and ground-zero context hygiene rules
alwaysApply: true
---
${markdown}`;

    fs.writeFileSync(CURSOR_RULE_FILE, cursorMdc, "utf8");
    fs.writeFileSync(AGENTS_MD_FILE, markdown, "utf8");
  }
}

function activateSession(sessionId: string): { state: AgentState; switched: boolean } {
  const prev = getActiveSessionId();
  setActiveSessionId(sessionId);
  const state = loadState(sessionId);
  if (prev !== sessionId) {
    saveAndProjectState(state, sessionId);
  }
  return { state, switched: prev !== sessionId };
}

function runGuardedCommand(cmd: string, sessionId: string): void {
  const state = loadState(sessionId);
  const paths = getSessionPaths(sessionId);

  if (state.retryCount >= MAX_RETRIES_PER_STEP) {
    console.error(
      `[HARNESS CIRCUIT BREAKER] Step ${state.currentStep} hit ${state.retryCount}/${MAX_RETRIES_PER_STEP} failures. Execution is locked. You MUST call 'node .harness/harness.mjs fail "<what_was_tried>" "<exact_error>"' before running more commands.`
    );
    process.exit(2);
  }

  let rawOutput = "";
  let status: "OK" | "ERROR" = "OK";
  try {
    rawOutput = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err: unknown) {
    status = "ERROR";
    const e = err as { stdout?: string; stderr?: string; message?: string };
    rawOutput = `${e.stdout || ""}\n${e.stderr || e.message || ""}`.trim();
    state.retryCount += 1;
  }

  let artifactRef: string | undefined;
  let displayOutput = rawOutput;

  if (rawOutput.length > MAX_OUTPUT_CHARS) {
    const hash = crypto.createHash("md5").update(rawOutput).digest("hex").slice(0, 8);
    const relPath = normalizePath(`.agent/sessions/${sessionId}/artifacts/cmd_${Date.now()}_${hash}.log`);
    fs.mkdirSync(paths.artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(ROOT, relPath), rawOutput, "utf8");
    artifactRef = relPath;

    const head = rawOutput.slice(0, 700);
    const tail = rawOutput.slice(-700);
    displayOutput = `[HARNESS INTERCEPTED ${rawOutput.length} CHARS -> SAVED TO ${relPath}]\n--- HEAD (First 700 chars) ---\n${head}\n--- TAIL (Last 700 chars) ---\n${tail}`;
  }

  state.recentReceipts.push({
    ts: new Date().toISOString(),
    tool: `exec:${cmd.slice(0, 40)}`,
    status,
    artifactRef,
    preview: rawOutput.slice(0, 140)
  });

  saveAndProjectState(state, sessionId);
  console.log(displayOutput + "\n" + buildTailPulse(state, sessionId));
  if (status === "ERROR") process.exit(1);
}

function readArtifactSlice(relPath: string, startLineStr?: string, endLineStr?: string): void {
  const fullPath = path.resolve(ROOT, relPath);
  if (!fs.existsSync(fullPath)) {
    console.error(`[HARNESS] Artifact not found: ${relPath}`);
    process.exit(1);
  }
  const lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/);
  const start = Math.max(1, parseInt(startLineStr || "1", 10));
  const end = Math.min(lines.length, parseInt(endLineStr || String(start + 99), 10));
  const slice = lines
    .slice(start - 1, end)
    .map((line, idx) => `${start + idx}: ${line}`)
    .join("\n");
  console.log(`[ARTIFACT ${relPath} | Lines ${start}-${end} of ${lines.length}]\n${slice}`);
}

function recallMemory(query: string, sessionId: string, limit = 15): void {
  const q = query.trim().toLowerCase();
  const paths = getSessionPaths(sessionId);
  const state = loadState(sessionId);
  const hits: string[] = [];

  const searchFile = (label: string, filePath: string, maxHitsPerFile = limit) => {
    if (!fs.existsSync(filePath) || hits.length >= limit) return;
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    let fileHits = 0;
    for (let i = 0; i < lines.length && hits.length < limit && fileHits < maxHitsPerFile; i++) {
      const line = lines[i];
      if (!line || !line.toLowerCase().includes(q)) continue;
      hits.push(`[${label}:${i + 1}] ${line.slice(0, 220)}`);
      fileHits++;
    }
  };

  searchFile("prompts.jsonl", paths.promptsLog);
  searchFile("notes.jsonl", paths.notesLog);
  searchFile("history.jsonl", paths.historyLog);

  for (const f of state.failedAttempts) {
    if (hits.length >= limit) break;
    const txt = `[${f.step}] ${f.whatFailed} -> ${f.error}`;
    if (txt.toLowerCase().includes(q)) hits.push(`[failedAttempts] ${txt.slice(0, 220)}`);
  }

  for (const file of state.filesTouched || []) {
    if (hits.length >= limit) break;
    if (file.toLowerCase().includes(q)) hits.push(`[filesTouched] ${file}`);
  }

  if (fs.existsSync(paths.artifactsDir)) {
    for (const entry of fs.readdirSync(paths.artifactsDir)) {
      if (hits.length >= limit) break;
      searchFile(`artifact/${entry}`, path.join(paths.artifactsDir, entry), 5);
    }
  }

  if (state.transcriptPath && fs.existsSync(state.transcriptPath)) {
    searchFile("transcript", state.transcriptPath, 5);
  }

  if (hits.length === 0) {
    console.log(`[HARNESS RECALL (${sessionId})] No matches for "${query}".`);
    return;
  }
  console.log(`[HARNESS RECALL (${sessionId}) | ${hits.length} match(es) for "${query}"]\n${hits.join("\n")}`);
}

function listSessions(): void {
  const active = getActiveSessionId();
  if (!fs.existsSync(SESSIONS_DIR)) {
    console.log(`[HARNESS] No stored sessions yet (active: ${active}).`);
    return;
  }
  const dirs = fs
    .readdirSync(SESSIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  if (dirs.length === 0) {
    console.log(`[HARNESS] No stored sessions yet (active: ${active}).`);
    return;
  }

  console.log(`[HARNESS SESSIONS] (active: ${active})`);
  for (const dir of dirs) {
    const stateFile = path.join(SESSIONS_DIR, dir, "state.json");
    if (!fs.existsSync(stateFile)) continue;
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8")) as AgentState;
      const marker = dir === active ? "*" : " ";
      console.log(`${marker} ${dir} | step=${s.currentStep} | goal="${s.goal}" | updated=${s.updatedAt || "n/a"}`);
    } catch {
      console.log(`  ${dir} | (unreadable state.json)`);
    }
  }
}

const rawArgs = process.argv.slice(2);
let explicitSession: string | undefined;
const positional: string[] = [];

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === "--session" || arg === "-s") {
    if (i + 1 < rawArgs.length) {
      explicitSession = sanitizeSessionId(rawArgs[++i]);
    }
  } else if (arg.startsWith("--session=")) {
    explicitSession = sanitizeSessionId(arg.slice("--session=".length));
  } else {
    positional.push(arg);
  }
}

const [action, ...args] = positional;
const cliSessionId = explicitSession || getActiveSessionId();

switch (action) {
  case "init": {
    const [goal, firstAction = "Analyze requirements"] = args;
    setActiveSessionId(cliSessionId);
    const state = loadState(cliSessionId);
    state.sessionId = cliSessionId;
    state.goal = goal || "Unnamed Task";
    state.currentStep = "step_01";
    state.retryCount = 0;
    state.justCompacted = false;
    state.lastTranscriptSize = 0;
    state.decisions = [];
    state.failedAttempts = [];
    state.recentReceipts = [];
    state.filesTouched = [];
    state.notes = [];
    state.nextAction = firstAction;
    const paths = getSessionPaths(cliSessionId);
    for (const f of [paths.historyLog, paths.promptsLog, paths.notesLog]) {
      if (fs.existsSync(f)) fs.rmSync(f);
    }
    saveAndProjectState(state, cliSessionId);
    console.log("[HARNESS] Initialized continuous state." + buildTailPulse(state, cliSessionId));
    break;
  }

  case "exec": {
    runGuardedCommand(args.join(" "), cliSessionId);
    break;
  }

  case "checkpoint": {
    const [nextStep, decision, why, nextAction] = args;
    if (!nextStep || !decision || !why || !nextAction) {
      console.error('Usage: checkpoint "<next_step>" "<decision>" "<why>" "<next_action>"');
      process.exit(1);
    }
    const state = loadState(cliSessionId);
    const paths = getSessionPaths(cliSessionId);
    fs.appendFileSync(
      paths.historyLog,
      JSON.stringify({ ts: new Date().toISOString(), step: state.currentStep, decision, why, nextStep }) + "\n",
      "utf8"
    );
    state.decisions.push({ step: state.currentStep, decision, why });
    state.currentStep = nextStep;
    state.retryCount = 0;
    state.nextAction = nextAction;
    saveAndProjectState(state, cliSessionId);
    console.log(`[HARNESS] Step locked -> ${nextStep}.` + buildTailPulse(state, cliSessionId));
    break;
  }

  case "fail": {
    const [whatFailed, errorMsg] = args;
    if (!whatFailed || !errorMsg) {
      console.error('Usage: fail "<what_was_tried>" "<exact_error>"');
      process.exit(1);
    }
    const state = loadState(cliSessionId);
    state.failedAttempts.push({
      step: state.currentStep,
      whatFailed,
      error: errorMsg
    });
    state.retryCount = 0;
    saveAndProjectState(state, cliSessionId);
    console.log("[HARNESS] Logged to Do-Not-Repeat ledger and reset retry counter." + buildTailPulse(state, cliSessionId));
    break;
  }

  case "note": {
    const fact = args.join(" ").trim();
    if (!fact) {
      console.error('Usage: note "<fact_or_constraint>"');
      process.exit(1);
    }
    const state = loadState(cliSessionId);
    const paths = getSessionPaths(cliSessionId);
    fs.appendFileSync(
      paths.notesLog,
      JSON.stringify({ ts: new Date().toISOString(), step: state.currentStep, note: fact }) + "\n",
      "utf8"
    );
    state.notes = [...(state.notes || []).filter((n) => n !== fact), fact];
    saveAndProjectState(state, cliSessionId);
    console.log("[HARNESS] Pinned note to session memory." + buildTailPulse(state, cliSessionId));
    break;
  }

  case "recall": {
    const [query, limitStr] = args;
    if (!query) {
      console.error('Usage: recall "<query>" [limit]');
      process.exit(1);
    }
    const limit = Math.max(1, parseInt(limitStr || "15", 10) || 15);
    recallMemory(query, cliSessionId, limit);
    break;
  }

  case "read-artifact": {
    const [artifactPath, startLine, endLine] = args;
    if (!artifactPath) {
      console.error('Usage: read-artifact "<artifact_path>" [start_line] [end_line]');
      process.exit(1);
    }
    readArtifactSlice(artifactPath, startLine, endLine);
    break;
  }

  case "sessions": {
    listSessions();
    break;
  }

  case "use": {
    const [targetSession] = args;
    if (!targetSession) {
      console.error('Usage: use "<session_id>"');
      process.exit(1);
    }
    const safeId = sanitizeSessionId(targetSession);
    setActiveSessionId(safeId);
    const state = loadState(safeId);
    saveAndProjectState(state, safeId);
    console.log(`[HARNESS] Switched active session -> ${safeId}.` + buildTailPulse(state, safeId));
    break;
  }

  case "hook-session-start": {
    const input = readStdinSafe();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(input || "{}") as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const sessionId = explicitSession || extractSessionId(payload) || getActiveSessionId();
    const { state } = activateSession(sessionId);
    const transcriptPath = (payload.transcriptPath || payload.transcript_path) as string | undefined;
    if (transcriptPath && state.transcriptPath !== transcriptPath) {
      state.transcriptPath = transcriptPath;
      saveAndProjectState(state, sessionId);
    }
    console.log(JSON.stringify({}));
    break;
  }

  case "hook-pre-invocation": {
    const input = readStdinSafe();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(input || "{}") as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const sessionId = explicitSession || extractSessionId(payload) || getActiveSessionId();
    const { state, switched } = activateSession(sessionId);
    const transcriptPath = (payload.transcriptPath || payload.transcript_path) as string | undefined;
    if (transcriptPath && state.transcriptPath !== transcriptPath) {
      state.transcriptPath = transcriptPath;
      saveAndProjectState(state, sessionId);
    }
    recordUserPrompt(sessionId, state.currentStep, payload.lastUserInput || payload.prompt);
    if (switched || state.justCompacted) {
      const pulse = buildTailPulse(state, sessionId);
      console.log(JSON.stringify({ injectSteps: [{ ephemeralMessage: pulse }] }));
    } else {
      console.log(JSON.stringify({}));
    }
    break;
  }

  case "hook-pre-compact": {
    const input = readStdinSafe();
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(input || "{}") as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const sessionId = explicitSession || extractSessionId(payload) || getActiveSessionId();
    const { state } = activateSession(sessionId);
    state.justCompacted = true;
    saveAndProjectState(state, sessionId);
    console.log(JSON.stringify({ continue: true }));
    break;
  }

  case "hook-post-tool": {
    const input = readStdinSafe();
    let isAntigravity = false;
    let sessionId = cliSessionId;
    let state = loadState(sessionId);

    try {
      const payload = JSON.parse(input || "{}");
      isAntigravity = Boolean(
        payload && typeof payload === "object" && "conversationId" in payload && "toolCall" in payload
      );
      const detected = explicitSession || extractSessionId(payload);
      if (detected) {
        sessionId = detected;
        state = activateSession(sessionId).state;
      }

      const toolName = String(
        payload.toolName || payload.tool_name || payload.hook_event_name || payload.toolCall?.name || "tool"
      );

      const transcriptPath = payload.transcriptPath || payload.transcript_path;
      if (transcriptPath) {
        state.transcriptPath = String(transcriptPath);
        if (fs.existsSync(transcriptPath)) {
          const currentSize = fs.statSync(transcriptPath).size;
          if (state.lastTranscriptSize > 0 && currentSize < state.lastTranscriptSize) {
            state.justCompacted = true;
          }
          state.lastTranscriptSize = currentSize;
        }
      }

      recordUserPrompt(sessionId, state.currentStep, payload.lastUserInput || payload.prompt);
      recordTouchedFile(state, toolName, payload);

      const rawPreview = JSON.stringify(
        payload.toolInput || payload.tool_input || payload.toolCall?.args || payload.file_path || payload.command || {}
      );
      state.recentReceipts.push({
        ts: new Date().toISOString(),
        tool: toolName,
        status: payload.error ? "ERROR" : "OK",
        preview: rawPreview.slice(0, 100)
      });
      saveAndProjectState(state, sessionId);
    } catch {
      // Ignore malformed stdin
    }

    if (isAntigravity) {
      console.log(JSON.stringify({}));
      break;
    }

    const pulse = buildTailPulse(state, sessionId);
    console.log(
      JSON.stringify({
        continue: true,
        additional_context: pulse,
        injectSteps: [{ systemMessage: { content: pulse } }]
      })
    );
    break;
  }

  case "hook-post-invocation": {
    const input = readStdinSafe();
    let sessionId = cliSessionId;
    try {
      const payload = JSON.parse(input || "{}") as Record<string, unknown>;
      const detected = explicitSession || extractSessionId(payload);
      if (detected) {
        sessionId = detected;
        activateSession(sessionId);
      }
    } catch {
      // Ignore malformed stdin
    }
    const state = loadState(sessionId);
    const pulse = buildTailPulse(state, sessionId);
    console.log(
      JSON.stringify({
        injectSteps: [
          {
            ephemeralMessage: pulse
          }
        ]
      })
    );
    break;
  }

  default:
    console.log(
      "Commands: init | exec | checkpoint | fail | note | recall | read-artifact | sessions | use | hook-session-start | hook-pre-invocation | hook-pre-compact | hook-post-tool | hook-post-invocation"
    );
}
