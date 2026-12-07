import {
  DEFAULT_MODEL_BY_PROVIDER,
  isProviderAvailable,
  type ModelSelection,
  type ProjectId,
} from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ProjectService from "../project/ProjectService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/Services/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

export class TeamProjectError extends Schema.TaggedError<TeamProjectError>()("TeamProjectError", {
  reason: Schema.Literals(["project_missing", "project_lookup_failed", "provider_unavailable"]),
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * `find` locates the local project for the team repo (the most recently used one when several
 * match). `resolve` also picks the model and runtime mode a team thread should launch with.
 */
export const makeTeamProjectResolver = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

  const find = Effect.fn("teamProject.find")(function* (
    teamRepo: string,
    preferredProjectId?: ProjectId,
  ) {
    const canonicalKey = normalizeGitRemoteUrl(teamRepo);
    if (preferredProjectId !== undefined) {
      const preferred = yield* projects
        .getShell(preferredProjectId, { resolveRepositoryIdentity: true })
        .pipe(Effect.orElseSucceed(Option.none));
      if (
        Option.isSome(preferred) &&
        preferred.value.repositoryIdentity?.canonicalKey === canonicalKey
      ) {
        return preferred.value;
      }
    }

    // Listed shells carry only cached identities; await the missing ones so a fresh clone matches.
    const shells = yield* projects.listShells().pipe(
      Effect.flatMap((listed) =>
        Effect.forEach(
          listed,
          (shell) =>
            shell.repositoryIdentity
              ? Effect.succeed(shell)
              : projects
                  .getShell(shell.id, { resolveRepositoryIdentity: true })
                  .pipe(Effect.map(Option.getOrElse(() => shell))),
          { concurrency: 4 },
        ),
      ),
      Effect.mapError((cause) => new TeamProjectError({ reason: "project_lookup_failed", cause })),
    );
    const matches = shells.filter(
      (project) => project.repositoryIdentity?.canonicalKey === canonicalKey,
    );
    if (matches.length === 0) {
      return yield* new TeamProjectError({ reason: "project_missing" });
    }
    let project = matches[0]!;
    if (matches.length > 1) {
      const threadSnapshot = yield* threads
        .getShellSnapshot()
        .pipe(
          Effect.mapError(
            (cause) => new TeamProjectError({ reason: "project_lookup_failed", cause }),
          ),
        );
      const lastThreadUse = new Map<string, number>();
      for (const thread of threadSnapshot.threads) {
        const usedAt = DateTime.toEpochMillis(thread.updatedAt);
        lastThreadUse.set(
          thread.projectId,
          Math.max(lastThreadUse.get(thread.projectId) ?? 0, usedAt),
        );
      }
      const lastUsedAt = (candidate: (typeof matches)[number]) =>
        lastThreadUse.get(candidate.id) ?? Date.parse(candidate.updatedAt);
      project = matches.toSorted(
        (left, right) => lastUsedAt(right) - lastUsedAt(left) || left.id.localeCompare(right.id),
      )[0]!;
    }

    return project;
  });

  const resolve = Effect.fn("teamProject.resolve")(function* (teamRepo: string) {
    const project = yield* find(teamRepo);
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new TeamProjectError({ reason: "project_lookup_failed", cause })),
    );
    const resolved = resolveProjectSettings(currentSettings, project.id, project).settings;
    let modelSelection: ModelSelection | null = resolved.defaultModelSelection;
    if (modelSelection === null) {
      const providers = yield* providerRegistry.getProviders;
      const provider = providers.find(
        (candidate) =>
          candidate.enabled &&
          candidate.installed &&
          candidate.status !== "error" &&
          candidate.status !== "disabled" &&
          candidate.auth.status !== "unauthenticated" &&
          isProviderAvailable(candidate),
      );
      const model =
        provider &&
        (provider.models.find((candidate) => candidate.isDefault && !candidate.isCustom)?.slug ??
          provider.models.find((candidate) => !candidate.isCustom)?.slug ??
          provider.models[0]?.slug ??
          DEFAULT_MODEL_BY_PROVIDER[provider.driver]);
      if (!provider || !model) {
        return yield* new TeamProjectError({ reason: "provider_unavailable" });
      }
      modelSelection = { instanceId: provider.instanceId, model };
    }
    return { project, runtimeMode: resolved.defaultRuntimeMode, modelSelection };
  });

  return { find, resolve };
});
