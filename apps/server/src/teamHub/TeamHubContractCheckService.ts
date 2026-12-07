import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  isTeamHubContractCheckCurrent,
  type ProjectId,
  TEAM_HUB_TASK_TEXT_MAX_LENGTH,
  type TeamHubContractBaseline,
  type TeamHubContractCheck,
  type TeamHubContractCheckFinding,
  type TeamHubContractResolutionInput,
  type TeamHubContractResolutionResult,
  type TeamHubSnapshot,
  type TeamHubTask,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ContractGit from "./contractCheck/contractGit.ts";
import {
  compareOpenApiSpecs,
  type OpenApiCompatibilityResult,
} from "./contractCheck/openApiCompatibility.ts";
import { makeTeamProjectResolver, TeamProjectError } from "./teamProject.ts";
import * as TeamHubService from "./TeamHubService.ts";

class CompareFailed extends Schema.TaggedError<CompareFailed>()("CompareFailed", {
  cause: Schema.Defect(),
}) {}

export class TeamHubContractCheckError extends Schema.TaggedError<TeamHubContractCheckError>()(
  "TeamHubContractCheckError",
  {
    reason: Schema.Literals([
      "disconnected",
      "task_unavailable",
      "stale",
      "project_missing",
      "provider_unavailable",
      "project_lookup_failed",
      "thread_launch_failed",
      "hub_failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "disconnected":
        return "Reconnect to the team hub first.";
      case "task_unavailable":
        return "That task is not a suggested contract task you are part of.";
      case "stale":
        return "The contract changed since that result. Review the latest check.";
      case "project_missing":
        return "Clone the team repo and add it as a project first.";
      case "provider_unavailable":
        return "Choose a default provider and model first.";
      case "thread_launch_failed":
        return "Could not start the revision thread.";
      default:
        return "Could not record the compatibility check.";
    }
  }
}

/**
 * Compares a suggested contract task's spec to its baseline and records the result on the hub.
 * The check compares two specs; it does not verify that any implementation matches the spec.
 */
export class TeamHubContractCheckService extends Context.Service<
  TeamHubContractCheckService,
  {
    /** The task's current check, running and recording one when there is none. */
    readonly checkTask: (
      taskId: string,
    ) => Effect.Effect<TeamHubContractCheck, TeamHubContractCheckError>;
    /** Runs the check for tasks this server is a party to when they have no current result. */
    readonly startAutomaticChecks: Effect.Effect<void>;
    readonly resolve: (
      input: TeamHubContractResolutionInput,
    ) => Effect.Effect<TeamHubContractResolutionResult, TeamHubContractCheckError>;
  }
>()("t3/teamHub/TeamHubContractCheckService") {}

// The contract schema caps these strings; the hub rejects a record that exceeds them.
const clip = (text: string) => text.slice(0, 500);

const bullet = (finding: TeamHubContractCheckFinding) =>
  [
    `- ${finding.endpoint ?? "Spec"}${finding.field ? ` (${finding.field})` : ""}: ${finding.change}.`,
    `  Impact: ${finding.impact}.`,
    ...(finding.suggestion ? [`  Suggested: ${finding.suggestion}.`] : []),
  ].join("\n");

const baselineLabel = (baseline: TeamHubContractBaseline | null) =>
  baseline === null
    ? "no baseline could be resolved"
    : `${baseline.branch} at ${baseline.sha} (${baseline.kind === "agreed" ? "last agreed" : "base branch"})`;

const MODE_GUIDANCE = {
  compatible:
    "Revise the spec so it stays backward compatible with the baseline. Keep what existing callers rely on and add new things alongside it, following the suggestions above.",
  correction: "Correct the spec so it is a valid OpenAPI document, changing nothing else.",
  custom: "Revise the spec following the instructions below.",
} as const;

/** The first message of a revision thread. It changes the spec only; it never implements the task. */
function revisionPrompt(input: {
  readonly task: TeamHubTask;
  readonly mode: keyof typeof MODE_GUIDANCE;
  readonly instructions: string;
}): string {
  const contract = input.task.contract!;
  const check = input.task.contractCheck ?? null;
  return [
    `The compatibility check on team task ${input.task.id} is ${check?.status ?? "not available"}.`,
    "The check compares two specs. It does not verify that any implementation matches a spec.",
    "",
    `Contract file: ${contract.path} on branch ${contract.branch}.`,
    `Proposed commit: ${contract.sha}.`,
    `Compared against: ${baselineLabel(check?.baseline ?? null)}.`,
    ...(check?.error ? ["", `Problem: ${check.error}`] : []),
    ...(check && check.findings.length > 0 ? ["", "Findings:", ...check.findings.map(bullet)] : []),
    "",
    MODE_GUIDANCE[input.mode],
    "",
    `Instructions: ${input.instructions}`,
    "",
    `Inspect the affected code and its callers first. Change only the spec file ${contract.path}. Do not implement the task and do not accept it.`,
    `Fetch ${contract.branch}, commit the revised spec on it, and push it. Then call team_review_contract with taskId ${input.task.id}, decision "revise", and the new full commit sha.`,
    "The check re-runs on the new commit, and the other side must agree to it before the task can start.",
  ].join("\n");
}

function followUpText(task: TeamHubTask, reason: string): string {
  const contract = task.contract!;
  const check = task.contractCheck ?? null;
  const text = [
    `Plan a versioned API or coordinated migration for the breaking change blocking team task ${task.id}.`,
    `Reason: ${reason}`,
    `Contract: ${contract.path} on ${contract.branch} at ${contract.sha}.`,
    `Baseline: ${baselineLabel(check?.baseline ?? null)}.`,
    ...(check && check.findings.length > 0
      ? [
          "Breaking changes:",
          ...check.findings.map((finding) => `- ${finding.endpoint ?? "Spec"}: ${finding.change}`),
        ]
      : []),
  ].join("\n");
  return text.slice(0, TEAM_HUB_TASK_TEXT_MAX_LENGTH);
}

const make = Effect.gen(function* () {
  const hub = yield* TeamHubService.TeamHubService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const launch = yield* ThreadLaunch.ThreadLaunchService;
  const { find: findProject, resolve: resolveProject } = yield* makeTeamProjectResolver;
  const randomUUID = (yield* Crypto.Crypto).randomUUIDv4;
  // One check at a time. Concurrent callers for the same commits then find the recorded result.
  const checkLock = yield* Semaphore.make(1);
  const recorded = new Map<string, TeamHubContractCheck>();
  const attempted = new Set<string>();

  const hubFailed = (cause: TeamHubService.TeamHubError) =>
    new TeamHubContractCheckError({ reason: "hub_failed", cause });
  const projectFailed = (error: TeamProjectError) =>
    new TeamHubContractCheckError({ reason: error.reason, cause: error.cause });

  const connected = Effect.fn("TeamHubContractCheckService.connected")(function* () {
    const snapshot = (yield* hub.state).snapshot;
    if (snapshot === null) return yield* new TeamHubContractCheckError({ reason: "disconnected" });
    return snapshot;
  });

  const partyTask = (snapshot: TeamHubSnapshot, taskId: string) => {
    const task = snapshot.tasks.find((item) => item.id === taskId);
    if (
      task === undefined ||
      task.status !== "suggested" ||
      task.contract === null ||
      (task.authorId !== snapshot.selfId && task.assigneeId !== snapshot.selfId)
    ) {
      return Effect.fail(new TeamHubContractCheckError({ reason: "task_unavailable" }));
    }
    return Effect.succeed({ task, contract: task.contract });
  };

  const cacheKey = (taskId: string, sha: string, baseline: TeamHubContractBaseline | null) =>
    `${taskId}:${sha}:${baseline?.kind ?? ""}:${baseline?.sha ?? ""}`;

  const run = Effect.fn("TeamHubContractCheckService.run")(function* (
    taskId: string,
    force: boolean,
    batchProjects?: Map<string, ProjectId>,
  ) {
    const snapshot = yield* connected();
    const { task, contract } = yield* partyTask(snapshot, taskId);
    if (!force && isTeamHubContractCheckCurrent(task)) return task.contractCheck!;
    const pinned: TeamHubContractBaseline | null =
      task.contractBaseline ?? (contract.base ? { kind: "base_branch", ...contract.base } : null);
    const cached =
      pinned === null ? undefined : recorded.get(cacheKey(taskId, contract.sha, pinned));
    if (!force && cached !== undefined) {
      // The hub has not shown this result yet (a lost publish or a reconnect): send it again.
      yield* hub
        .publish({ type: "record_contract_check", taskId, check: cached })
        .pipe(Effect.mapError(hubFailed));
      return cached;
    }

    const repo = snapshot.team.repo;
    const project = yield* findProject(repo, batchProjects?.get(repo)).pipe(
      Effect.mapError(projectFailed),
    );
    batchProjects?.set(repo, project.id);
    const cwd = project.workspaceRoot;

    const unavailable = (baseline: TeamHubContractBaseline | null, error: string) => ({
      status: "unavailable" as const,
      format: null,
      findings: [] as ReadonlyArray<TeamHubContractCheckFinding>,
      error,
      baseline,
    });
    const compared = yield* Effect.gen(function* () {
      let baseline = pinned;
      if (baseline === null) {
        // Tasks from older servers carry no pinned base; resolve the team's base branch now.
        const base = yield* ContractGit.resolveBasePin(git, cwd, snapshot.team.baseBranch ?? null);
        baseline = { kind: "base_branch", ...base };
      }
      const resolvedBaseline = baseline;
      if (!ContractGit.isSafeRepoPath(contract.path)) {
        return {
          status: "invalid" as const,
          format: null,
          findings: [],
          error: "The contract path must be a relative path inside the repository.",
          baseline: resolvedBaseline,
        };
      }
      yield* ContractGit.ensureCommit(git, cwd, { branch: contract.branch, sha: contract.sha });
      const proposed = yield* ContractGit.readFileAtCommit(git, cwd, contract.sha, contract.path);
      if (proposed.kind !== "found") {
        return {
          status: "invalid" as const,
          format: null,
          findings: [],
          error:
            proposed.kind === "absent"
              ? `${contract.path} does not exist at the proposed commit.`
              : `${contract.path} is larger than 1 MB.`,
          baseline: resolvedBaseline,
        };
      }
      yield* ContractGit.ensureCommit(git, cwd, resolvedBaseline);
      const base = yield* ContractGit.readFileAtCommit(
        git,
        cwd,
        resolvedBaseline.sha,
        contract.path,
      );
      if (base.kind === "too_large") {
        return {
          status: "invalid" as const,
          format: null,
          findings: [],
          error: `Baseline ${contract.path} is larger than 1 MB.`,
          baseline: resolvedBaseline,
        };
      }
      const result: OpenApiCompatibilityResult = yield* Effect.tryPromise({
        try: () =>
          compareOpenApiSpecs({
            proposed: { path: contract.path, content: proposed.content },
            baseline:
              base.kind === "found"
                ? {
                    path: contract.path,
                    ref: resolvedBaseline.sha.slice(0, 12),
                    content: base.content,
                  }
                : null,
          }),
        catch: (cause) => new CompareFailed({ cause }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.succeed<OpenApiCompatibilityResult>({
            status: "unavailable",
            format: null,
            findings: [],
            error: `The compatibility checker failed: ${cause.cause instanceof Error ? cause.cause.message.slice(0, 300) : "unknown error"}`,
          }),
        ),
      );
      return { ...result, baseline: resolvedBaseline };
    }).pipe(
      Effect.catchTag("ContractGitError", (error) =>
        Effect.succeed(unavailable(pinned, error.message)),
      ),
    );

    const check: TeamHubContractCheck = {
      status: compared.status,
      proposedSha: contract.sha,
      baseline: compared.baseline,
      format: compared.format,
      findings: compared.findings.slice(0, 20).map((finding) => ({
        ...finding,
        location: clip(finding.location),
        change: clip(finding.change),
        impact: clip(finding.impact),
        suggestion: finding.suggestion === null ? null : clip(finding.suggestion),
      })),
      error: compared.error === null ? null : clip(compared.error),
      checkedBy: snapshot.selfId,
      checkedAt: yield* Clock.currentTimeMillis,
    };
    yield* hub
      .publish({ type: "record_contract_check", taskId, check })
      .pipe(Effect.mapError(hubFailed));
    if (check.status !== "unavailable") {
      recorded.set(cacheKey(taskId, contract.sha, check.baseline), check);
    }
    return check;
  });

  const checkTask: TeamHubContractCheckService["Service"]["checkTask"] = (taskId) =>
    run(taskId, false).pipe(checkLock.withPermits(1));

  const resolve: TeamHubContractCheckService["Service"]["resolve"] = Effect.fn(
    "TeamHubContractCheckService.resolve",
  )(function* (input) {
    if (input.type === "retry_check") {
      const check = yield* run(input.taskId, true).pipe(checkLock.withPermits(1));
      return { threadId: null, check };
    }
    const snapshot = yield* connected();
    const { task, contract } = yield* partyTask(snapshot, input.taskId);
    if (input.proposedSha !== contract.sha) {
      return yield* new TeamHubContractCheckError({ reason: "stale" });
    }
    if (input.type === "plan_breaking_change") {
      yield* hub
        .publish({
          type: "post_task",
          text: followUpText(task, input.reason),
          assigneeId: task.assigneeId,
          contract: null,
        })
        .pipe(Effect.mapError(hubFailed));
      return { threadId: null, check: null };
    }
    const target = yield* resolveProject(snapshot.team.repo).pipe(Effect.mapError(projectFailed));
    const commandId = CommandId.make(
      yield* randomUUID.pipe(
        Effect.mapError(
          (cause) => new TeamHubContractCheckError({ reason: "thread_launch_failed", cause }),
        ),
      ),
    );
    const launched = yield* Effect.result(
      launch.launch({
        commandId,
        projectId: target.project.id,
        title: `Revise contract: ${contract.path}`.slice(0, 80),
        modelSelection: target.modelSelection,
        runtimeMode: target.runtimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        workspaceStrategy: { type: "root" },
        initialMessage: {
          text: revisionPrompt({ task, mode: input.mode, instructions: input.instructions }),
          attachments: [],
        },
        createdBy: "user",
        creationSource: "server",
      }),
    );
    if (Result.isFailure(launched)) {
      return yield* new TeamHubContractCheckError({
        reason: "thread_launch_failed",
        cause: launched.failure,
      });
    }
    return { threadId: launched.success.threadId, check: null };
  });

  const startAutomaticChecks = Effect.suspend(() =>
    hub.stream.pipe(
      Stream.runForEach((state) =>
        Effect.gen(function* () {
          const snapshot = state.snapshot;
          if (state.status !== "connected" || !snapshot) return;
          const keyOf = (task: TeamHubTask) =>
            `${task.id}:${task.contract?.sha}:${task.contractBaseline?.sha ?? task.contract?.base?.sha ?? ""}`;
          // Forget tasks that left the queue so the set cannot grow without bound.
          const live = new Set(
            snapshot.tasks
              .filter((task) => task.status === "suggested" && task.contract !== null)
              .map(keyOf),
          );
          const commitOf = (key: string) => key.split(":").slice(0, 2).join(":");
          const liveCommits = new Set([...live].map(commitOf));
          for (const key of attempted) if (!live.has(key)) attempted.delete(key);
          for (const key of recorded.keys()) {
            if (!liveCommits.has(commitOf(key))) recorded.delete(key);
          }
          const batchProjects = new Map<string, ProjectId>();
          for (const task of snapshot.tasks) {
            if (
              task.status !== "suggested" ||
              task.contract === null ||
              (task.authorId !== snapshot.selfId && task.assigneeId !== snapshot.selfId) ||
              isTeamHubContractCheckCurrent(task)
            )
              continue;
            const key = keyOf(task);
            if (attempted.has(key)) continue;
            attempted.add(key);
            yield* run(task.id, false, batchProjects).pipe(
              checkLock.withPermits(1),
              Effect.catch((error) => {
                // Nothing was recorded, so let a later emission try again.
                if (
                  error.reason === "hub_failed" ||
                  error.reason === "project_missing" ||
                  error.reason === "disconnected"
                ) {
                  attempted.delete(key);
                }
                return Effect.logWarning("Automatic contract check failed", {
                  taskId: task.id,
                  reason: error.reason,
                });
              }),
            );
          }
        }),
      ),
    ),
  );

  return TeamHubContractCheckService.of({ checkTask, startAutomaticChecks, resolve });
});

export const layer = Layer.effect(TeamHubContractCheckService, make);
export const automaticChecksLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* TeamHubContractCheckService;
    yield* service.startAutomaticChecks.pipe(Effect.forkScoped);
  }),
);
