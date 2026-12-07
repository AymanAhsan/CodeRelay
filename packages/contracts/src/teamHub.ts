import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";

import { PortSchema } from "./baseSchemas.ts";

export const TEAM_HUB_PROTOCOL_VERSION = 9;

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
const Id = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/));

/** Invitations use a teammate-facing origin and carry their token only in the fragment. */
export function normalizeTeamHubAdvertisedUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username ||
      url.password ||
      url.origin.length > 256
    )
      return null;
    const host = url.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.+$/, "");
    return host === "localhost" ||
      host.endsWith(".localhost") ||
      (host.startsWith("127.") && /^\d+(\.\d+){3}$/.test(host)) ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "::" ||
      /^::ffff:(?:7f[0-9a-f]{2}:|0:0$)/.test(host)
      ? null
      : url.origin;
  } catch {
    return null;
  }
}

/**
 * Task text can carry a whole prompt handed off from the composer. Kept modest because every
 * snapshot resends every task.
 */
export const TEAM_HUB_TASK_TEXT_MAX_LENGTH = 2000;
const TaskText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(TEAM_HUB_TASK_TEXT_MAX_LENGTH),
);

/** Repository path globs a member owns, such as `apps/api/**`. Used to route tasks. */
export const TeamHubDomains = Schema.Array(Text).check(Schema.isMaxLength(20));

/**
 * What a member's agents are doing, as their own server last reported it. `provider` is the
 * driver kind (`claudeAgent`, `codex`, ...) of the agent they ran most recently. The hub keeps
 * this in memory only, so it survives reconnects but not a hub restart.
 */
export const TeamHubActivity = Schema.Struct({
  provider: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  working: Schema.Boolean,
});
export type TeamHubActivity = typeof TeamHubActivity.Type;

/**
 * Whether a member can open the team's repository, as their own server last checked with its
 * `gh` login. `unknown` covers no check yet, no GitHub login, and repositories not on GitHub.
 * Kept in memory on the hub like activity, and reset when an admin changes the repository.
 */
export const TeamHubRepoAccess = Schema.Literals(["granted", "denied", "unknown"]);
export type TeamHubRepoAccess = typeof TeamHubRepoAccess.Type;

/** A finite allowance must be renewed by the member; completing work never refills it. */
export const TeamHubAutoAccept = Schema.Struct({
  trustedAuthorIds: Schema.Array(Id).check(Schema.isMaxLength(100)),
  remainingStarts: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 5 }),
  ),
});

export type TeamHubAutoAccept = typeof TeamHubAutoAccept.Type;

export const TeamHubMember = Schema.Struct({
  id: Id,
  name: Text,
  role: Schema.Literals(["admin", "member"]),
  online: Schema.Boolean,
  domains: TeamHubDomains,
  activity: TeamHubActivity,
  repoAccess: TeamHubRepoAccess,
  autoAccept: Schema.optionalKey(TeamHubAutoAccept),
});
export type TeamHubMember = typeof TeamHubMember.Type;

export const TeamHubSummary = Schema.Struct({
  id: Id,
  memberId: Id,
  taskId: Schema.NullOr(Id),
  branch: Schema.String,
  files: Schema.Array(Schema.String),
  description: Schema.String,
  createdAt: Schema.Number,
});
export type TeamHubSummary = typeof TeamHubSummary.Type;

const Sha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

/** A branch resolved and pinned to one commit, so every check compares against the same tree. */
export const TeamHubPinnedBranch = Schema.Struct({
  branch: Text,
  sha: Sha,
});
export type TeamHubPinnedBranch = typeof TeamHubPinnedBranch.Type;

/** Points at the contract file both sides build against, pinned to a pushed commit. */
export const TeamHubContractRef = Schema.Struct({
  branch: Text,
  path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  sha: Sha,
  /**
   * The team's base branch, pinned when the task was posted. The compatibility check compares
   * the first proposal against the spec at this commit. Absent on tasks from older servers.
   */
  base: Schema.optionalKey(TeamHubPinnedBranch),
});
export type TeamHubContractRef = typeof TeamHubContractRef.Type;

// Results ride in the team snapshot that is rebroadcast on every change; keep them small.
const CheckText = Schema.String.check(Schema.isMaxLength(500));

/** One way the proposed spec can break a caller written against the baseline spec. */
export const TeamHubContractCheckFinding = Schema.Struct({
  /** The checker's classification code, e.g. `response.body.scope.add`. */
  code: Schema.String.check(Schema.isMaxLength(128)),
  /** `GET /users/{id}`, or null when the change is not tied to one operation. */
  endpoint: Schema.NullOr(Schema.String.check(Schema.isMaxLength(512))),
  /** The affected field or parameter, e.g. `userId`, when one can be named. */
  field: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
  /** Where in the spec, e.g. `paths./users/{id}.get.responses.200.content.application/json.schema`. */
  location: Schema.String.check(Schema.isMaxLength(500)),
  /** What changed, in plain language. */
  change: CheckText,
  /** How an existing caller could break. */
  impact: CheckText,
  /** A compatible alternative tailored to this finding, e.g. keep `userId` and add `id`. */
  suggestion: Schema.NullOr(CheckText),
});
export type TeamHubContractCheckFinding = typeof TeamHubContractCheckFinding.Type;

/**
 * - `compatible`: no breaking change against the baseline spec.
 * - `new_api`: the baseline has no spec at that path; the proposed spec is valid.
 * - `breaking`: see `findings`.
 * - `invalid`: a spec is malformed; see `error`.
 * - `unavailable`: the check could not run (git, network, checker failure); see `error`.
 * - `unsupported`: not an OpenAPI YAML or JSON file. The existing review flow applies.
 */
export const TeamHubContractCheckStatus = Schema.Literals([
  "compatible",
  "new_api",
  "breaking",
  "invalid",
  "unavailable",
  "unsupported",
]);
export type TeamHubContractCheckStatus = typeof TeamHubContractCheckStatus.Type;

/** Statuses that let a contract task be accepted, manually or automatically. */
export const TEAM_HUB_CONTRACT_CHECK_PASSING: ReadonlyArray<TeamHubContractCheckStatus> = [
  "compatible",
  "new_api",
  "unsupported",
];

/**
 * What a contract proposal is compared against. The hub sets it: the pinned base branch for the
 * first proposal, and the last agreed commit (one both sides agreed to and that passed the check)
 * for each later revision.
 */
export const TeamHubContractBaseline = Schema.Struct({
  kind: Schema.Literals(["base_branch", "agreed"]),
  branch: Text,
  sha: Sha,
});
export type TeamHubContractBaseline = typeof TeamHubContractBaseline.Type;

/**
 * The result of comparing two specs, bound to both commits. It says nothing about whether an
 * implementation conforms to the spec; that needs a separate contract test.
 */
export const TeamHubContractCheck = Schema.Struct({
  status: TeamHubContractCheckStatus,
  /** Must equal the task's current `contract.sha`, or the result is stale. */
  proposedSha: Sha,
  /** The baseline compared against. Null only when it could not be resolved (`unavailable`). */
  baseline: Schema.NullOr(TeamHubContractBaseline),
  format: Schema.NullOr(Schema.Literals(["openapi-yaml", "openapi-json"])),
  findings: Schema.Array(TeamHubContractCheckFinding).check(Schema.isMaxLength(20)),
  /** The validation error for `invalid`, or the cause for `unavailable`. */
  error: Schema.NullOr(CheckText),
  /** Set by the hub from the publishing member. */
  checkedBy: Id,
  checkedAt: Schema.Number,
});
export type TeamHubContractCheck = typeof TeamHubContractCheck.Type;

/** The two sides of a contract task: the teammate who posted it and the one it went to. */
export const TeamHubContractParty = Schema.Literals(["author", "assignee"]);
export type TeamHubContractParty = typeof TeamHubContractParty.Type;

/** A completed task points at pushed work; the hub never stores its code. */
export const TeamHubTaskResult = Schema.Struct({
  branch: Text,
  sha: Sha,
  description: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)),
});
export type TeamHubTaskResult = typeof TeamHubTaskResult.Type;

type ContractCheckTask = {
  readonly contract: TeamHubContractRef | null;
  readonly contractBaseline?: TeamHubContractBaseline | null | undefined;
  readonly contractCheck?: TeamHubContractCheck | null | undefined;
};

/** True when the check result is for the task's current contract commit and baseline commit. */
export function isTeamHubContractCheckCurrent(task: ContractCheckTask): boolean {
  const { contract, contractCheck: check } = task;
  if (!contract || !check || check.proposedSha !== contract.sha) return false;
  const expected = task.contractBaseline ?? null;
  // Tasks posted by older servers have no pinned base; accept the base the check resolved.
  if (expected === null) return check.baseline === null || check.baseline.kind === "base_branch";
  return check.baseline?.sha === expected.sha && check.baseline.kind === expected.kind;
}

/** Whether a task's contract lets it start. Tasks without a contract are never gated. */
export function teamHubContractCheckAllowsStart(task: ContractCheckTask): boolean {
  if (task.contract === null) return true;
  return (
    isTeamHubContractCheckCurrent(task) &&
    TEAM_HUB_CONTRACT_CHECK_PASSING.includes(task.contractCheck!.status)
  );
}

export const TeamHubTask = Schema.Struct({
  id: Id,
  authorId: Id,
  assigneeId: Schema.NullOr(Id),
  text: TaskText,
  status: Schema.Literals(["suggested", "accepted", "dismissed", "done"]),
  threadId: Schema.NullOr(ThreadId),
  autoStartAttempted: Schema.optionalKey(Schema.Boolean),
  autoStarted: Schema.optionalKey(Schema.Boolean),
  result: Schema.NullOr(TeamHubTaskResult),
  contract: Schema.NullOr(TeamHubContractRef),
  /**
   * Whose review the contract's current sha is waiting on. `null` means both sides agreed
   * (or there is no contract). The assignee can only accept while it is not `author`.
   */
  contractAwaiting: Schema.NullOr(TeamHubContractParty),
  /** What the current contract commit must be compared against. See `TeamHubContractBaseline`. */
  contractBaseline: Schema.optionalKey(Schema.NullOr(TeamHubContractBaseline)),
  /** The latest compatibility check. Cleared by a revision; stale unless it matches both commits. */
  contractCheck: Schema.optionalKey(Schema.NullOr(TeamHubContractCheck)),
  createdAt: Schema.Number,
});
export type TeamHubTask = typeof TeamHubTask.Type;

export const TeamHubNote = Schema.Struct({
  id: Id,
  memberId: Id,
  text: Text,
  createdAt: Schema.Number,
});
export type TeamHubNote = typeof TeamHubNote.Type;

export const TeamHubClaim = Schema.Struct({
  path: Text,
  memberId: Id,
  expiresAt: Schema.Number,
});
export type TeamHubClaim = typeof TeamHubClaim.Type;

export const TeamHubContractChange = Schema.Struct({
  id: Id,
  memberId: Id,
  description: Text,
  paths: Schema.Array(Schema.String),
  createdAt: Schema.Number,
});
export type TeamHubContractChange = typeof TeamHubContractChange.Type;

export const TeamHubSnapshot = Schema.Struct({
  team: Schema.Struct({
    id: Id,
    name: Text,
    repo: Text,
    /** The branch first contract proposals are checked against. Null means the remote default. */
    baseBranch: Schema.optionalKey(Schema.NullOr(Text)),
    /** Visible to admins on supported hubs. A null value means the admin can set it. */
    advertisedUrl: Schema.optionalKey(Schema.NullOr(Text)),
  }),
  selfId: Id,
  members: Schema.Array(TeamHubMember),
  summaries: Schema.Array(TeamHubSummary),
  tasks: Schema.Array(TeamHubTask),
  notes: Schema.Array(TeamHubNote),
  claims: Schema.Array(TeamHubClaim),
  contractChanges: Schema.Array(TeamHubContractChange),
});
export type TeamHubSnapshot = typeof TeamHubSnapshot.Type;

export const TeamHubState = Schema.Struct({
  url: Schema.NullOr(Schema.String),
  status: Schema.Literals(["disconnected", "connecting", "connected"]),
  snapshot: Schema.NullOr(TeamHubSnapshot),
  error: Schema.NullOr(Schema.String),
  /** The local environment can retry its last submitted setup from secure storage. */
  hasPendingBootstrap: Schema.optionalKey(Schema.Boolean),
});
export type TeamHubState = typeof TeamHubState.Type;

export const TeamHubJoinInput = Schema.Struct({
  url: Text,
  token: Text,
  displayName: Text,
});
export type TeamHubJoinInput = typeof TeamHubJoinInput.Type;

export const TeamHubBootstrapInput = Schema.Struct({
  url: Text,
  token: Text,
  teamName: Text,
  repo: Text,
  displayName: Text,
});
export type TeamHubBootstrapInput = typeof TeamHubBootstrapInput.Type;

/**
 * How a hub on this machine is shared over Tailscale. `private` keeps it on the
 * tailnet (Tailscale Serve); `public` publishes it to the internet (Funnel), so
 * teammates need nothing installed.
 */
export const TeamHubExposure = Schema.Literals(["private", "public"]);
export type TeamHubExposure = typeof TeamHubExposure.Type;

/** Each reason has exactly one fix a person can do, which is what the UI offers. */
export const TeamHubNetworkBlockedReason = Schema.Literals([
  "not-installed",
  "daemon-not-running",
  "signed-out",
  "stopped",
  "awaiting-approval",
  "https-disabled",
  "funnel-not-allowed",
]);
export type TeamHubNetworkBlockedReason = typeof TeamHubNetworkBlockedReason.Type;

export const TeamHubNetworkFailureReason = Schema.Literals([
  "permission-denied",
  "timed-out",
  "command-failed",
]);
export type TeamHubNetworkFailureReason = typeof TeamHubNetworkFailureReason.Type;

/**
 * Where a hub running on the same machine as this server stands on Tailscale.
 * `failed` only comes back from an expose or unexpose attempt, never from a read.
 */
export const TeamHubNetworkState = Schema.Union([
  Schema.Struct({ status: Schema.Literal("blocked"), reason: TeamHubNetworkBlockedReason }),
  Schema.Struct({ status: Schema.Literal("no-hub"), hubPort: PortSchema }),
  Schema.Struct({ status: Schema.Literal("ready"), hubPort: PortSchema }),
  Schema.Struct({
    status: Schema.Literal("exposed"),
    servePort: PortSchema,
    exposure: TeamHubExposure,
    url: Schema.String,
    // False while Tailscale is still issuing the HTTPS certificate.
    reachable: Schema.Boolean,
  }),
  Schema.Struct({ status: Schema.Literal("conflict"), servePort: PortSchema }),
  Schema.Struct({ status: Schema.Literal("failed"), reason: TeamHubNetworkFailureReason }),
]);
export type TeamHubNetworkState = typeof TeamHubNetworkState.Type;

export const TeamHubNetworkInput = Schema.Struct({
  hubPort: PortSchema,
  servePort: PortSchema,
  exposure: TeamHubExposure,
});
export type TeamHubNetworkInput = typeof TeamHubNetworkInput.Type;

export const TeamHubCheckInput = Schema.Struct({ url: Text });
export type TeamHubCheckInput = typeof TeamHubCheckInput.Type;

/** Published by CodeRelay's hub image workflow. */
export const TEAM_HUB_DOCKER_IMAGE = "ghcr.io/aymanahsan/coderelay-hub";
export const TEAM_HUB_DEFAULT_CONTAINER_NAME = "t3-team-hub";

/** Source checkouts and prereleases follow main; stable installs pin their version. */
export function teamHubDockerTag(version: string, development = false): string {
  return !development && version !== "0.0.0" && /^\d+\.\d+\.\d+$/.test(version) ? version : "edge";
}

/** Docker's own rule for container names, so a bad name is refused before Docker runs. */
export const TeamHubContainerName = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
);

export const TeamHubStartInput = Schema.Struct({
  hubPort: PortSchema,
  name: TeamHubContainerName,
});
export type TeamHubStartInput = typeof TeamHubStartInput.Type;

export const TeamHubCreateLocalTeamInput = Schema.Struct({
  ...TeamHubStartInput.fields,
  url: Text,
  displayName: Text,
  teamName: Text,
  repo: Text,
});
export type TeamHubCreateLocalTeamInput = typeof TeamHubCreateLocalTeamInput.Type;

export const TeamHubSetupLinkResult = Schema.Struct({
  /** Null when Docker is unavailable or the hub has no pending setup. */
  setupLink: Schema.NullOr(Schema.String),
  /** This server can administer the running Docker hub, including after first setup. */
  canCreateTeam: Schema.Boolean,
});
export type TeamHubSetupLinkResult = typeof TeamHubSetupLinkResult.Type;

/**
 * The `docker` arguments that start a hub. Server and client share them so the
 * command a person copies is exactly the one the app runs. Each name gets its own
 * data volume, so two hubs never share one database.
 */
export function teamHubDockerRunArgs(input: TeamHubStartInput, tag: string): ReadonlyArray<string> {
  return [
    "run",
    "-d",
    "--name",
    input.name,
    "-p",
    `${String(input.hubPort)}:8080`,
    "-v",
    `${input.name}-data:/data`,
    `${TEAM_HUB_DOCKER_IMAGE}:${tag}`,
  ];
}

/** Each reason picks the hint shown beside Docker's own message. */
export const TeamHubStartFailureReason = Schema.Literals([
  "docker-not-installed",
  "docker-not-running",
  "image-missing",
  "name-in-use",
  "port-in-use",
  "timed-out",
  "command-failed",
]);
export type TeamHubStartFailureReason = typeof TeamHubStartFailureReason.Type;

export const TeamHubStartResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("started"),
    name: TeamHubContainerName,
    /** Where the hub answers on this computer. */
    address: Schema.String,
    /** Printed only by a hub with no team yet; null when its volume already holds one. */
    setupLink: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    reason: TeamHubStartFailureReason,
    /** What Docker printed, trimmed. Empty when Docker never ran. */
    output: Schema.String,
  }),
]);
export type TeamHubStartResult = typeof TeamHubStartResult.Type;

/** Whether this machine can reach a hub address, and why not when Tailscale is the cause. */
export const TeamHubReachability = Schema.Struct({
  reachable: Schema.Boolean,
  /** The address looks like a tailnet one (`*.ts.net` or 100.64.0.0/10). */
  tailnetHost: Schema.Boolean,
  blocked: Schema.NullOr(TeamHubNetworkBlockedReason),
});
export type TeamHubReachability = typeof TeamHubReachability.Type;

export const TeamHubInvite = Schema.Struct({
  id: Id,
  token: Text,
  expiresAt: Schema.Number,
  /** The address when this invite was created, if configured. */
  advertisedUrl: Schema.optionalKey(Schema.NullOr(Text)),
});
export type TeamHubInvite = typeof TeamHubInvite.Type;
export const TeamHubInviteRecord = Schema.Struct({
  id: Id,
  expiresAt: Schema.Number,
  usedAt: Schema.NullOr(Schema.Number),
  revokedAt: Schema.NullOr(Schema.Number),
});
export type TeamHubInviteRecord = typeof TeamHubInviteRecord.Type;
export const TeamHubRevokeInviteInput = Schema.Struct({ inviteId: Id });

export const TeamHubUpdateRepoInput = Schema.Struct({
  repo: Text,
  /** Omit to keep the current base branch; null resets it to the remote default branch. */
  baseBranch: Schema.optionalKey(Schema.NullOr(Text)),
});
export const TeamHubUpdateAdvertisedUrlInput = Schema.Struct({ url: Text });

export const TeamHubRemoveMemberInput = Schema.Struct({ memberId: Id });
export const TeamHubTaskDecisionInput = Schema.Struct({
  taskId: Id,
  decision: Schema.Literals(["accepted", "dismissed"]),
});
export const TeamHubTaskDecisionResult = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
});

export const TeamHubPublishSummary = Schema.Struct({
  type: Schema.Literal("publish_summary"),
  taskId: Schema.optional(Id),
  branch: Schema.String.check(Schema.isMaxLength(256)),
  files: Schema.Array(Schema.String.check(Schema.isMaxLength(512))).check(Schema.isMaxLength(200)),
  description: Schema.String.check(Schema.isMaxLength(1000)),
});
export type TeamHubPublishSummary = typeof TeamHubPublishSummary.Type;

export const TeamHubPostTask = Schema.Struct({
  type: Schema.Literal("post_task"),
  assigneeId: Schema.NullOr(Id),
  text: TaskText,
  contract: Schema.NullOr(TeamHubContractRef),
});
export type TeamHubPostTask = typeof TeamHubPostTask.Type;

export const TeamHubPostNote = Schema.Struct({
  type: Schema.Literal("post_note"),
  text: Text,
});
export type TeamHubPostNote = typeof TeamHubPostNote.Type;

export const TeamHubClaimFiles = Schema.Struct({
  type: Schema.Literal("claim_files"),
  paths: Schema.Array(Text).check(Schema.isMaxLength(50)),
});
export type TeamHubClaimFiles = typeof TeamHubClaimFiles.Type;

export const TeamHubReleaseFiles = Schema.Struct({
  type: Schema.Literal("release_files"),
  paths: Schema.Array(Text).check(Schema.isMaxLength(50)),
});
export type TeamHubReleaseFiles = typeof TeamHubReleaseFiles.Type;

export const TeamHubPostContractChange = Schema.Struct({
  type: Schema.Literal("post_contract_change"),
  description: Text,
  paths: Schema.Array(Text).check(Schema.isMaxLength(50)),
});
export type TeamHubPostContractChange = typeof TeamHubPostContractChange.Type;

export const TeamHubSetDomains = Schema.Struct({
  type: Schema.Literal("set_domains"),
  domains: TeamHubDomains,
});
export type TeamHubSetDomains = typeof TeamHubSetDomains.Type;

/**
 * Proposes a new commit of a suggested task's contract, on the same branch and path. Either
 * side can revise; the other side then has to agree before work starts.
 */
export const TeamHubReviseContract = Schema.Struct({
  type: Schema.Literal("revise_contract"),
  taskId: Id,
  sha: Sha,
});
export type TeamHubReviseContract = typeof TeamHubReviseContract.Type;

/** Agrees to the contract commit the task is waiting on. `sha` guards against a newer revision. */
export const TeamHubAgreeContract = Schema.Struct({
  type: Schema.Literal("agree_contract"),
  taskId: Id,
  sha: Sha,
});
export type TeamHubAgreeContract = typeof TeamHubAgreeContract.Type;

/** Replaces the sender's activity. Sent by the member's server whenever it changes. */
export const TeamHubSetActivity = Schema.Struct({
  type: Schema.Literal("set_activity"),
  ...TeamHubActivity.fields,
});
export type TeamHubSetActivity = typeof TeamHubSetActivity.Type;

/** Replaces the sender's repository access. Sent by the member's server after each check. */
export const TeamHubSetRepoAccess = Schema.Struct({
  type: Schema.Literal("set_repo_access"),
  access: TeamHubRepoAccess,
});

/**
 * Records a compatibility check for a suggested contract task. Only the task's author or assignee
 * may record one, and the hub refuses a result whose commits do not match the task's current
 * contract and baseline. The hub overwrites `checkedBy` and `checkedAt`.
 */
export const TeamHubRecordContractCheck = Schema.Struct({
  type: Schema.Literal("record_contract_check"),
  taskId: Id,
  check: TeamHubContractCheck,
});
export type TeamHubRecordContractCheck = typeof TeamHubRecordContractCheck.Type;

/**
 * A teammate's response to a failed compatibility check. None of these accepts the task or starts
 * its agent. `proposedSha` guards against acting on a result a newer revision replaced.
 *
 * - `revise`: launches the contract owner's agent (the caller's own environment) with the findings,
 *   both commits, and `instructions`, asking it to push a revised spec through `revise_contract`.
 *   `mode` records which choice the teammate made: the recommended compatible revision, their own
 *   instructions, or a correction of a malformed spec.
 * - `plan_breaking_change`: posts a follow-up task (no contract) to plan a versioned API or a
 *   coordinated migration. The handoff stays blocked.
 * - `retry_check`: runs the check again for the current commits.
 */
export const TeamHubContractResolutionInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("revise"),
    taskId: Id,
    proposedSha: Sha,
    mode: Schema.Literals(["compatible", "custom", "correction"]),
    instructions: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000)),
  }),
  Schema.Struct({
    type: Schema.Literal("plan_breaking_change"),
    taskId: Id,
    proposedSha: Sha,
    reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  }),
  Schema.Struct({
    type: Schema.Literal("retry_check"),
    taskId: Id,
  }),
]);
export type TeamHubContractResolutionInput = typeof TeamHubContractResolutionInput.Type;

export const TeamHubContractResolutionResult = Schema.Struct({
  /** The revision thread started by `revise`. */
  threadId: Schema.NullOr(ThreadId),
  /** The check recorded by `retry_check`. */
  check: Schema.NullOr(TeamHubContractCheck),
});
export type TeamHubContractResolutionResult = typeof TeamHubContractResolutionResult.Type;

export const TeamHubCompleteTask = Schema.Struct({
  type: Schema.Literal("complete_task"),
  taskId: Id,
  result: TeamHubTaskResult,
});

export const TeamHubReopenTask = Schema.Struct({
  type: Schema.Literal("reopen_task"),
  taskId: Id,
});

/**
 * Moves a queued (`suggested`) task to another teammate, or to the sender to take it. Only team
 * admins may move a task queued for someone else.
 */
export const TeamHubReassignTask = Schema.Struct({
  type: Schema.Literal("reassign_task"),
  taskId: Id,
  assigneeId: Id,
});
export type TeamHubReassignTask = typeof TeamHubReassignTask.Type;

export const TeamHubSetAutoAccept = Schema.Struct({
  type: Schema.Literal("set_auto_accept"),
  policy: TeamHubAutoAccept,
});

export const TeamHubClientMessage = Schema.Union([
  TeamHubSetActivity,
  TeamHubSetRepoAccess,
  TeamHubPublishSummary,
  TeamHubPostTask,
  TeamHubPostNote,
  TeamHubClaimFiles,
  TeamHubReleaseFiles,
  TeamHubPostContractChange,
  TeamHubSetDomains,
  TeamHubSetAutoAccept,
  TeamHubReviseContract,
  TeamHubAgreeContract,
  TeamHubRecordContractCheck,
  TeamHubCompleteTask,
  TeamHubReopenTask,
  TeamHubReassignTask,
]);
export type TeamHubClientMessage = typeof TeamHubClientMessage.Type;

export const TeamHubMemberPatch = Schema.Struct({
  id: Id,
  online: Schema.optionalKey(Schema.Boolean),
  activity: Schema.optionalKey(TeamHubActivity),
  repoAccess: Schema.optionalKey(TeamHubRepoAccess),
});
export type TeamHubMemberPatch = typeof TeamHubMemberPatch.Type;

export const TeamHubMemberDelta = Schema.Struct({
  seq: Schema.Number,
  serverTime: Schema.optionalKey(Schema.Number),
  members: Schema.Array(TeamHubMemberPatch),
});
export type TeamHubMemberDelta = typeof TeamHubMemberDelta.Type;

/**
 * Applies an incremental member-state delta to a snapshot, returning a new snapshot or null
 * when any patched member is not present in the snapshot (signaling a full resync).
 */
export function applyTeamHubMemberDelta(
  snapshot: TeamHubSnapshot,
  delta: TeamHubMemberDelta,
): TeamHubSnapshot | null {
  if (delta.members.length === 0) return snapshot;
  const patches = new Map<string, TeamHubMemberPatch>();
  for (const patch of delta.members) patches.set(patch.id, patch);
  let matched = 0;
  const members = snapshot.members.map((member) => {
    const patch = patches.get(member.id);
    if (patch === undefined) return member;
    matched += 1;
    return {
      ...member,
      ...(patch.online !== undefined ? { online: patch.online } : {}),
      ...(patch.activity !== undefined ? { activity: patch.activity } : {}),
      ...(patch.repoAccess !== undefined ? { repoAccess: patch.repoAccess } : {}),
    };
  });
  if (matched !== patches.size) return null;
  const serverTime = delta.serverTime;
  const claims =
    serverTime !== undefined && snapshot.claims.some((claim) => claim.expiresAt <= serverTime)
      ? snapshot.claims.filter((claim) => claim.expiresAt > serverTime)
      : snapshot.claims;
  return { ...snapshot, members, claims };
}

/**
 * Matches a repository-relative path against a domain glob. `**` spans
 * directories, `*` and `?` stay within one segment, and a trailing `/` owns
 * everything below it.
 */
export function matchesDomain(path: string, glob: string): boolean {
  const pattern = glob.endsWith("/") ? `${glob}**` : glob;
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*" && pattern[index + 1] === "*") {
      const slash = pattern[index + 2] === "/";
      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`).test(path.replace(/^\.?\//, ""));
}
