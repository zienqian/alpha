import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface RepoViolation {
  rule:
    | "forbidden-artifact"
    | "root-allowlist"
    | "unexpected-binary"
    | "local-machine-path"
    | "gitignore-anchors";
  path: string;
  message: string;
}

export const ROOT_FILE_ALLOWLIST = new Set([
  ".bun-version",
  ".gitattributes",
  ".gitignore",
  "AGENTS.md",
  "CLAUDE.md",
  "LESSONS.md",
  "LICENSE",
  "README.md",
  "bun.lock",
  "bunfig.toml",
  "eslint.config.js",
  "nx.json",
  "package.json",
  "tsconfig.base.json",
]);

export const REQUIRED_GITIGNORE_ENTRIES = [
  ".tmp/",
  "tmp-*",
  "**/.impeccable/review/",
  "**/design-qa.md",
  ".agents/",
  ".claude/",
  ".codex/",
];

const FORBIDDEN_PATH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /(^|\/)\.tmp(\/|$)/,
    reason: "Scratch .tmp/ files must never be tracked.",
  },
  {
    pattern: /(^|\/)tmp(\/|$)/,
    reason: "Scratch tmp/ files must never be tracked.",
  },
  {
    pattern: /(^|\/)tmp-[^/]+$/,
    reason: "Temporary tmp-* scratch files must never be tracked.",
  },
  {
    pattern: /\.tmp$/i,
    reason: "Temporary *.tmp files must never be tracked.",
  },
  {
    pattern: /(^|\/)\.impeccable\/review(\/|$)/,
    reason: "Visual review captures under .impeccable/review/ must never be tracked.",
  },
  {
    pattern: /(^|\/)design-qa(-[^/]+)?\.md$/i,
    reason: "One-off design-qa reports must not be tracked; put them in .tmp/.",
  },
  {
    pattern: /(^|\/)\.(claude|codex|cursor|windsurf|agents|superpowers|eval-results)(\/|$)/,
    reason: "Local AI/agent runtime or eval cache directories must never be tracked.",
  },
  {
    pattern: /(^|\/)\.aider/,
    reason: "Local aider state files must never be tracked.",
  },
  {
    pattern: /\.local\.md$/i,
    reason: "Local *.local.md notes must never be tracked.",
  },
  {
    pattern: /(^|\/)settings\.local\.json$/i,
    reason: "Local settings.local.json files must never be tracked.",
  },
  {
    pattern: /(^|\/)skills-lock\.json$/i,
    reason: "Local skills-lock.json must never be tracked.",
  },
  {
    pattern: /(^|\/)(\.DS_Store|Thumbs\.db)$/i,
    reason: "OS metadata files must never be tracked.",
  },
  {
    pattern: /\.log$/i,
    reason: "Log files must never be tracked.",
  },
];

const MEDIA_OR_ARCHIVE_EXT =
  /\.(png|jpe?g|gif|webp|bmp|ico|mp4|mov|webm|pdf|zip|tar|gz|tgz|7z)$/i;

const ALLOWED_BINARY_PATH_PATTERNS = [
  /^docs\/assets\//,
  /^docs\/brand\//,
  /^site\/public\//,
  /^apps\/[^/]+\/(public|assets|resources)\//,
  /(^|\/)(fixtures|testdata|__fixtures__)\//,
];

const LOCAL_PATH_SCAN_EXCLUDES = [
  /(^|\/)(test|tests|fixtures|testdata|__fixtures__)\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /^docs\/third-party\//,
  /^scripts\/check-repo(\.test)?\.ts$/,
  /^LESSONS\.md$/,
];

const PLACEHOLDER_USERNAMES = new Set([
  "...",
  "<user>",
  "<name>",
  "<username>",
  "user",
  "username",
  "alice",
  "bob",
  "dev",
  "test",
  "example",
  "you",
  "me",
  "runner",
  "admin",
  "ci",
]);

const LOCAL_MACHINE_PATH_RE =
  /(?:[A-Za-z]:[\\/]+Users[\\/]+([^\\/\s"'`<>|]+)|\/(?:Users|home)\/([^/\s"'`<>|]+)\/)/g;

export function normalizeRepoPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function checkPaths(paths: readonly string[]): RepoViolation[] {
  const violations: RepoViolation[] = [];

  for (const rawPath of paths) {
    const filePath = normalizeRepoPath(rawPath);
    if (!filePath) continue;

    let blockedAsForbidden = false;
    for (const { pattern, reason } of FORBIDDEN_PATH_PATTERNS) {
      if (pattern.test(filePath)) {
        violations.push({
          rule: "forbidden-artifact",
          path: filePath,
          message: reason,
        });
        blockedAsForbidden = true;
        break;
      }
    }
    if (blockedAsForbidden) continue;

    if (!filePath.includes("/") && !ROOT_FILE_ALLOWLIST.has(filePath)) {
      violations.push({
        rule: "root-allowlist",
        path: filePath,
        message:
          "Unexpected root-level file. Put scratch files in .tmp/, docs in docs/, or add an intentional root file to ROOT_FILE_ALLOWLIST in scripts/check-repo.ts.",
      });
    }

    if (
      MEDIA_OR_ARCHIVE_EXT.test(filePath) &&
      !ALLOWED_BINARY_PATH_PATTERNS.some((pattern) => pattern.test(filePath))
    ) {
      violations.push({
        rule: "unexpected-binary",
        path: filePath,
        message:
          "Binary/media file outside approved asset folders (docs/assets, docs/brand, site/public, apps/*/{public,assets,resources}, or fixtures/testdata).",
      });
    }
  }

  return violations;
}

export function checkGitignoreContent(content: string): RepoViolation[] {
  const lines = new Set(
    content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );

  const violations: RepoViolation[] = [];
  for (const required of REQUIRED_GITIGNORE_ENTRIES) {
    if (!lines.has(required)) {
      violations.push({
        rule: "gitignore-anchors",
        path: ".gitignore",
        message: `Missing required ignore rule "${required}" in .gitignore.`,
      });
    }
  }
  return violations;
}

export function findLocalMachinePaths(
  filePath: string,
  content: string,
): RepoViolation[] {
  const normalized = normalizeRepoPath(filePath);
  if (LOCAL_PATH_SCAN_EXCLUDES.some((pattern) => pattern.test(normalized))) {
    return [];
  }

  const violations: RepoViolation[] = [];
  const seen = new Set<string>();
  LOCAL_MACHINE_PATH_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = LOCAL_MACHINE_PATH_RE.exec(content)) !== null) {
    const rawUser = (match[1] ?? match[2] ?? "").trim();
    const userKey = rawUser.toLowerCase();
    if (
      !rawUser ||
      PLACEHOLDER_USERNAMES.has(userKey) ||
      rawUser.startsWith("$") ||
      rawUser.startsWith("{") ||
      rawUser.startsWith("<")
    ) {
      continue;
    }
    const snippet = match[0];
    if (seen.has(snippet)) continue;
    seen.add(snippet);
    violations.push({
      rule: "local-machine-path",
      path: normalized,
      message: `Contains hardcoded local machine path "${snippet}". Use relative paths or generic placeholders.`,
    });
  }

  return violations;
}

function runGit(args: string[], cwd: string): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = Buffer.from(result.stderr).toString("utf8").trim();
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
  return Buffer.from(result.stdout).toString("utf8");
}

function isProbablyBinary(buf: Buffer): boolean {
  const sampleLength = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLength; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function runRepoCheck(options: {
  cwd: string;
  stagedOnly: boolean;
}): RepoViolation[] {
  const { cwd, stagedOnly } = options;
  const violations: RepoViolation[] = [];

  const gitignorePath = resolve(cwd, ".gitignore");
  const gitignoreContent = readFileSync(gitignorePath, "utf8");
  violations.push(...checkGitignoreContent(gitignoreContent));

  const gitArgs = stagedOnly
    ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]
    : ["ls-files", "-z"];
  const rawList = runGit(gitArgs, cwd);
  const files = rawList
    .split("\0")
    .map((entry) => entry.trim())
    .filter(Boolean);

  violations.push(...checkPaths(files));

  if (stagedOnly) {
    for (const file of files) {
      const normalized = normalizeRepoPath(file);
      if (MEDIA_OR_ARCHIVE_EXT.test(normalized)) continue;
      if (LOCAL_PATH_SCAN_EXCLUDES.some((pattern) => pattern.test(normalized))) {
        continue;
      }
      const stagedResult = Bun.spawnSync(["git", "show", `:${normalized}`], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (stagedResult.exitCode !== 0) continue;
      const buf = Buffer.from(stagedResult.stdout);
      if (isProbablyBinary(buf)) continue;
      violations.push(
        ...findLocalMachinePaths(normalized, buf.toString("utf8")),
      );
    }
  }

  return violations;
}

if (import.meta.main) {
  const stagedOnly = process.argv.includes("--staged");
  const violations = runRepoCheck({
    cwd: process.cwd(),
    stagedOnly,
  });

  if (violations.length > 0) {
    console.error(
      `Repo hygiene check failed (${violations.length} violation${violations.length === 1 ? "" : "s"}):`,
    );
    for (const violation of violations) {
      console.error(`  [${violation.rule}] ${violation.path}: ${violation.message}`);
    }
    process.exit(1);
  }

  console.log(
    stagedOnly
      ? "Repo hygiene check passed (staged files)."
      : "Repo hygiene check passed.",
  );
}
