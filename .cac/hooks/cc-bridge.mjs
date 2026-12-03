#!/usr/bin/env node
// .cac/hooks/cc-bridge.mjs — Unified single-source-of-truth hook dispatcher bridging `.cac/` (CodeAgent CLI)
// to `.claude/hooks/*.mjs` (cc-base) on Windows PowerShell, WSL, Linux, and macOS.
// Zero npm dependencies; all subprocesses use `shell: false` and `windowsHide: true`.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ensureCcLinks,
  git,
  gitStateOf,
  parseEventJson,
  projectDir,
  readStdinRaw,
  readTextFile,
  sameDir,
  subagentIdOf,
  toPosix,
} from './lib/root.mjs';
import {
  checkDangerousCommand,
  checkSecretExfilWithMeta,
} from './lib/ps-floor.mjs';

const WRITER_SUBAGENTS = new Set(['implementer', 'tester']);
const EXEC_ROLES = new Set(['implementer', 'code-reviewer', 'tester', 'deployer']);
const EXEMPT_ROLES = new Set([
  'researcher',
  'impact-analyst',
  'evolution-runner',
  'feedback-observer',
  'progress-recorder',
  'domain-recorder',
]);

const HIDDEN_ADAPTER_DIR_RE = /^\.(?:claude|cac|agents|cursor)(?:\/|$)/i;
const WRITE_EXEMPT_RE = /^(?:\.(?:claude|cac|agents|cursor)\/|domain\/|docs\/|AGENTS\.md$|CLAUDE\.md$|Product-Spec|DEV-PLAN|progress(?:\.archive)?\.md$|CHANGELOG)|\.(?:md|json|toml|sh|ps1)$/i;
const WRITE_SOURCE_RE = /(?:^|\/)(?:src|app|lib|components|pages|api|server|client|utils|models|services)\//;

const STATUS_FOUR_RE = /(?:^|\n)[\s>*+-]*\**\s*(?:Status|状态)\s*\**\s*[:：]\s*`?\**\s*(DONE_WITH_CONCERNS|DONE|NEEDS_CONTEXT|BLOCKED)\b/i;
const TESTER_VERDICT_RE = /(?:^|\n)[\s>*+-]*\**\s*(?:Status|状态|Verdict|测试结论|结论)\s*\**\s*[:：]\s*`?\**\s*(PASS|FAIL)\b/i;
const EVIDENCE_RE = /(?:^|\n)[\s>*+-]*\**\s*(?:Evidence|证据)\s*\**\s*[:：]/i;

const RELEASE_CTX = '发布前置卡点提醒（release-gate 注入）：① 打包前必过测试卡点——test-builder 全量跑，报绿须附运行清单（跑了哪些文件、各自结果），证据=运行器真实输出；② fast 档绝不豁免发布卡点；③ 部署完成后主 Agent 必须独立核查部署三件套（容器/构建时间戳+镜像 tag / 健康检查端点 / live 冒烟），绝不盲信 deployer 自报。';

const IGNORED_TOP_ENTRIES = new Set(['node_modules', 'Thumbs.db', 'desktop.ini']);
const FAST_MAX_SECONDS = 8 * 3600;
const TDD_MARK_TTL_MS = 2 * 3600 * 1000;
const GIT_COMMIT_CMD_RE = /(?:^|[\s;&|(){}'"`])git(?:\.exe)?(?:\s+-\S+(?:\s+\S+)?)*\s+commit(?:\s|$)/i;

function emit(obj) {
  fs.writeSync(1, JSON.stringify(obj) + '\n');
}

function say(text) {
  fs.writeSync(2, String(text) + '\n');
}

function emitContext(hookEventName, additionalContext, extraTopLevel = {}) {
  emit({
    ...extraTopLevel,
    hookSpecificOutput: {
      hookEventName,
      additionalContext: String(additionalContext),
    },
  });
}

function pendingReviewFiles(root) {
  const r = readTextFile(path.join(root, '.claude', '.needs-review'));
  return String(r.text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && l !== 'clean');
}

function appendGateBlockLog(root, hookName, reason) {
  try {
    if (!root) return;
    const cleanHook = String(hookName || 'cc-bridge').replace(/[\r\n\t]+/g, ' ').trim() || 'cc-bridge';
    const firstLine = String(reason ?? '').split(/\r?\n/)[0].replace(/\t+/g, ' ');
    const ts = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const line = `${ts}\t${cleanHook}\t${firstLine}\n`;

    const claudeDir = path.join(root, '.claude');
    if (fs.existsSync(claudeDir) && fs.statSync(claudeDir).isDirectory()) {
      const evDir = path.join(claudeDir, 'evidence');
      fs.mkdirSync(evDir, { recursive: true });
      fs.appendFileSync(path.join(evDir, 'gate-block.log'), line, 'utf8');
    } else {
      const cacRuntime = path.join(root, '.cac', '.runtime');
      fs.mkdirSync(cacRuntime, { recursive: true });
      fs.appendFileSync(path.join(cacRuntime, 'gate-block.log'), line, 'utf8');
    }
  } catch {
    /* sidecar log failure never alters gate decision */
  }
}

function buildStartupSnapshot(root) {
  const yn = (rel) => (fs.existsSync(path.join(root, rel)) ? '已存在' : '未创建');
  const readable = fs.existsSync(path.join(root, 'docs', 'readable', 'index.html')) ? '已生成' : '未初始化';

  let visible = [];
  try {
    visible = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.') && !IGNORED_TOP_ENTRIES.has(e.name))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
  } catch {
    visible = [];
  }

  const topDesc = visible.length === 0
    ? '空（仅含隐藏治理目录 .claude/ 与 .cac/，尚未创建业务代码与文档）'
    : visible.slice(0, 8).join('、') + (visible.length > 8 ? ` 等共 ${visible.length} 项` : '');

  return [
    '📍 当前项目启动快照（SessionStart 已实查，首轮打招呼/问路请直接据此秒回，无需再调 Bash/ls/Glob 探测目录）：',
    `- Product-Spec: ${yn('Product-Spec.md')} | Design-Brief: ${yn('Design-Brief.md')} | DEV-PLAN: ${yn('DEV-PLAN.md')} | progress.md: ${yn('progress.md')} | 人读文档: ${readable}`,
    `- 顶层可见业务项: ${topDesc}`,
  ].join('\n');
}

function resolveRealOrSelf(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  }
}

function resolveRealWithAncestors(p) {
  const abs = path.resolve(String(p));
  let cur = abs;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch {
      try {
        const realFallback = fs.realpathSync(cur);
        return tail.length > 0 ? path.join(realFallback, ...tail) : realFallback;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) return abs;
        tail.unshift(path.basename(cur));
        cur = parent;
      }
    }
  }
}

function computeGitCeiling(root, existingCeiling = '') {
  const candidates = [];
  const realParent = path.dirname(resolveRealOrSelf(root));
  const lexParent = path.dirname(path.resolve(root));
  if (realParent) candidates.push(realParent);
  if (lexParent && lexParent !== realParent) candidates.push(lexParent);

  const parts = String(existingCeiling || '')
    .split(path.delimiter)
    .filter(Boolean);
  for (const cand of candidates) {
    const exists = parts.some((p) =>
      process.platform === 'win32' ? p.toLowerCase() === cand.toLowerCase() : p === cand,
    );
    if (!exists) parts.push(cand);
  }
  return parts.join(path.delimiter);
}

function setEnvKeyCaseSafe(env, canonicalKey, value) {
  if (process.platform === 'win32') {
    const targetLower = canonicalKey.toLowerCase();
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === targetLower && k !== canonicalKey) {
        delete env[k];
      }
    }
  }
  env[canonicalKey] = value;
}

function collectEnvValuesCaseSafe(env, canonicalKey) {
  if (process.platform !== 'win32') {
    return env[canonicalKey] ? [String(env[canonicalKey])] : [];
  }
  const targetLower = canonicalKey.toLowerCase();
  const vals = [];
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === targetLower && env[k]) {
      vals.push(String(env[k]));
    }
  }
  return vals;
}

function normalizePathEntryForDedup(entry) {
  const trimmed = String(entry || '').trim().replace(/[/\\]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function buildChildEnv(root, gs) {
  const env = { ...process.env };
  setEnvKeyCaseSafe(env, 'CLAUDE_PROJECT_DIR', root);

  // Prevent cc-base hooks from escaping up to an unowned parent directory's `.git`
  if (gs && gs.inGit && !gs.ownRepo && !gs.trackedSubdir) {
    const existingCeiling = collectEnvValuesCaseSafe(env, 'GIT_CEILING_DIRECTORIES').join(path.delimiter);
    setEnvKeyCaseSafe(env, 'GIT_CEILING_DIRECTORIES', computeGitCeiling(root, existingCeiling));
  }

  const rawPathVals = collectEnvValuesCaseSafe(env, 'PATH');
  const mergedEntries = [];
  const seenNorm = new Set();
  for (const pv of rawPathVals) {
    for (const part of pv.split(path.delimiter)) {
      if (!part) continue;
      const norm = normalizePathEntryForDedup(part);
      if (!norm || seenNorm.has(norm)) continue;
      seenNorm.add(norm);
      mergedEntries.push(part);
    }
  }

  const localBin = path.join(root, 'node_modules', '.bin');
  let shouldWritePath = process.platform === 'win32' && rawPathVals.length > 0;
  try {
    if (fs.existsSync(localBin) && fs.statSync(localBin).isDirectory()) {
      const localBinNorm = normalizePathEntryForDedup(localBin);
      if (!seenNorm.has(localBinNorm)) {
        mergedEntries.unshift(localBin);
        shouldWritePath = true;
      }
    }
  } catch {
    /* ignore stat errors on node_modules/.bin */
  }
  if (shouldWritePath) {
    setEnvKeyCaseSafe(env, 'PATH', mergedEntries.join(path.delimiter));
  }
  return env;
}

function invokeCcHook(root, hookFile, rawStdin, gs = null) {
  const scriptPath = path.join(root, '.claude', 'hooks', hookFile);
  if (!fs.existsSync(scriptPath)) {
    return { missing: true, status: 0, stdout: '', stderr: '' };
  }
  const r = spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    input: rawStdin,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
    windowsHide: true,
    env: buildChildEnv(root, gs),
  });
  return {
    missing: false,
    status: r.status === null || r.status === undefined ? 1 : r.status,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || ''),
    error: r.error || null,
  };
}

function parseJsonLines(stdout) {
  const objs = [];
  const rawLines = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const parsed = JSON.parse(t);
      if (parsed && typeof parsed === 'object') {
        objs.push(parsed);
        continue;
      }
    } catch {
      // keep raw text fallback
    }
    rawLines.push(t);
  }
  return { objs, rawLines };
}

function extractAdditionalContexts(stdout) {
  const { objs, rawLines } = parseJsonLines(stdout);
  const parts = [];
  for (const obj of objs) {
    const nested = obj?.hookSpecificOutput?.additionalContext;
    if (typeof nested === 'string' && nested.trim()) {
      parts.push(nested.trim());
    } else if (typeof obj.additionalContext === 'string' && obj.additionalContext.trim()) {
      parts.push(obj.additionalContext.trim());
    }
  }
  for (const rl of rawLines) parts.push(rl);
  return parts;
}

function hasBlockingJson(stdout) {
  const { objs } = parseJsonLines(stdout);
  for (const obj of objs) {
    if (obj.decision === 'block') return true;
    if (obj?.hookSpecificOutput?.permissionDecision === 'deny') return true;
  }
  return false;
}

function toFiniteEpoch(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

async function resolveClaudeTierAndMode(root, hookId = '') {
  const tierModPath = path.join(root, '.claude', 'hooks', 'lib', 'tier.mjs');
  if (fs.existsSync(tierModPath)) {
    try {
      process.env.CLAUDE_PROJECT_DIR = root;
      const m = await import(pathToFileURL(tierModPath).href);
      const eff = m.effectiveTier({ projectDir: root });
      const mode = hookId ? m.gateMode(hookId, { projectDir: root }) : 'block';
      return { tier: eff?.tier || 'standard', mode };
    } catch {
      // Fallback below
    }
  }

  // Lightweight fallback reading .claude/.runtime/tier.json directly (aligned with cc-base tier.mjs 8h cap)
  const tierFile = path.join(root, '.claude', '.runtime', 'tier.json');
  const r = readTextFile(tierFile);
  if (r.text) {
    try {
      const v = JSON.parse(r.text.replace(/\r/g, ''));
      const nowSec = Math.floor(Date.now() / 1000);
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (
          v.tier === 'fast' &&
          v.sticky === true &&
          v.expires_epoch === null &&
          Number.isFinite(toFiniteEpoch(v.set_epoch)) &&
          typeof v.reason === 'string' &&
          v.reason.trim() !== ''
        ) {
          return { tier: 'fast', mode: 'advise' };
        }
        if (v.tier === 'fast') {
          const setAt = toFiniteEpoch(v.set_epoch);
          const rawExp = toFiniteEpoch(v.expires_epoch);
          if (Number.isFinite(setAt) && Number.isFinite(rawExp)) {
            const cappedExp = Math.min(rawExp, Math.min(setAt, nowSec) + FAST_MAX_SECONDS);
            if (nowSec < cappedExp) {
              return { tier: 'fast', mode: 'advise' };
            }
          }
          return { tier: 'standard', mode: 'block' };
        }
        if (v.tier === 'standard' || v.tier === 'strict') {
          if (v.expires_epoch === null || v.expires_epoch === undefined) {
            return { tier: v.tier, mode: 'block' };
          }
          const exp = toFiniteEpoch(v.expires_epoch);
          if (Number.isFinite(exp) && nowSec < exp) {
            return { tier: v.tier, mode: 'block' };
          }
        }
      }
    } catch {
      /* ignore corrupt tier.json */
    }
  }
  return { tier: 'standard', mode: 'block' };
}

function resolveWriteRelPath(rawPath, root) {
  const posixRaw = toPosix(rawPath).trim();
  if (!posixRaw) return { relPath: '', insideRoot: false };

  const isWinAbs = /^[A-Za-z]:\//.test(posixRaw);
  const isPosixAbs = posixRaw.startsWith('/');

  if (isPosixAbs || isWinAbs) {
    const caseInsensitive = process.platform === 'win32' || isWinAbs;
    const foldedAbs = isWinAbs
      ? posixRaw.slice(0, 2) + path.posix.normalize(posixRaw.slice(2))
      : path.posix.normalize(posixRaw);

    const rootCandidates = [];
    const pushRootCandidate = (p) => {
      if (!p) return;
      const norm = toPosix(p).replace(/\/+$/, '');
      if (!norm) return;
      const dup = rootCandidates.some((c) =>
        caseInsensitive ? c.toLowerCase() === norm.toLowerCase() : c === norm,
      );
      if (!dup) rootCandidates.push(norm);
    };
    pushRootCandidate(path.resolve(root));
    pushRootCandidate(resolveRealOrSelf(root));

    const matchAgainstCandidates = (targetPosix) => {
      for (const cand of rootCandidates) {
        const cmpRoot = caseInsensitive ? cand.toLowerCase() : cand;
        const cmpTarget = caseInsensitive ? targetPosix.toLowerCase() : targetPosix;
        if (cmpTarget === cmpRoot) return { relPath: '.', insideRoot: true };
        if (cmpTarget.startsWith(`${cmpRoot}/`)) {
          return { relPath: targetPosix.slice(cand.length + 1), insideRoot: true };
        }
      }
      return null;
    };

    const directHit = matchAgainstCandidates(foldedAbs);
    if (directHit) return directHit;

    // Secondary realpath check (handles Windows 8.3 short names & symlinked parent workspaces)
    if ((process.platform === 'win32' && isWinAbs) || (process.platform !== 'win32' && isPosixAbs)) {
      const realTargetPosix = toPosix(resolveRealWithAncestors(rawPath));
      const realHit = matchAgainstCandidates(realTargetPosix);
      if (realHit) return realHit;
    }

    return { relPath: foldedAbs, insideRoot: false };
  }

  const foldedRel = path.posix.normalize(posixRaw).replace(/^(?:\.\/)+/, '');
  if (foldedRel === '..' || foldedRel.startsWith('../')) {
    return { relPath: foldedRel, insideRoot: false };
  }
  return { relPath: foldedRel, insideRoot: true };
}

function findTsconfig(startRoot) {
  let level = [startRoot];
  for (let depth = 0; depth <= 3 && level.length > 0; depth += 1) {
    const next = [];
    for (const dir of level) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isFile() && e.name === 'tsconfig.json') return path.join(dir, e.name);
      }
      for (const e of entries) {
        if (
          e.isDirectory() &&
          !e.isSymbolicLink() &&
          e.name !== 'node_modules' &&
          e.name !== '.next' &&
          e.name !== '.git'
        ) {
          next.push(path.join(dir, e.name));
        }
      }
    }
    level = next;
  }
  return null;
}

function findLocalTscJs(tsconfigDir, root, topLevel) {
  const stopDir = path.resolve(topLevel || root);
  const stopCmp = process.platform === 'win32' ? stopDir.toLowerCase() : stopDir;
  let cur = path.resolve(tsconfigDir);
  for (;;) {
    const cand = path.join(cur, 'node_modules', 'typescript', 'bin', 'tsc');
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch {
      /* ignore */
    }
    const curCmp = process.platform === 'win32' ? cur.toLowerCase() : cur;
    if (curCmp === stopCmp) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function isFreshTddMark(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && Date.now() - st.mtimeMs <= TDD_MARK_TTL_MS;
  } catch {
    return false;
  }
}

function validateEnvelope(text, role) {
  const s = String(text || '');
  const hasFourState = STATUS_FOUR_RE.test(s);
  const hasTesterPassFail = role === 'tester' && TESTER_VERDICT_RE.test(s);
  const hasStatus = hasFourState || hasTesterPassFail;
  const hasEvidence = EVIDENCE_RE.test(s);
  const missing = [];
  if (!hasStatus) {
    missing.push(role === 'tester' ? 'Status(四态或PASS/FAIL)' : 'Status(DONE|DONE_WITH_CONCERNS|NEEDS_CONTEXT|BLOCKED)');
  }
  if (!hasEvidence) missing.push('Evidence');
  return { ok: missing.length === 0, missing };
}

// ---------------------------------------------------------------------------
// Event Handlers
// ---------------------------------------------------------------------------

function handleSessionStart(root, ev, rawStdin, hasCcHooks, gs) {
  const sections = [];

  if (fs.existsSync(path.join(root, '.cac', '.runtime', 'install.marker'))) {
    sections.push('⚠️ 上次 cac-base-link 安装未完成（存在 .cac/.runtime/install.marker）：请重跑 setup.ps1 或 setup.sh 补装。');
  }

  // 1. Auto-create or self-heal .cac/skills & .cac/agents links BEFORE checking hasCcHooks
  ensureCcLinks(root);

  if (!hasCcHooks) {
    sections.push('⚠️ 检测到当前目录尚未安装 cc-base（缺失 .claude/），cac-base-link 桥接目标不存在，请先安装 cc-base。');
    sections.push(buildStartupSnapshot(root));
    emitContext('SessionStart', sections.join('\n\n'));
    return;
  }

  // 2. Invoke check-evolution.mjs & session-rules-banner.mjs
  for (const hookName of ['check-evolution.mjs', 'session-rules-banner.mjs']) {
    const r = invokeCcHook(root, hookName, rawStdin, gs);
    if (r.stderr.trim()) say(r.stderr.trimEnd());
    sections.push(...extractAdditionalContexts(r.stdout));
  }

  // 3. Git worktree recap vs unowned parent `.git` boundary notice
  if (gs.ownRepo || gs.trackedSubdir) {
    const r = invokeCcHook(root, 'recap-on-dirty.mjs', rawStdin, gs);
    if (r.stderr.trim()) say(r.stderr.trimEnd());
    sections.push(...extractAdditionalContexts(r.stdout));
  } else if (gs.inGit && !gs.ownRepo && !gs.trackedSubdir) {
    sections.push(
      'ℹ️ Git 边界提示：当前项目目录尚未独立执行 git init（检测到外层父目录存在 Git 仓库）。后续如需提交代码，请先在当前目录运行 git init（或确认是否为子目录模式），严禁越界暂存或操作外层父目录的其他项目。',
    );
  }

  // 4. Millisecond startup snapshot
  const source = ev ? String(ev.source || '') : '';
  if (source !== 'compact') {
    sections.push(buildStartupSnapshot(root));
  }

  if (sections.length > 0) {
    emitContext('SessionStart', sections.join('\n\n'));
  }
}

function handleUserPromptSubmit(root, ev, rawStdin, hasCcHooks, gs) {
  const prompt = ev && typeof ev.prompt === 'string' ? ev.prompt : '';

  if (/^\s*\/release-builder(?:\s|$)/.test(prompt)) {
    const pending = pendingReviewFiles(root);
    if (pending.length > 0) {
      const reason = `发布前置闸：待审清单未清（${pending.length} 个文件待 code review：${pending.join('、')}）。先完成 review→fix 闭环（通过后 echo clean > .claude/.needs-review），再执行 /release-builder。`;
      appendGateBlockLog(root, 'release-gate', reason);
      emit({ decision: 'block', reason });
      return;
    }
    emitContext('UserPromptSubmit', RELEASE_CTX);
    return;
  }

  if (!hasCcHooks) return;
  const r = invokeCcHook(root, 'detect-feedback-signal.mjs', rawStdin, gs);
  if (r.stderr.trim()) say(r.stderr.trimEnd());
  if (!r.stdout.trim()) return;

  const { objs } = parseJsonLines(r.stdout);
  if (objs.length > 0) {
    const first = objs[0];
    if (first.decision === 'block') {
      emit(first);
      return;
    }
    const ctx = first?.hookSpecificOutput?.additionalContext || first.additionalContext || '';
    if (ctx) {
      const extra = {};
      if (first.systemMessage) extra.systemMessage = first.systemMessage;
      emitContext('UserPromptSubmit', ctx, extra);
      return;
    }
    emit(first);
  }
}

function unquoteShellArg(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

function expandHomePath(p) {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  if (p === '~') return home || p;
  if ((p.startsWith('~/') || p.startsWith('~\\')) && home) return path.join(home, p.slice(2));
  return p;
}

const BRIDGE_SUDO_VALUE_FLAGS = new Set([
  '-u', '--user', '-g', '--group', '-C', '--close-from', '-h', '--host',
  '-p', '--prompt', '-r', '--role', '-t', '--type', '-T', '--command-timeout',
  '-D', '--chdir', '-R', '--chroot',
]);
const BRIDGE_ENV_VALUE_FLAGS = new Set(['-u', '--unset', '-C', '--chdir']);
const GIT_ENV_CLEANUP_KEYS = new Set(['git_ceiling_directories', 'git_dir', 'git_work_tree']);
const BRIDGE_TIMEOUT_VALUE_FLAGS = new Set(['-k', '--kill-after', '-s', '--signal']);
const BRIDGE_SHELL_CARRIERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell']);
const BRIDGE_COND_KEYWORDS = new Set([
  'if', 'elif', 'else', 'elseif', 'while', 'until', 'for', 'foreach', 'case', 'try', 'catch', 'finally',
]);

function splitShellSegmentsWithOps(cmd) {
  const segs = [];
  let cur = '';
  let q = null;
  const push = (sepAfter) => {
    segs.push({ text: cur.trim(), sepAfter });
    cur = '';
  };
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) {
        cur += ch + cmd[i + 1];
        i += 1;
        continue;
      }
      cur += ch;
      if (ch === q) q = null;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      cur += ch + cmd[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      push('reset');
      i += 1;
      continue;
    }
    if (ch === '|' && cmd[i + 1] === '|') {
      push('||');
      i += 1;
      continue;
    }
    if (ch === '|' && cmd[i + 1] === '&') {
      push('|');
      i += 1;
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      push('&&');
      i += 1;
      continue;
    }
    if (ch === '|') {
      push('|');
      continue;
    }
    if (ch === ';' || ch === '\n') {
      push(';');
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}' || ch === '`' || ch === '&') {
      push('reset');
      continue;
    }
    cur += ch;
  }
  push('end');
  return segs;
}

function findBridgeParenEnd(cmd, start, escapeBackslash) {
  let depth = 1;
  let q = null;
  for (let i = start; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (escapeBackslash && ch === '\\') {
      i += 1;
      continue;
    }
    if (q) {
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractDoubleQuotedShellSubsts(cmd) {
  const subs = [];
  let q = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q === "'") {
      if (ch === "'") q = null;
      continue;
    }
    if (q === '"') {
      if (ch === '\\' && i + 1 < cmd.length && /[\\"$`]/.test(cmd[i + 1])) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        q = null;
        continue;
      }
      if (ch === '$' && cmd[i + 1] === '(') {
        const start = i + 2;
        let end = findBridgeParenEnd(cmd, start, true);
        if (end === -1) end = findBridgeParenEnd(cmd, start, false);
        if (end !== -1) {
          subs.push(cmd.slice(start, end));
          i = end;
        } else {
          subs.push(cmd.slice(start));
          break;
        }
        continue;
      }
      if (ch === '`') {
        let end = -1;
        for (let j = i + 1; j < cmd.length; j += 1) {
          if (cmd[j] === '\\' && j + 1 < cmd.length && /[\\"$`]/.test(cmd[j + 1])) {
            j += 1;
            continue;
          }
          if (cmd[j] === '"') break;
          if (cmd[j] === '`') {
            end = j;
            break;
          }
        }
        if (end !== -1) {
          subs.push(cmd.slice(i + 1, end).replace(/\\([`\\$"])/g, '$1'));
          i = end;
          continue;
        }
      }
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length && /[\\"']/.test(cmd[i + 1])) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
    }
  }
  return subs;
}

function splitShellTokens(seg) {
  const out = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < seg.length) {
        cur += ch + seg[i + 1];
        i += 1;
        continue;
      }
      cur += ch;
      if (ch === q) q = null;
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function deleteEnvKeysCaseInsensitive(env, keysLower) {
  for (const k of Object.keys(env)) {
    if (keysLower.has(k.toLowerCase())) delete env[k];
  }
}

function resolveGitRepoTopLevel(dir) {
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  const cleanEnv = { ...process.env };
  deleteEnvKeysCaseInsensitive(cleanEnv, GIT_ENV_CLEANUP_KEYS);
  const top = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
    env: cleanEnv,
  });
  if (top.status === 0 && String(top.stdout || '').trim()) {
    return path.resolve(String(top.stdout).trim());
  }
  return null;
}

function resolveExplicitGitDirRoot(rawGitDir, baseDir) {
  const cleaned = unquoteShellArg(rawGitDir).trim();
  if (!cleaned || /[$`]/.test(cleaned)) return null;
  const cand = path.resolve(baseDir, expandHomePath(cleaned));
  try {
    if (!fs.existsSync(cand)) return null;
  } catch {
    return null;
  }
  if (path.basename(cand).toLowerCase() === '.git') {
    const parentTop = resolveGitRepoTopLevel(path.dirname(cand));
    if (parentTop) return parentTop;
  }
  const cleanEnv = { ...process.env };
  deleteEnvKeysCaseInsensitive(cleanEnv, GIT_ENV_CLEANUP_KEYS);
  const common = spawnSync('git', ['--git-dir', cand, 'rev-parse', '--git-common-dir'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
    env: cleanEnv,
  });
  if (common.status === 0 && String(common.stdout || '').trim()) {
    const commonDir = path.resolve(cand, String(common.stdout).trim());
    return path.basename(commonDir).toLowerCase() === '.git' ? path.dirname(commonDir) : commonDir;
  }
  return null;
}

function parseEnvAssign(tok) {
  const s = unquoteShellArg(tok);
  const eq = s.indexOf('=');
  if (eq <= 0) return null;
  const rawName = unquoteShellArg(s.slice(0, eq));
  const m = /^(?:\$env:)?(GIT_DIR|GIT_WORK_TREE)$/i.exec(rawName);
  if (!m) return null;
  return { name: m[1].toUpperCase(), value: unquoteShellArg(s.slice(eq + 1)) };
}

function bridgeEnvHasSplitStringFlag(tokens, envIdx) {
  let k = envIdx + 1;
  while (k < tokens.length) {
    const fl = unquoteShellArg(tokens[k]);
    if (fl === '--') return false;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) { k += 1; continue; }
    if (fl === '-S' || fl === '--split-string' || fl.startsWith('--split-string=') || /^-[A-Za-z]*S/.test(fl)) {
      return true;
    }
    if (fl.startsWith('-') && fl.length > 1) {
      k += !fl.includes('=') && BRIDGE_ENV_VALUE_FLAGS.has(fl) ? 2 : 1;
      continue;
    }
    return false;
  }
  return false;
}

function extractBridgeEnvSplitPayloads(tokens, envIdx) {
  const payloads = [];
  let extraGitDir = '';
  let extraWorkTree = '';
  let k = envIdx + 1;
  while (k < tokens.length) {
    const raw = tokens[k];
    const fl = unquoteShellArg(raw);
    if (fl === '--') break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) {
      const parsed = parseEnvAssign(raw);
      if (parsed && parsed.name === 'GIT_DIR') extraGitDir = parsed.value;
      if (parsed && parsed.name === 'GIT_WORK_TREE') extraWorkTree = parsed.value;
      k += 1;
      continue;
    }
    if (fl === '-S' || fl === '--split-string' || /^-[A-Za-z]*S$/.test(fl)) {
      if (k + 1 < tokens.length) {
        const arg = unquoteShellArg(tokens[k + 1]);
        const rest = tokens.slice(k + 2).join(' ');
        payloads.push(rest ? `${arg} ${rest}` : arg);
      }
      break;
    }
    if (fl.startsWith('--split-string=')) {
      const arg = unquoteShellArg(raw.slice(raw.indexOf('=') + 1));
      const rest = tokens.slice(k + 1).join(' ');
      payloads.push(rest ? `${arg} ${rest}` : arg);
      break;
    }
    const attached = /^-[A-Za-z]*S([\s\S]+)$/.exec(fl);
    if (attached) {
      const arg = unquoteShellArg(attached[1]);
      const rest = tokens.slice(k + 1).join(' ');
      payloads.push(rest ? `${arg} ${rest}` : arg);
      break;
    }
    if (fl.startsWith('-') && fl.length > 1) {
      k += !fl.includes('=') && BRIDGE_ENV_VALUE_FLAGS.has(fl) ? 2 : 1;
      continue;
    }
    break;
  }
  return { payloads, extraGitDir, extraWorkTree };
}

function skipBridgeWrappersAndCollectEnv(tokens) {
  let vi = 0;
  let envGitDir = '';
  let envWorkTree = '';
  const recordEnv = (tok) => {
    const parsed = parseEnvAssign(tok);
    if (!parsed) return;
    if (parsed.name === 'GIT_DIR') envGitDir = parsed.value;
    if (parsed.name === 'GIT_WORK_TREE') envWorkTree = parsed.value;
  };
  for (let guard = 0; guard < 12 && vi < tokens.length; guard += 1) {
    const bare = unquoteShellArg(tokens[vi]);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(bare) || /^\$env:[A-Za-z_][A-Za-z0-9_]*=/i.test(bare)) {
      recordEnv(tokens[vi]);
      vi += 1;
      continue;
    }
    const base = bare.replace(/^.*[/\\]/, '').toLowerCase().replace(/\.exe$/, '');
    if (base === 'sudo') {
      vi += 1;
      while (vi < tokens.length) {
        const fl = unquoteShellArg(tokens[vi]);
        if (fl === '--') { vi += 1; break; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) { recordEnv(tokens[vi]); vi += 1; continue; }
        if (fl.startsWith('-') && fl.length > 1) {
          vi += !fl.includes('=') && BRIDGE_SUDO_VALUE_FLAGS.has(fl) ? 2 : 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'env') {
      if (bridgeEnvHasSplitStringFlag(tokens, vi)) break;
      vi += 1;
      while (vi < tokens.length) {
        const fl = unquoteShellArg(tokens[vi]);
        if (fl === '--') { vi += 1; break; }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(fl)) { recordEnv(tokens[vi]); vi += 1; continue; }
        if (fl.startsWith('-') && fl.length > 1) {
          vi += !fl.includes('=') && BRIDGE_ENV_VALUE_FLAGS.has(fl) ? 2 : 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'timeout') {
      vi += 1;
      while (vi < tokens.length) {
        const fl = unquoteShellArg(tokens[vi]);
        if (fl === '--') { vi += 1; break; }
        if (fl.startsWith('-') && fl.length > 1) {
          vi += !fl.includes('=') && BRIDGE_TIMEOUT_VALUE_FLAGS.has(fl) ? 2 : 1;
          continue;
        }
        break;
      }
      if (vi < tokens.length && /^[0-9]+(?:\.[0-9]+)?[smhd]?$/i.test(unquoteShellArg(tokens[vi]))) {
        vi += 1;
      }
      continue;
    }
    if (base === 'nice') {
      vi += 1;
      while (vi < tokens.length) {
        const fl = unquoteShellArg(tokens[vi]);
        if (fl === '--') { vi += 1; break; }
        if (fl === '-n' || fl === '--adjustment') { vi += 2; continue; }
        if (fl.startsWith('--adjustment=') || /^-\d+$/.test(fl)) { vi += 1; continue; }
        break;
      }
      continue;
    }
    if (base === 'nohup' || base === 'command' || base === 'builtin' || base === 'exec') {
      vi += 1;
      while (vi < tokens.length) {
        const fl = unquoteShellArg(tokens[vi]);
        if (fl === '--') { vi += 1; break; }
        if (fl.startsWith('-') && fl.length > 1) {
          vi += (base === 'exec' && fl === '-a') ? 2 : 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }
  return { vi, envGitDir, envWorkTree };
}

const GIT_VALUE_GLOBAL_FLAGS = new Set([
  '-c', '--namespace', '--super-prefix', '--config-env',
]);

function extractGitCommitRoots(cmd, defaultRoot, depth = 0, inheritedEnv = { gitDir: '', workTree: '' }) {
  const s = String(cmd || '');
  if (depth > 4 || !/\bgit(?:\.exe)?\b[\s\S]*\bcommit\b/i.test(s)) return [];
  const absDefault = path.resolve(defaultRoot);
  const commitRoots = [];

  let curDir = absDefault;
  let isUnconditionalChain = true;
  let exportedGitDir = String(inheritedEnv?.gitDir || '');
  let exportedWorkTree = String(inheritedEnv?.workTree || '');

  for (const { text: seg, sepAfter } of splitShellSegmentsWithOps(s)) {
    const resetAfter = () => {
      if (sepAfter === '||') {
        curDir = absDefault;
        isUnconditionalChain = false;
      } else if (sepAfter !== '&&') {
        curDir = absDefault;
        isUnconditionalChain = true;
      }
    };

    if (!seg) {
      resetAfter();
      continue;
    }

    const tokens = splitShellTokens(seg);
    const { vi, envGitDir, envWorkTree } = skipBridgeWrappersAndCollectEnv(tokens);
    const segInheritedEnv = {
      gitDir: envGitDir || exportedGitDir,
      workTree: envWorkTree || exportedWorkTree,
    };

    // Recursively inspect double-quoted `$(...)` and backtick substitutions in this segment with active GIT_DIR/GIT_WORK_TREE
    for (const sub of extractDoubleQuotedShellSubsts(seg)) {
      commitRoots.push(...extractGitCommitRoots(sub, curDir, depth + 1, segInheritedEnv));
    }

    if (vi >= tokens.length) {
      // Bare assignment segment (e.g. `GIT_DIR=...` or `$env:GIT_DIR=...`)
      if (envGitDir) exportedGitDir = envGitDir;
      if (envWorkTree) exportedWorkTree = envWorkTree;
      resetAfter();
      continue;
    }

    // PowerShell spaced assignment (`$env:GIT_DIR = '../.git'`)
    if (
      /^\$env:(?:GIT_DIR|GIT_WORK_TREE)$/i.test(unquoteShellArg(tokens[vi])) &&
      tokens[vi + 1] === '=' &&
      vi + 2 < tokens.length
    ) {
      const varName = unquoteShellArg(tokens[vi]).slice(5).toUpperCase();
      const val = unquoteShellArg(tokens[vi + 2]);
      if (varName === 'GIT_DIR') exportedGitDir = val;
      if (varName === 'GIT_WORK_TREE') exportedWorkTree = val;
      resetAfter();
      continue;
    }

    const rawVerb = unquoteShellArg(tokens[vi]);
    const verb = rawVerb.replace(/^.*[/\\]/, '').toLowerCase();
    const verbNorm = verb.replace(/\.exe$/, '');

    if (verbNorm === 'export' || verbNorm === 'set' || verbNorm === 'setx') {
      for (let k = vi + 1; k < tokens.length; k += 1) {
        const parsed = parseEnvAssign(tokens[k]);
        if (parsed && parsed.name === 'GIT_DIR') exportedGitDir = parsed.value;
        if (parsed && parsed.name === 'GIT_WORK_TREE') exportedWorkTree = parsed.value;
      }
      resetAfter();
      continue;
    }

    if (verbNorm === 'env') {
      const { payloads, extraGitDir, extraWorkTree } = extractBridgeEnvSplitPayloads(tokens, vi);
      const nextEnv = {
        gitDir: extraGitDir || segInheritedEnv.gitDir,
        workTree: extraWorkTree || segInheritedEnv.workTree,
      };
      for (const payload of payloads) {
        commitRoots.push(...extractGitCommitRoots(payload, curDir, depth + 1, nextEnv));
      }
      resetAfter();
      continue;
    }

    if (BRIDGE_COND_KEYWORDS.has(verbNorm)) {
      curDir = absDefault;
      isUnconditionalChain = false;
      resetAfter();
      continue;
    }

    if (verbNorm === 'cmd') {
      for (let k = vi + 1; k < tokens.length; k += 1) {
        const bare = unquoteShellArg(tokens[k]);
        if (/^\/[ck]$/i.test(bare)) {
          const rest = tokens.slice(k + 1);
          if (rest.length > 0) {
            const payload = rest.length === 1 ? unquoteShellArg(rest[0]) : rest.join(' ');
            if (payload) {
              commitRoots.push(...extractGitCommitRoots(payload, curDir, depth + 1, segInheritedEnv));
            }
          }
          break;
        }
        const attached = /^\/[ck]([\s\S]+)$/i.exec(bare);
        if (attached) {
          const head = unquoteShellArg(attached[1]);
          const rest = tokens.slice(k + 1).join(' ');
          const payload = rest ? `${head} ${rest}` : head;
          if (payload) {
            commitRoots.push(...extractGitCommitRoots(payload, curDir, depth + 1, segInheritedEnv));
          }
          break;
        }
      }
      resetAfter();
      continue;
    }

    // Recursively inspect shell carriers (`bash -c "..."`, `pwsh -c ...`, `eval ...`) with inherited GIT_DIR/GIT_WORK_TREE
    if (BRIDGE_SHELL_CARRIERS.has(verbNorm) || verbNorm === 'eval' || verbNorm === 'iex' || verbNorm === 'invoke-expression') {
      for (let k = vi + 1; k < tokens.length; k += 1) {
        const tok = tokens[k];
        if (tok.length >= 2 && (tok[0] === '"' || tok[0] === "'") && tok[tok.length - 1] === tok[0]) {
          commitRoots.push(...extractGitCommitRoots(tok.slice(1, -1), curDir, depth + 1, segInheritedEnv));
        }
      }
      if (verbNorm === 'eval' || verbNorm === 'iex' || verbNorm === 'invoke-expression') {
        const tail = tokens.slice(vi + 1).join(' ');
        if (tail) commitRoots.push(...extractGitCommitRoots(tail, curDir, depth + 1, segInheritedEnv));
      } else if (verbNorm === 'pwsh' || verbNorm === 'powershell') {
        for (let k = vi + 1; k < tokens.length; k += 1) {
          if (/^-(?:c(?:o(?:m(?:m(?:a(?:n(?:d)?)?)?)?)?)?)$/i.test(unquoteShellArg(tokens[k]))) {
            const tail = tokens.slice(k + 1).join(' ');
            if (tail) commitRoots.push(...extractGitCommitRoots(tail, curDir, depth + 1, segInheritedEnv));
            break;
          }
        }
      }
      resetAfter();
      continue;
    }

    if (verbNorm === 'cd' || verbNorm === 'pushd' || verbNorm === 'set-location' || verbNorm === 'sl') {
      // ONLY propagate directory change along straight-line unconditional `cd <dir> && ...`
      if (isUnconditionalChain && sepAfter === '&&') {
        let argIdx = vi + 1;
        while (argIdx < tokens.length && unquoteShellArg(tokens[argIdx]).startsWith('-')) {
          const fl = unquoteShellArg(tokens[argIdx]);
          if (fl === '--') { argIdx += 1; break; }
          if (fl === '-') break;
          argIdx += 1;
        }
        const rawDir = argIdx < tokens.length ? unquoteShellArg(tokens[argIdx]) : '';
        if (!rawDir || rawDir === '-' || rawDir.startsWith('$')) {
          curDir = absDefault;
        } else {
          curDir = path.resolve(curDir, expandHomePath(rawDir));
        }
      } else {
        curDir = absDefault;
      }
      resetAfter();
      continue;
    }

    if (verbNorm === 'git') {
      let gitCwd = curDir;
      let flagGitDir = '';
      let flagWorkTree = '';
      let i = vi + 1;
      while (i < tokens.length) {
        const bare = unquoteShellArg(tokens[i]);
        if (bare === '-C') {
          if (i + 1 < tokens.length) {
            gitCwd = path.resolve(gitCwd, expandHomePath(unquoteShellArg(tokens[i + 1])));
            i += 2;
            continue;
          }
          i += 1;
          continue;
        }
        if (bare.startsWith('-C') && bare.length > 2) {
          gitCwd = path.resolve(gitCwd, expandHomePath(bare.slice(2)));
          i += 1;
          continue;
        }
        if (bare === '--git-dir') {
          flagGitDir = i + 1 < tokens.length ? unquoteShellArg(tokens[i + 1]) : '\0MISSING';
          i += 2;
          continue;
        }
        if (bare.startsWith('--git-dir=')) {
          flagGitDir = unquoteShellArg(bare.slice('--git-dir='.length)) || '\0MISSING';
          i += 1;
          continue;
        }
        if (bare === '--work-tree') {
          flagWorkTree = i + 1 < tokens.length ? unquoteShellArg(tokens[i + 1]) : '\0MISSING';
          i += 2;
          continue;
        }
        if (bare.startsWith('--work-tree=')) {
          flagWorkTree = unquoteShellArg(bare.slice('--work-tree='.length)) || '\0MISSING';
          i += 1;
          continue;
        }
        if (GIT_VALUE_GLOBAL_FLAGS.has(bare)) {
          i += 2;
          continue;
        }
        if (bare.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      const sub = i < tokens.length ? unquoteShellArg(tokens[i]).toLowerCase() : '';
      if (sub === 'commit') {
        const effectiveGitDir = flagGitDir || segInheritedEnv.gitDir;
        const effectiveWorkTree = flagWorkTree || segInheritedEnv.workTree;
        if (effectiveGitDir) {
          const rFromGitCwd = resolveExplicitGitDirRoot(effectiveGitDir, gitCwd);
          commitRoots.push(rFromGitCwd || absDefault);
          if (!path.isAbsolute(effectiveGitDir) && gitCwd !== curDir) {
            const rFromCur = resolveExplicitGitDirRoot(effectiveGitDir, curDir);
            commitRoots.push(rFromCur || absDefault);
          }
        } else if (effectiveWorkTree) {
          const wtTop = resolveGitRepoTopLevel(path.resolve(gitCwd, expandHomePath(effectiveWorkTree)));
          commitRoots.push(wtTop || absDefault);
        } else {
          const top = resolveGitRepoTopLevel(gitCwd);
          commitRoots.push(top || absDefault);
        }
      }
    }

    resetAfter();
  }

  if (commitRoots.length === 0 && GIT_COMMIT_CMD_RE.test(s)) {
    commitRoots.push(absDefault);
  }
  return commitRoots;
}

function resolveGitCommitRoot(cmd, defaultRoot, precomputedRoots = null) {
  const roots = Array.isArray(precomputedRoots) ? precomputedRoots : extractGitCommitRoots(cmd, defaultRoot);
  if (roots.length === 0) return path.resolve(defaultRoot);
  if (roots.some((r) => sameDir(r, defaultRoot))) return path.resolve(defaultRoot);
  return roots[0];
}

async function handlePreBash(root, ev, rawStdin, hasCcHooks, gs) {
  if (rawStdin.trim() && ev === null) {
    process.exitCode = 2;
    const why = `stdin 非空但无法解析为合法 JSON（${Buffer.byteLength(rawStdin, 'utf8')} 字节，疑似截断），安全地板闸阻断`;
    say(`⛔ [secret-exfil-guard] ${why}，已拦截。`);
    appendGateBlockLog(root, 'secret-exfil-guard', why);
    return;
  }

  const cmd = ev && ev.tool_input ? String(ev.tool_input.command || '') : '';
  if (!cmd) return;

  // 1. Unconditional dual-shell safety floor (runs even when `.claude/` is missing!)
  const dangerHit = checkDangerousCommand(cmd);
  if (dangerHit) {
    process.exitCode = 2;
    say(`⛔ [dangerous-command-guard] ${dangerHit}，已拦截。`);
    say('破坏性操作与宽泛杀进程属于安全地板（任何档位均不可自动放行）。');
    appendGateBlockLog(root, 'dangerous-command-guard', dangerHit);
    return;
  }

  const { reason: secretHit, skipLegacyPosixSecretGuard } = checkSecretExfilWithMeta(cmd);
  if (secretHit) {
    process.exitCode = 2;
    say(`⛔ [secret-exfil-guard] ${secretHit}，已拦截。`);
    say('密钥与宿主凭据属于不可旁路的安全地板，任何档位（含 fast）均不豁免。');
    appendGateBlockLog(root, 'secret-exfil-guard', secretHit);
    return;
  }

  const unownedOuterGit = gs.inGit && !gs.ownRepo && !gs.trackedSubdir;
  const commitRoots = extractGitCommitRoots(cmd, root);
  const isGitCommit = commitRoots.length > 0;
  const commitRoot = isGitCommit ? resolveGitCommitRoot(cmd, root, commitRoots) : root;

  // 2. Guard against committing into an unowned outer parent `.git` repository
  //    (still allows explicit `git -C <otherOwnRepo> commit` targeting a separate valid git repository)
  if (unownedOuterGit && isGitCommit) {
    const commitsIntoOuterParent = commitRoots.some(
      (cr) => sameDir(cr, root) || (gs.topLevel && sameDir(cr, gs.topLevel)),
    );
    if (commitsIntoOuterParent) {
      const tierInfo = await resolveClaudeTierAndMode(root, 'pre-commit-check');
      const boundaryWhy = `当前目录（${root}）尚未独立执行 git init，直接 git commit 会越界提交到外层父仓库（${gs.topLevel}）`;
      if (tierInfo.tier !== 'fast') {
        process.exitCode = 2;
        say(`⛔ [git-boundary-guard] ${boundaryWhy}，已拦截。请先在当前项目根目录执行 git init。`);
        appendGateBlockLog(root, 'git-boundary-guard', boundaryWhy);
        return;
      }
      say(`⚠️ [fast] ${boundaryWhy}（fast 档放行告警）。`);
      appendGateBlockLog(root, 'git-boundary-guard', `[fast] ${boundaryWhy}`);
    }
  }

  if (!hasCcHooks) return;

  // 3. Windows native TypeScript pre-commit check (`npx` is a `.cmd` batch file on win32 so `shell: false` skips it in cc-base)
  if (process.platform === 'win32' && !unownedOuterGit && isGitCommit && sameDir(commitRoot, root)) {
    const { mode } = await resolveClaudeTierAndMode(root, 'pre-commit-check');
    if (mode !== 'off') {
      const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACM'], { cwd: root });
      const stagedFiles = String(staged.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (staged.status === 0 && stagedFiles.some((f) => /\.(?:ts|tsx)$/i.test(f))) {
        const tsconfig = findTsconfig(root);
        if (tsconfig) {
          const tsconfigDir = path.dirname(tsconfig);
          const tscJs = findLocalTscJs(tsconfigDir, root, gs.topLevel);
          if (tscJs) {
            const tscRes = spawnSync(process.execPath, [tscJs, '--noEmit'], {
              cwd: tsconfigDir,
              encoding: 'utf8',
              maxBuffer: 16 * 1024 * 1024,
              shell: false,
              windowsHide: true,
              env: buildChildEnv(root, gs),
            });
            if (tscRes.status !== 0) {
              if (mode !== 'advise') process.exitCode = 2;
              say('❌ TypeScript 编译检查未通过，commit 被阻止：');
              const outText = `${tscRes.stdout || ''}${tscRes.stderr || ''}`.trimEnd();
              if (outText) say(outText);
              if (mode === 'advise') {
                say('[fast] 以上编译/语法门禁未通过，fast 档不拦本次 commit——欠账仍在，回 standard 前请修掉。');
                appendGateBlockLog(root, 'pre-commit-check', '[fast] 编译/语法门禁未通过，advise 档放行 commit');
              } else {
                appendGateBlockLog(root, 'pre-commit-check', '编译/语法门禁未通过，commit 被阻止');
                return;
              }
            }
          }
        }
      }
    }
  }

  // 4. Sequentially forward to cc-base PreToolUse(Bash) hooks
  const preCommitEntries = [];
  if (isGitCommit && !sameDir(commitRoot, root)) {
    if (fs.existsSync(path.join(commitRoot, '.claude', 'hooks', 'pre-commit-check.mjs'))) {
      preCommitEntries.push(['pre-commit-check.mjs', commitRoot, null]);
    }
  } else if (!unownedOuterGit) {
    preCommitEntries.push(['pre-commit-check.mjs', root, gs]);
  }

  const ccBashHooks = [
    ...preCommitEntries,
    ['kill-dev-ports.mjs', root, gs],
    ['dangerous-pkill-guard.mjs', root, gs],
    ...(skipLegacyPosixSecretGuard ? [] : [['secret-exfil-guard.mjs', root, gs]]),
  ];

  for (const [hookFile, targetRoot, targetGs] of ccBashHooks) {
    const r = invokeCcHook(targetRoot, hookFile, rawStdin, targetGs);
    if (r.status !== 0 || hasBlockingJson(r.stdout)) {
      process.exitCode = r.status !== 0 ? r.status : 0;
      if (r.stderr) fs.writeSync(2, r.stderr);
      if (r.stdout) fs.writeSync(1, r.stdout);
      return;
    }
    if (r.stderr) fs.writeSync(2, r.stderr);
  }
}

function handlePreSkill(root, ev) {
  const rawSkill = ev && ev.tool_input ? String(ev.tool_input.skill || '') : '';
  const skill = rawSkill.trim().replace(/^\//, '');
  if (skill !== 'release-builder') return;

  const pending = pendingReviewFiles(root);
  if (pending.length > 0) {
    process.exitCode = 2;
    const reason = `发布前置闸：待审清单未清（${pending.length} 个文件待 code review：${pending.join('、')}）。请先完成 review→fix 闭环（通过后执行 echo clean > .claude/.needs-review），再调用 /release-builder。`;
    say(`⛔ [release-gate] ${reason}`);
    appendGateBlockLog(root, 'release-gate', reason);
    return;
  }

  emitContext('PreToolUse', RELEASE_CTX);
}

async function handlePreWrite(root, ev, rawStdin, hasCcHooks, gs) {
  const subId = subagentIdOf(ev);
  const agentType = String(ev?.agent_type || ev?.subagent_type || ev?.subagent_name || '').trim();
  const input = ev && typeof ev.tool_input === 'object' && ev.tool_input ? ev.tool_input : null;
  const rawFilePath = input ? String(input.file_path || input.notebook_path || input.path || '') : '';
  const { relPath, insideRoot } = resolveWriteRelPath(rawFilePath, root);

  if (HIDDEN_ADAPTER_DIR_RE.test(relPath)) {
    return;
  }

  const isAuthorizedWriter = Boolean(subId) && WRITER_SUBAGENTS.has(agentType);
  if (!isAuthorizedWriter) {
    if (relPath && !WRITE_EXEMPT_RE.test(relPath) && WRITE_SOURCE_RE.test(relPath)) {
      const { mode } = await resolveClaudeTierAndMode(root, 'no-direct-code-guard');
      if (mode !== 'off') {
        if (mode !== 'advise') process.exitCode = 2;
        const actorDesc = subId
          ? (agentType ? `只读/非写码子代理 (${agentType})` : `未声明写码角色的子代理 (${subId})`)
          : '主 Agent';
        const reason = `${actorDesc} 不应直接修改业务源码：${relPath}`;
        say(`⚠️  [no-direct-code-guard] ${reason}`);
        say('请由主 Agent 派发 implementer（或测试场景派 tester）执行受控编码。');
        appendGateBlockLog(root, 'no-direct-code-guard', `${mode === 'advise' ? '[advise] ' : ''}${reason}`);
      }
      return;
    }
  }

  if (!hasCcHooks) return;

  let forwardStdin = rawStdin;
  if (input && rawFilePath) {
    const nextFilePath = insideRoot && relPath && relPath !== '.' ? relPath : rawFilePath;
    if (input.file_path !== nextFilePath) {
      forwardStdin = JSON.stringify({
        ...ev,
        tool_input: { ...input, file_path: nextFilePath },
      });
    }
  }

  const r = invokeCcHook(root, 'no-direct-code-guard.mjs', forwardStdin, gs);
  if (r.status !== 0) process.exitCode = r.status;
  if (r.stderr) fs.writeSync(2, r.stderr);
  if (r.stdout) fs.writeSync(1, r.stdout);
}

function handlePreAgent(root, rawStdin, hasCcHooks, gs) {
  if (!hasCcHooks) return;
  if (gs.trackedSubdir) {
    const claudeDir = path.join(root, '.claude');
    if (
      isFreshTddMark(path.join(claudeDir, '.red-verified')) ||
      isFreshTddMark(path.join(claudeDir, '.tdd-exempt'))
    ) {
      return;
    }
  }
  const r = invokeCcHook(root, 'tdd-gate.mjs', rawStdin, gs);
  if (r.status !== 0) process.exitCode = r.status;
  if (r.stderr) fs.writeSync(2, r.stderr);
  if (r.stdout) fs.writeSync(1, r.stdout);
}

function handlePostBash(root, rawStdin, hasCcHooks, gs) {
  if (!hasCcHooks) return;
  if (!gs.ownRepo && !gs.trackedSubdir) return;
  const r = invokeCcHook(root, 'auto-push.mjs', rawStdin, gs);
  if (r.stderr) fs.writeSync(2, r.stderr);
  if (r.stdout) fs.writeSync(1, r.stdout);
}

function handlePostWrite(root, ev, rawStdin, hasCcHooks, gs) {
  const input = ev && typeof ev.tool_input === 'object' && ev.tool_input ? ev.tool_input : null;
  const rawFilePath = input ? String(input.file_path || input.notebook_path || input.path || '') : '';
  const { relPath, insideRoot } = resolveWriteRelPath(rawFilePath, root);

  if (HIDDEN_ADAPTER_DIR_RE.test(relPath)) {
    return;
  }

  if (!hasCcHooks) return;

  let forwardStdin = rawStdin;
  if (input && rawFilePath) {
    const nextFilePath = insideRoot && relPath && relPath !== '.' ? relPath : rawFilePath;
    if (input.file_path !== nextFilePath) {
      forwardStdin = JSON.stringify({
        ...ev,
        tool_input: { ...input, file_path: nextFilePath },
      });
    }
  }

  for (const hookFile of ['mark-review-needed.mjs', 'record-authorship.mjs']) {
    const r = invokeCcHook(root, hookFile, forwardStdin, gs);
    if (r.stderr) fs.writeSync(2, r.stderr);
    if (r.stdout) fs.writeSync(1, r.stdout);
  }
}

function handlePreCompact(root, ev, rawStdin, hasCcHooks, gs) {
  if (ev && ev.stop_hook_active) return;
  if (!hasCcHooks) return;
  const r = invokeCcHook(root, 'precompact-gate.mjs', rawStdin, gs);
  if (r.status !== 0) process.exitCode = r.status;
  if (r.stderr) fs.writeSync(2, r.stderr);
  if (r.stdout) fs.writeSync(1, r.stdout);
}

function handlePostCompact(root, rawStdin, hasCcHooks, gs) {
  if (!hasCcHooks) return;
  const r = invokeCcHook(root, 'postcompact-reinject.mjs', rawStdin, gs);
  if (r.stderr) fs.writeSync(2, r.stderr);
  if (!r.stdout.trim()) return;

  const { objs } = parseJsonLines(r.stdout);
  if (objs.length > 0) {
    const first = objs[0];
    const ctx = first?.hookSpecificOutput?.additionalContext || first.additionalContext || '';
    if (ctx) {
      const extra = {};
      if (first.systemMessage) extra.systemMessage = first.systemMessage;
      emitContext('PostCompact', ctx, extra);
      return;
    }
    emit(first);
  }
}

function handleStop(root, ev, rawStdin, hasCcHooks, gs) {
  // Re-entry guard: prevents infinite stop loops since cc-base's stop-gate.mjs does not inspect stdin
  if (ev && ev.stop_hook_active) return;
  if (!hasCcHooks) return;

  const r1 = invokeCcHook(root, 'stop-gate.mjs', rawStdin, gs);
  const p1 = parseJsonLines(r1.stdout).objs[0] || null;
  if (r1.status !== 0 || (p1 && p1.decision === 'block') || r1.stdout.includes('"decision":"block"')) {
    process.exitCode = r1.status !== 0 ? r1.status : 0;
    if (r1.stderr) fs.writeSync(2, r1.stderr);
    if (p1) emit(p1);
    else if (r1.stdout) fs.writeSync(1, r1.stdout);
    return;
  }
  if (r1.stderr) fs.writeSync(2, r1.stderr);

  if (!gs.ownRepo && !gs.trackedSubdir) {
    if (p1) emit(p1);
    return;
  }

  const r2 = invokeCcHook(root, 'three-file-sync-gate.mjs', rawStdin, gs);
  if (r2.status !== 0) {
    process.exitCode = r2.status;
    if (r2.stderr) fs.writeSync(2, r2.stderr);
    if (r2.stdout) fs.writeSync(1, r2.stdout);
    return;
  }
  if (r2.stderr) fs.writeSync(2, r2.stderr);
  const p2 = parseJsonLines(r2.stdout).objs[0] || null;

  if (p2 && p2.decision === 'block') {
    const outObj = { ...p2 };
    if (p1?.systemMessage && !outObj.systemMessage) {
      outObj.systemMessage = p1.systemMessage;
    }
    emit(outObj);
    return;
  }

  const sysMessages = [p1?.systemMessage, p2?.systemMessage].filter(Boolean);
  if (sysMessages.length > 0) {
    emit({ systemMessage: sysMessages.join('\n') });
  }
}

async function handleSubagentStop(root, ev, rawStdin, hasCcHooks, gs) {
  if (ev && ev.stop_hook_active) return;

  const role = ev ? String(ev.agent_type || ev.subagent_type || ev.subagent_name || '').trim() : '';
  const receipt = ev && typeof ev.last_assistant_message === 'string' ? ev.last_assistant_message : '';
  const isExempt = role ? EXEMPT_ROLES.has(role) : false;

  if (!isExempt && (EXEC_ROLES.has(role) || !role) && receipt.trim() !== '') {
    const { tier } = await resolveClaudeTierAndMode(root, '');
    if (tier === 'strict') {
      const check = validateEnvelope(receipt, role);
      if (!check.ok) {
        const reason = `子代理回执信封不完整（${role || 'subagent'} 缺少 ${check.missing.join('、')} 字段）。请在同一条消息中输出完整回执信封（含 Status / Changed / Verified / Not verified / Needs review by / Evidence / Business assumptions 等段），主 Agent 只接收最后一条完整回复。`;
        appendGateBlockLog(root, 'subagent-stop', reason);
        emit({ decision: 'block', reason });
        return;
      }
    }
  }

  if (!hasCcHooks) return;
  const r = invokeCcHook(root, 'subagent-acceptance-reminder.mjs', rawStdin, gs);
  if (r.status !== 0) process.exitCode = r.status;
  if (r.stderr) fs.writeSync(2, r.stderr);
  if (r.stdout) fs.writeSync(1, r.stdout);
}

async function main() {
  const action = String(process.argv[2] || '').trim();
  const rawStdin = readStdinRaw();
  const ev = parseEventJson(rawStdin);
  const root = path.resolve(projectDir(ev));
  const gs = gitStateOf(root);
  if (gs.inGit && !gs.ownRepo && !gs.trackedSubdir) {
    process.env.GIT_CEILING_DIRECTORIES = computeGitCeiling(root, process.env.GIT_CEILING_DIRECTORIES);
  }

  if (action === 'session-start') {
    ensureCcLinks(root);
  }
  const claudeHooksDir = path.join(root, '.claude', 'hooks');
  const hasCcHooks = fs.existsSync(claudeHooksDir) && fs.statSync(claudeHooksDir).isDirectory();

  switch (action) {
    case 'session-start':
      handleSessionStart(root, ev, rawStdin, hasCcHooks, gs);
      break;
    case 'user-prompt-submit':
      handleUserPromptSubmit(root, ev, rawStdin, hasCcHooks, gs);
      break;
    case 'pre-bash':
      await handlePreBash(root, ev, rawStdin, hasCcHooks, gs);
      break;
    case 'pre-skill':
      handlePreSkill(root, ev);
      break;
    case 'pre-write':
      await handlePreWrite(root, ev, rawStdin, hasCcHooks, gs);
      break;
    case 'pre-agent':
      handlePreAgent(root, rawStdin, hasCcHooks, gs);
      break;
    case 'post-bash':
      handlePostBash(root, rawStdin, hasCcHooks, gs);
      break;
    case 'post-write':
      handlePostWrite(root, ev, rawStdin, hasCcHooks, gs);
      break;
    case 'pre-compact':
      handlePreCompact(root, ev, rawStdin, hasCcHooks, gs);
      break;
    case 'post-compact':
      handlePostCompact(root, rawStdin, hasCcHooks, gs);
      break;
    case 'stop':
      handleStop(root, ev, rawStdin, hasCcHooks, gs);
      break;
    case 'subagent-stop':
      await handleSubagentStop(root, ev, rawStdin, hasCcHooks, gs);
      break;
    default:
      process.exitCode = 2;
      say(`[cc-bridge] unknown action: ${action || '<empty>'}`);
      break;
  }
}

main().catch((err) => {
  const msg = String((err && (err.stack || err.message)) || err || 'unknown').split(/\r?\n/)[0];
  try {
    say(`[cc-bridge] 内部异常：${msg}`);
  } catch {
    /* ignore */
  }
  if (!process.exitCode) process.exitCode = 0;
});
