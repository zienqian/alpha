import { runGit } from "../personal/worktree";

export interface GhCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GhRunner = (cwd: string, args: readonly string[]) => Promise<GhCommandResult>;

export interface GhIssueCreated {
  readonly number: number;
  readonly url: string;
}

export interface GhPrCreated {
  readonly number: number;
  readonly url: string;
}

export interface GhPrComment {
  readonly id: string;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface GhPrInspection {
  readonly state: "OPEN" | "MERGED" | "CLOSED";
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly headSha?: string;
  readonly url?: string;
  readonly comments: readonly GhPrComment[];
}

export interface GhExternalIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly labels: readonly string[];
  readonly updatedAt: string;
}

export interface GhFailedRun {
  readonly headSha?: string;
  readonly attempt?: number;
  readonly id: number;
  readonly workflowName: string;
  readonly headBranch: string;
  readonly title: string;
  readonly url: string;
  readonly createdAt: string;
}

export interface GhBridge {
  isAvailable(cwd?: string): Promise<boolean>;
  detectRepo(cwd: string): Promise<string | undefined>;
  detectDefaultBranch?(cwd: string): Promise<string>;
  createIssue(input: {
    readonly cwd: string;
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
  }): Promise<GhIssueCreated | undefined>;
  pushAndCreatePr(input: {
    readonly cwd: string;
    readonly branch: string;
    readonly title: string;
    readonly body: string;
    readonly labels?: readonly string[];
  }): Promise<GhPrCreated | undefined>;
  inspectPr(cwd: string, prNumber: number): Promise<GhPrInspection | undefined>;
  commentOnPr(cwd: string, prNumber: number, body: string): Promise<boolean>;
  mergePr(cwd: string, prNumber: number): Promise<{ ok: boolean; detail: string }>;
  closePr(cwd: string, prNumber: number, comment?: string): Promise<{ ok: boolean; detail: string }>;
  rebaseAndPush?(input: {
    readonly cwd: string;
    readonly branch: string;
    readonly baseBranch?: string;
  }): Promise<{ ok: boolean; conflict?: boolean; detail: string }>;
  listOpenBugIssues?(cwd: string, limit?: number): Promise<readonly GhExternalIssue[]>;
  listFailedCiRuns?(cwd: string, limit?: number): Promise<readonly GhFailedRun[]>;
  getFailedCiLog?(cwd: string, runId: number, attempt?: number): Promise<string | undefined>;
}

async function defaultGhRunner(cwd: string, args: readonly string[]): Promise<GhCommandResult> {
  try {
    const proc = Bun.spawn(["gh", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } catch (error) {
    return {
      exitCode: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
}

export function parseGitHubRepoSlug(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim();
  const httpsMatch = /^https?:\/\/[^/]+\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (httpsMatch?.[1]) return httpsMatch[1];
  const sshMatch = /^git@[^:]+:([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(trimmed);
  if (sshMatch?.[1]) return sshMatch[1];
  return undefined;
}

function parseIssueOrPrNumberFromUrl(raw: string): { number: number; url: string } | undefined {
  const url = raw.trim().split(/\s+/).find(part => part.startsWith("http://") || part.startsWith("https://"));
  if (!url) return undefined;
  const match = /\/(?:issues|pull)\/(\d+)(?:[/?#]|$)/.exec(url);
  if (!match?.[1]) return undefined;
  const num = Number(match[1]);
  return Number.isFinite(num) && num > 0 ? { number: num, url } : undefined;
}

export function createGhBridge(options?: {
  readonly runner?: GhRunner;
  readonly gitRunner?: typeof runGit;
}): GhBridge {
  const runGh = options?.runner ?? defaultGhRunner;
  const git = options?.gitRunner ?? runGit;
  let cachedAvailable: { value: boolean; checkedAt: number } | undefined;

  return {
    async isAvailable(cwd = process.cwd()) {
      const now = Date.now();
      if (cachedAvailable && now - cachedAvailable.checkedAt < 60_000) {
        return cachedAvailable.value;
      }
      const res = await runGh(cwd, ["auth", "status"]);
      const value = res.exitCode === 0;
      cachedAvailable = { value, checkedAt: now };
      return value;
    },

    async detectRepo(cwd) {
      const remote = await git(cwd, ["remote", "get-url", "origin"]);
      if (remote.exitCode !== 0 || !remote.stdout.trim()) return undefined;
      return parseGitHubRepoSlug(remote.stdout);
    },

    async detectDefaultBranch(cwd) {
      const sym = await git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
      if (sym.exitCode === 0) {
        const ref = sym.stdout.trim();
        const match = /^refs\/remotes\/origin\/(.+)$/.exec(ref);
        if (match?.[1]) return match[1];
      }
      for (const candidate of ["main", "master"]) {
        const check = await git(cwd, ["rev-parse", "--verify", `origin/${candidate}`]);
        if (check.exitCode === 0) return candidate;
      }
      return "main";
    },

    async createIssue(input) {
      const baseArgs = ["issue", "create", "--title", input.title, "--body", input.body];
      const withLabels = input.labels?.length
        ? [...baseArgs, ...input.labels.flatMap(label => ["--label", label])]
        : baseArgs;
      let res = await runGh(input.cwd, withLabels);
      if (res.exitCode !== 0 && input.labels?.length) {
        res = await runGh(input.cwd, baseArgs);
      }
      if (res.exitCode !== 0) return undefined;
      return parseIssueOrPrNumberFromUrl(res.stdout);
    },

    async pushAndCreatePr(input) {
      const pushed = await git(input.cwd, ["push", "-u", "origin", input.branch]);
      if (pushed.exitCode !== 0) return undefined;
      const baseArgs = [
        "pr",
        "create",
        "--head",
        input.branch,
        "--title",
        input.title,
        "--body",
        input.body,
      ];
      const withLabels = input.labels?.length
        ? [...baseArgs, ...input.labels.flatMap(label => ["--label", label])]
        : baseArgs;
      let res = await runGh(input.cwd, withLabels);
      if (res.exitCode !== 0 && input.labels?.length) {
        res = await runGh(input.cwd, baseArgs);
      }
      if (res.exitCode !== 0) return undefined;
      return parseIssueOrPrNumberFromUrl(res.stdout);
    },

    async inspectPr(cwd, prNumber) {
      const res = await runGh(cwd, [
        "pr",
        "view",
        String(prNumber),
        "--json",
        "state,mergeable,headRefOid,url,comments",
      ]);
      if (res.exitCode !== 0 || !res.stdout.trim()) return undefined;
      try {
        const parsed = JSON.parse(res.stdout) as {
          state?: string;
          mergeable?: string;
          headRefOid?: string;
          url?: string;
          comments?: Array<{ id?: string; body?: string; createdAt?: string; author?: { login?: string } }>;
        };
        const state = parsed.state === "MERGED" || parsed.state === "CLOSED" ? parsed.state : "OPEN";
        const mergeable = parsed.mergeable === "MERGEABLE" || parsed.mergeable === "CONFLICTING" ? parsed.mergeable : "UNKNOWN";
        const comments: GhPrComment[] = (parsed.comments ?? [])
          .filter(c => typeof c.id === "string" && typeof c.body === "string")
          .map(c => ({
            id: c.id!,
            author: c.author?.login ?? "unknown",
            body: c.body!,
            createdAt: c.createdAt ?? new Date().toISOString(),
          }));
        return {
          state,
          mergeable,
          ...(parsed.headRefOid ? { headSha: parsed.headRefOid } : {}),
          ...(parsed.url ? { url: parsed.url } : {}),
          comments,
        };
      } catch {
        return undefined;
      }
    },

    async commentOnPr(cwd, prNumber, body) {
      const res = await runGh(cwd, ["pr", "comment", String(prNumber), "--body", body]);
      return res.exitCode === 0;
    },

    async mergePr(cwd, prNumber) {
      const res = await runGh(cwd, ["pr", "merge", String(prNumber), "--squash", "--delete-branch"]);
      return {
        ok: res.exitCode === 0,
        detail: (res.stdout || res.stderr || "").trim() || (res.exitCode === 0 ? "merged" : "merge_failed"),
      };
    },

    async closePr(cwd, prNumber, comment) {
      const args = ["pr", "close", String(prNumber), "--delete-branch"];
      if (comment?.trim()) args.push("--comment", comment.trim());
      const res = await runGh(cwd, args);
      return {
        ok: res.exitCode === 0,
        detail: (res.stdout || res.stderr || "").trim() || (res.exitCode === 0 ? "closed" : "close_failed"),
      };
    },

    async rebaseAndPush(input) {
      const baseBranch = input.baseBranch ?? await (async () => {
        const sym = await git(input.cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
        const match = sym.exitCode === 0 ? /^refs\/remotes\/origin\/(.+)$/.exec(sym.stdout.trim()) : null;
        return match?.[1] ?? "main";
      })();

      const fetched = await git(input.cwd, ["fetch", "origin", baseBranch]);
      if (fetched.exitCode !== 0) {
        return { ok: false, detail: `git fetch failed: ${(fetched.stderr || fetched.stdout).trim()}` };
      }

      const rebased = await git(input.cwd, ["rebase", `origin/${baseBranch}`]);
      if (rebased.exitCode !== 0) {
        await git(input.cwd, ["rebase", "--abort"]).catch(() => {});
        return {
          ok: false,
          conflict: true,
          detail: (rebased.stderr || rebased.stdout).trim() || "rebase_conflict",
        };
      }

      const pushed = await git(input.cwd, ["push", "--force-with-lease", "origin", input.branch]);
      return {
        ok: pushed.exitCode === 0,
        detail: (pushed.stdout || pushed.stderr || "").trim() || (pushed.exitCode === 0 ? `rebased onto origin/${baseBranch}` : "push_failed"),
      };
    },

    async listOpenBugIssues(cwd, limit = 5) {
      const res = await runGh(cwd, [
        "issue",
        "list",
        "--state",
        "open",
        "--label",
        "bug",
        "--limit",
        String(limit),
        "--json",
        "number,title,body,url,labels,updatedAt",
      ]);
      if (res.exitCode !== 0 || !res.stdout.trim()) return [];
      try {
        const rows = JSON.parse(res.stdout) as Array<{
          number?: number;
          title?: string;
          body?: string;
          url?: string;
          labels?: Array<{ name?: string }>;
          updatedAt?: string;
        }>;
        return rows
          .filter(r => typeof r.number === "number" && typeof r.title === "string")
          .map(r => ({
            number: r.number!,
            title: r.title!,
            body: r.body ?? "",
            url: r.url ?? "",
            labels: (r.labels ?? []).map(l => l.name ?? "").filter(Boolean),
            updatedAt: r.updatedAt ?? new Date().toISOString(),
          }));
      } catch {
        return [];
      }
    },

    async getFailedCiLog(cwd, runId, attempt) {
      const res = await runGh(cwd, ["run", "view", String(runId), "--log-failed", ...(attempt ? ["--attempt", String(attempt)] : [])]);
      return res.exitCode === 0 && res.stdout.trim() ? res.stdout : undefined;
    },

    async listFailedCiRuns(cwd, limit = 3) {
      const res = await runGh(cwd, [
        "run",
        "list",
        "--status",
        "failure",
        "--limit",
        String(limit),
        "--json",
        "databaseId,attempt,workflowName,headBranch,headSha,displayTitle,url,createdAt",
      ]);
      if (res.exitCode !== 0 || !res.stdout.trim()) return [];
      try {
        const rows = JSON.parse(res.stdout) as Array<{
          attempt?: number;
          headSha?: string;
          databaseId?: number;
          workflowName?: string;
          headBranch?: string;
          displayTitle?: string;
          url?: string;
          createdAt?: string;
        }>;
        return rows
          .filter(r => typeof r.databaseId === "number")
          .map(r => ({
            ...(r.headSha ? { headSha: r.headSha } : {}),
            ...(r.attempt ? { attempt: r.attempt } : {}),
            id: r.databaseId!,
            workflowName: r.workflowName ?? "CI",
            headBranch: r.headBranch ?? "main",
            title: r.displayTitle ?? r.workflowName ?? `Run #${r.databaseId}`,
            url: r.url ?? "",
            createdAt: r.createdAt ?? new Date().toISOString(),
          }));
      } catch {
        return [];
      }
    },
  };
}
