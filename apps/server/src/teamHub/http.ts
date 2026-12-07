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

const DECIDE_TASK_INVALID_REASONS: Record<
  string,
  "team_hub_project_missing" | "team_hub_contract_check_blocked" | "invalid_command"
> = {
  project_missing: "team_hub_project_missing",
  contract_check_blocked: "team_hub_contract_check_blocked",
  disconnected: "invalid_command",
  contract_pending: "invalid_command",
  task_unavailable: "invalid_command",
};

const RESOLVE_CHECK_INVALID_REASONS: Record<
  string,
  "team_hub_project_missing" | "team_hub_contract_check_stale" | "invalid_command"
> = {
  project_missing: "team_hub_project_missing",
  stale: "team_hub_contract_check_stale",
  task_unavailable: "invalid_command",
  provider_unavailable: "invalid_command",
  thread_launch_failed: "invalid_command",
  disconnected: "invalid_command",
};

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

    const runInvalid = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        yield* requireEnvironmentScope(AuthAccessWriteScope);
        yield* effect.pipe(Effect.catch(() => failEnvironmentInvalidRequest("invalid_command")));
        return yield* state;
      });

    const runInternal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        yield* requireEnvironmentScope(AuthAccessWriteScope);
        yield* effect.pipe(
          Effect.catch((cause) => failEnvironmentInternal("internal_error", cause)),
        );
        return yield* state;
      });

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
        Effect.fn("teamHub.join")(({ payload }) => runInvalid(hub.join(payload))),
      )
      .handle(
        "createLocalTeam",
        Effect.fn("teamHub.createLocalTeam")(({ payload }) =>
          runInvalid(hub.createLocalTeam(payload)),
        ),
      )
      .handle(
        "bootstrap",
        Effect.fn("teamHub.bootstrap")(({ payload }) => runInvalid(hub.bootstrap(payload))),
      )
      .handle(
        "retryBootstrap",
        Effect.fn("teamHub.retryBootstrap")(() => runInvalid(hub.retryBootstrap)),
      )
      .handle(
        "leave",
        Effect.fn("teamHub.leave")(() => runInternal(hub.leave)),
      )
      .handle(
        "deleteTeam",
        Effect.fn("teamHub.deleteTeam")(({ payload }) =>
          runInternal(hub.deleteTeam(payload.teamId)),
        ),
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
        Effect.fn("teamHub.revokeInvite")(({ payload }) =>
          runInternal(hub.revokeInvite(payload.inviteId)),
        ),
      )
      .handle(
        "updateRepo",
        Effect.fn("teamHub.updateRepo")(({ payload }) =>
          runInvalid(hub.updateRepo(payload.repo, payload.baseBranch)),
        ),
      )
      .handle(
        "updateAdvertisedUrl",
        Effect.fn("teamHub.updateAdvertisedUrl")(({ payload }) =>
          runInvalid(hub.updateAdvertisedUrl(payload.url)),
        ),
      )
      .handle(
        "removeMember",
        Effect.fn("teamHub.removeMember")(({ payload }) =>
          runInternal(hub.removeMember(payload.memberId)),
        ),
      )
      .handle(
        "decideTask",
        Effect.fn("teamHub.decideTask")(function* ({ payload }) {
          yield* requireEnvironmentScope(AuthAccessWriteScope);
          return yield* taskDecisions.decideTask(payload.taskId, payload.decision).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                const invalid = DECIDE_TASK_INVALID_REASONS[cause.reason];
                return invalid !== undefined
                  ? yield* failEnvironmentInvalidRequest(invalid)
                  : yield* failEnvironmentInternal("internal_error", cause);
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
                const invalid = RESOLVE_CHECK_INVALID_REASONS[cause.reason];
                return invalid !== undefined
                  ? yield* failEnvironmentInvalidRequest(invalid)
                  : yield* failEnvironmentInternal("internal_error", cause);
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
