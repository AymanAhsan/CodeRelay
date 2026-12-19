import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as TeamHubContractCheckService from "../../../teamHub/TeamHubContractCheckService.ts";
import * as TeamHubDelegationService from "../../../teamHub/TeamHubDelegationService.ts";
import * as TeamHubService from "../../../teamHub/TeamHubService.ts";
import { readCaller, readMutationCaller, unavailable } from "../../threadAccess.ts";
import { TeamHubToolkit } from "./tools.ts";

/** Notes stay short; tasks can carry a whole prompt, so the tool schema allows the task limit. */
const NOTE_TEXT_MAX_LENGTH = 256;

const snapshot = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const hub = yield* TeamHubService.TeamHubService;
    const state = yield* hub.state;
    if (!state.snapshot) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message: state.error ?? "This environment is not connected to a team hub.",
      });
    }
    const projects = yield* ProjectService.ProjectService;
    const project = yield* projects
      .getShell(projectId, { resolveRepositoryIdentity: true })
      .pipe(Effect.mapError(unavailable));
    if (Option.isSome(project) && project.value.repositoryIdentity === null) {
      return yield* new OrchestratorMcpFailure({
        code: "provider_unavailable",
        message:
          "The calling project's Git repository identity could not be resolved. Check that Git can read the repository and its remote.",
      });
    }
    if (
      Option.isNone(project) ||
      project.value.repositoryIdentity?.canonicalKey !==
        normalizeGitRemoteUrl(state.snapshot.team.repo)
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "The calling project does not match the team repository.",
      });
    }
    return {
      snapshot: state.snapshot,
      resolvedRepository: {
        workspaceRoot: project.value.workspaceRoot,
        repoCanonicalKey: project.value.repositoryIdentity.canonicalKey,
      },
    };
  });

export const TeamHubHandlersLive = TeamHubToolkit.toLayer({
  team_inbox: () =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      const { snapshot: current } = yield* snapshot(caller.projectId);
      const isAdmin = current.members.some(
        (member) => member.id === current.selfId && member.role === "admin",
      );
      return {
        members: current.members,
        summaries: current.summaries,
        notes: current.notes,
        tasks: current.tasks.filter(
          (task) =>
            task.authorId === current.selfId ||
            task.assigneeId === current.selfId ||
            (task.status === "suggested" && (task.assigneeId === null || isAdmin)),
        ),
      };
    }),
  team_post: ({ text, kind, assigneeId, contract }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      const { resolvedRepository } = yield* snapshot(caller.projectId);
      if (kind === "note") {
        if (contract !== undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A contract can only be attached to a task.",
          });
        }
        if (text.length > NOTE_TEXT_MAX_LENGTH) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `A note is limited to ${NOTE_TEXT_MAX_LENGTH} characters. Post longer text as a task.`,
          });
        }
        const hub = yield* TeamHubService.TeamHubService;
        yield* hub.publish({ type: "post_note", text }).pipe(Effect.mapError(unavailable));
        return { posted: true, assigneeId: null };
      }
      const delegation = yield* TeamHubDelegationService.TeamHubDelegationService;
      const posted = yield* delegation
        .postTask({
          projectId: caller.projectId,
          text,
          assigneeId: assigneeId ?? null,
          contract: contract ?? null,
          resolvedRepository,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: error.reason === "hub_failed" ? "orchestration_error" : "invalid_request",
                message: error.message,
              }),
          ),
        );
      return { posted: true, assigneeId: posted.assigneeId };
    }),
  team_review_contract: ({ taskId, decision, sha }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      const { resolvedRepository } = yield* snapshot(caller.projectId);
      const delegation = yield* TeamHubDelegationService.TeamHubDelegationService;
      yield* delegation
        .reviewContract({ projectId: caller.projectId, taskId, decision, sha, resolvedRepository })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: error.reason === "hub_failed" ? "orchestration_error" : "invalid_request",
                message: error.message,
              }),
          ),
        );
      return { sent: true };
    }),
  team_check_contract: ({ taskId }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      yield* snapshot(caller.projectId);
      const checks = yield* TeamHubContractCheckService.TeamHubContractCheckService;
      const check = yield* checks.checkTask(taskId).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: error.reason === "hub_failed" ? "orchestration_error" : "invalid_request",
              message: error.message,
            }),
        ),
      );
      return {
        status: check.status,
        findings: check.findings,
        error: check.error,
        note: "This compared the proposed spec with the baseline spec. It does not verify that code matches the spec; add a contract test for that.",
      };
    }),
  team_set_domains: ({ domains }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      const hub = yield* TeamHubService.TeamHubService;
      yield* snapshot(caller.projectId);
      yield* hub.publish({ type: "set_domains", domains }).pipe(Effect.mapError(unavailable));
      return { sent: true };
    }),
  team_complete_task: ({ taskId, result }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      const delegation = yield* TeamHubDelegationService.TeamHubDelegationService;
      yield* delegation
        .completeTask({ projectId: caller.projectId, threadId: caller.id, taskId, result })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
      return { sent: true };
    }),
  team_reopen_task: ({ taskId }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      const delegation = yield* TeamHubDelegationService.TeamHubDelegationService;
      yield* delegation
        .reopenTask({ projectId: caller.projectId, taskId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        );
      return { sent: true };
    }),
  team_reassign_task: ({ taskId, assigneeId }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      const hub = yield* TeamHubService.TeamHubService;
      yield* snapshot(caller.projectId);
      yield* hub
        .publish({ type: "reassign_task", taskId, assigneeId })
        .pipe(Effect.mapError(unavailable));
      return { sent: true };
    }),
  claim_files: ({ paths, action }) =>
    Effect.gen(function* () {
      const { caller } = yield* readMutationCaller();
      const hub = yield* TeamHubService.TeamHubService;
      yield* snapshot(caller.projectId);
      yield* hub
        .publish({
          type: action === "claim" ? "claim_files" : "release_files",
          paths,
        })
        .pipe(Effect.mapError(unavailable));
      return { sent: true };
    }),
  list_contract_changes: () =>
    Effect.gen(function* () {
      const { caller } = yield* readCaller();
      return { changes: (yield* snapshot(caller.projectId)).snapshot.contractChanges };
    }),
});
