import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

/**
 * Specs are parsed, validated and diffed synchronously on the server's event loop, so a large
 * one would stall every client. Real API specs are far below this.
 */
export const MAX_SPEC_BYTES = 1024 * 1024;

export class ContractGitError extends Schema.TaggedError<ContractGitError>()("ContractGitError", {
  reason: Schema.Literals(["base_unresolved", "commit_missing", "read_failed"]),
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "base_unresolved":
        return "The team's base branch could not be resolved on the remote.";
      case "commit_missing":
        return `Commit ${this.detail ?? ""} is not on the remote.`;
      case "read_failed":
        return "Git could not read the contract file.";
    }
  }
}

const SHA = /^[0-9a-f]{40}$/;

/** A contract path must stay inside the repository. */
export const isSafeRepoPath = (path: string) =>
  path.length > 0 &&
  !path.startsWith("/") &&
  !path.includes("\\") &&
  !path.includes("\0") &&
  !path.split("/").some((segment) => segment === ".." || segment === "");

/**
 * Resolves the team base branch on the remote to a commit. `baseBranch` null means the remote's
 * default branch. Uses `ls-remote`, so it neither moves refs nor touches FETCH_HEAD.
 */
export const resolveBasePin = (
  git: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  baseBranch: string | null,
) =>
  Effect.gen(function* () {
    const remote = yield* git.resolvePrimaryRemoteName(cwd);
    let branch = baseBranch;
    if (branch === null) {
      const head = yield* git.execute({
        operation: "TeamHubContractCheck.remoteHead",
        cwd,
        args: ["ls-remote", "--symref", remote, "HEAD"],
        allowNonZeroExit: true,
      });
      branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(head.stdout)?.[1] ?? null;
    }
    if (branch === null) return yield* new ContractGitError({ reason: "base_unresolved" });
    const listed = yield* git.execute({
      operation: "TeamHubContractCheck.resolveBase",
      cwd,
      args: ["ls-remote", remote, `refs/heads/${branch}`],
      allowNonZeroExit: true,
    });
    const sha = listed.stdout.split("\n")[0]?.split(/\s+/)[0] ?? "";
    if (listed.exitCode !== 0 || !SHA.test(sha)) {
      return yield* new ContractGitError({ reason: "base_unresolved" });
    }
    return { branch, sha };
  }).pipe(
    Effect.catchTag("GitCommandError", (cause) =>
      Effect.fail(new ContractGitError({ reason: "base_unresolved", cause })),
    ),
  );

const hasCommit = (git: GitVcsDriver.GitVcsDriver["Service"], cwd: string, sha: string) =>
  git
    .execute({
      operation: "TeamHubContractCheck.hasCommit",
      cwd,
      args: ["cat-file", "-e", `${sha}^{commit}`],
      allowNonZeroExit: true,
    })
    .pipe(Effect.map((result) => result.exitCode === 0));

/**
 * Makes `sha` readable locally. When it is missing, fetches `branch` into a private ref and
 * skips FETCH_HEAD, so a check cannot race the FETCH_HEAD reads in TeamHubDelegationService.
 */
export const ensureCommit = (
  git: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  pin: { readonly branch: string; readonly sha: string },
) =>
  Effect.gen(function* () {
    if (yield* hasCommit(git, cwd, pin.sha)) return;
    const remote = yield* git.resolvePrimaryRemoteName(cwd);
    yield* git.execute({
      operation: "TeamHubContractCheck.fetchBranch",
      cwd,
      args: [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        remote,
        `+refs/heads/${pin.branch}:refs/team-hub/contract-check/${pin.branch}`,
      ],
      allowNonZeroExit: true,
    });
    if (!(yield* hasCommit(git, cwd, pin.sha))) {
      // A force-pushed branch can leave an agreed commit unreachable from its tip.
      yield* git.execute({
        operation: "TeamHubContractCheck.fetchCommit",
        cwd,
        args: ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote, pin.sha],
        allowNonZeroExit: true,
      });
    }
    if (!(yield* hasCommit(git, cwd, pin.sha))) {
      return yield* new ContractGitError({
        reason: "commit_missing",
        detail: pin.sha.slice(0, 12),
      });
    }
  }).pipe(
    Effect.catchTag("GitCommandError", (cause) =>
      Effect.fail(new ContractGitError({ reason: "read_failed", cause })),
    ),
  );

export type SpecRead =
  | { readonly kind: "found"; readonly content: string }
  | { readonly kind: "absent" }
  | { readonly kind: "too_large" };

/** Reads `path` at exactly `sha`. The caller has already vetted the path with `isSafeRepoPath`. */
export const readFileAtCommit = (
  git: GitVcsDriver.GitVcsDriver["Service"],
  cwd: string,
  sha: string,
  path: string,
) =>
  Effect.gen(function* () {
    const size = yield* git.execute({
      operation: "TeamHubContractCheck.fileSize",
      cwd,
      args: ["cat-file", "-s", `${sha}:${path}`],
      allowNonZeroExit: true,
    });
    if (size.exitCode !== 0) return { kind: "absent" } as const satisfies SpecRead;
    if (Number(size.stdout.trim()) > MAX_SPEC_BYTES) return { kind: "too_large" } as const;
    const shown = yield* git.execute({
      operation: "TeamHubContractCheck.readFile",
      cwd,
      args: ["show", `${sha}:${path}`],
      maxOutputBytes: MAX_SPEC_BYTES + 1024,
    });
    return { kind: "found", content: shown.stdout } as const;
  }).pipe(
    Effect.catchTag("GitCommandError", (cause) =>
      Effect.fail(new ContractGitError({ reason: "read_failed", cause })),
    ),
  );
