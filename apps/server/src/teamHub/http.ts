import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";
import {
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as TeamHubContractCheckService from "./TeamHubContractCheckService.ts";
import * as TeamHubDocker from "./TeamHubDocker.ts";
import * as TeamHubNetwork from "./TeamHubNetwork.ts";
import * as TeamHubService from "./TeamHubService.ts";
import * as TeamHubTaskDecisionService from "./TeamHubTaskDecisionService.ts";

export const teamHubHttpApiLayer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "teamHub",
  Effect.fnUntraced(function* (handlers) {
    const hub = yield* TeamHubService.TeamHubService;
    const network = yield* TeamHubNetwork.TeamHubNetwork;
    const docker = yield* TeamHubDocker.TeamHubDocker;
    const contractChecks = yield* TeamHubContractCheckService.TeamHubContractCheckService;
    const taskDecisions = yield* TeamHubTaskDecisionService.TeamHubTaskDecisionService;
    const state = hub.state;
    return handlers
      .handle(
        "state",
        Effect.fn("teamHub.state")(function* () {
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* state;
        }),
      )
      .handle(
        "join",
        Effect.fn("teamHub.join")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .join(payload)
            .pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
          return yield* state;
        }),
      )
      .handle(
        "createLocalTeam",
        Effect.fn("teamHub.createLocalTeam")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .createLocalTeam(payload)
            .pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
          return yield* state;
        }),
      )
      .handle(
        "bootstrap",
        Effect.fn("teamHub.bootstrap")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .bootstrap(payload)
            .pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
          return yield* state;
        }),
      )
      .handle(
        "retryBootstrap",
        Effect.fn("teamHub.retryBootstrap")(function* () {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub.retryBootstrap.pipe(
            Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")),
          );
          return yield* state;
        }),
      )
      .handle(
        "leave",
        Effect.fn("teamHub.leave")(function* () {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub.leave.pipe(
            Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
          );
          return yield* state;
        }),
      )
      .handle(
        "deleteTeam",
        Effect.fn("teamHub.deleteTeam")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .deleteTeam(payload.teamId)
            .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
          return yield* state;
        }),
      )
      .handle(
        "publish",
        Effect.fn("teamHub.publish")(function* ({ payload }) {
          yield* requireEnvironmentScope(
            payload.type === "set_auto_accept"
              ? AuthAccessWriteScope
              : AuthOrchestrationOperateScope,
          );
          yield* hub
            .publish(payload)
            .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
          return yield* state;
        }),
      )
      .handle(
        "invite",
        Effect.fn("teamHub.invite")(function* () {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* hub.createInvite.pipe(
            Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
          );
        }),
      )
      .handle(
        "invites",
        Effect.fn("teamHub.invites")(function* () {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* hub.listInvites.pipe(
            Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
          );
        }),
      )
      .handle(
        "revokeInvite",
        Effect.fn("teamHub.revokeInvite")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .revokeInvite(payload.inviteId)
            .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
          return yield* state;
        }),
      )
      .handle(
        "updateRepo",
        Effect.fn("teamHub.updateRepo")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .updateRepo(payload.repo, payload.baseBranch)
            .pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
          return yield* state;
        }),
      )
      .handle(
        "updateAdvertisedUrl",
        Effect.fn("teamHub.updateAdvertisedUrl")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .updateAdvertisedUrl(payload.url)
            .pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
          return yield* state;
        }),
      )
      .handle(
        "removeMember",
        Effect.fn("teamHub.removeMember")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          yield* hub
            .removeMember(payload.memberId)
            .pipe(Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)));
          return yield* state;
        }),
      )
      .handle(
        "decideTask",
        Effect.fn("teamHub.decideTask")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* taskDecisions.decideTask(payload.taskId, payload.decision).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (cause.reason === "project_missing") {
                  return yield* failEnvironmentInvalidRequest("team_hub_project_missing");
                }
                if (cause.reason === "contract_check_blocked") {
                  return yield* failEnvironmentInvalidRequest("team_hub_contract_check_blocked");
                }
                if (
                  cause.reason === "disconnected" ||
                  cause.reason === "contract_pending" ||
                  cause.reason === "task_unavailable"
                ) {
                  return yield* failEnvironmentInvalidRequest("invalid_command");
                }
                return yield* failEnvironmentInternal("internal_error", cause);
              }),
            ),
          );
        }),
      )
      .handle(
        "resolveContractCheck",
        Effect.fn("teamHub.resolveContractCheck")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* contractChecks.resolve(payload).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (cause.reason === "project_missing") {
                  return yield* failEnvironmentInvalidRequest("team_hub_project_missing");
                }
                if (cause.reason === "stale") {
                  return yield* failEnvironmentInvalidRequest("team_hub_contract_check_stale");
                }
                if (
                  cause.reason === "task_unavailable" ||
                  cause.reason === "provider_unavailable" ||
                  cause.reason === "thread_launch_failed" ||
                  cause.reason === "disconnected"
                ) {
                  return yield* failEnvironmentInvalidRequest("invalid_command");
                }
                return yield* failEnvironmentInternal("internal_error", cause);
              }),
            ),
          );
        }),
      )
      .handle(
        "networkState",
        Effect.fn("teamHub.networkState")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* network.state(payload);
        }),
      )
      .handle(
        "exposeHub",
        Effect.fn("teamHub.exposeHub")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* network.expose(payload);
        }),
      )
      .handle(
        "unexposeHub",
        Effect.fn("teamHub.unexposeHub")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* network.unexpose(payload);
        }),
      )
      .handle(
        "startHub",
        Effect.fn("teamHub.startHub")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* docker.start(payload);
        }),
      )
      .handle(
        "setupLink",
        Effect.fn("teamHub.setupLink")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* docker.setupLink(payload);
        }),
      )
      .handle(
        "restartHub",
        Effect.fn("teamHub.restartHub")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* docker.restart(payload);
        }),
      )
      .handle(
        "checkHub",
        Effect.fn("teamHub.checkHub")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* network
            .check(payload.url)
            .pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
        }),
      );
  }),
);
