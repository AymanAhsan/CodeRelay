// @effect-diagnostics nodeBuiltinImport:off - The fixture builds a real Git remote with the git CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationProjectShell,
  type TeamHubClientMessage,
  type TeamHubContractCheck,
  type TeamHubSnapshot,
  type TeamHubTask,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { stringify } from "yaml";
import * as ServerConfig from "../config.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { makeProviderRegistryLayer } from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { TeamHubContractCheckService, layer } from "./TeamHubContractCheckService.ts";
import * as TeamHubService from "./TeamHubService.ts";

const selfId = "alice";
const authorId = "bob";
const projectId = ProjectId.make("project:contract-check");
const revisionThreadId = ThreadId.make("thread:revision");
const SPEC_PATH = "api/users.yaml";

const spec = (idField: string) =>
  stringify({
    openapi: "3.0.3",
    info: { title: "Users", version: "1.0.0" },
    paths: {
      "/users/{id}": {
        get: {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: { type: "object", properties: { [idField]: { type: "string" } } },
                },
              },
            },
          },
        },
      },
    },
  });

/** A bare remote plus a working clone: `main` has the old spec, `contract/users` renames a field. */
function makeRepo() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-contract-check-"));
  const git = (cwd: string, ...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      {
        cwd,
        encoding: "utf8",
      },
    ).trim();
  const remote = NodePath.join(root, "remote.git");
  const work = NodePath.join(root, "work");
  NodeFS.mkdirSync(remote);
  git(remote, "init", "--bare", "--initial-branch=main");
  git(root, "clone", remote, work);
  const write = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(work, path)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(work, path), content);
    git(work, "add", path);
    git(work, "commit", "-m", `write ${path}`);
    return git(work, "rev-parse", "HEAD");
  };
  git(work, "checkout", "-b", "main");
  const noSpecSha = write("README.md", "# repo\n");
  const baseSha = write(SPEC_PATH, spec("userId"));
  git(work, "push", "origin", "main");
  git(work, "checkout", "-b", "contract/users");
  const breakingSha = write(SPEC_PATH, spec("id"));
  const compatibleSha = (() => {
    // A later tip: the breaking commit must still be judged on its own.
    const tip = write(SPEC_PATH, spec("userId"));
    return tip;
  })();
  git(work, "push", "origin", "contract/users");
  // A commit no branch reaches any more, as after a force push. Uploading it by sha still works
  // because the remote keeps it under a hidden ref and allows reachable-sha requests.
  git(work, "checkout", "-b", "orphan", breakingSha);
  const orphanSha = write(SPEC_PATH, spec("renamed"));
  git(work, "push", "origin", "orphan:refs/hidden/orphan");
  git(work, "checkout", "main");
  git(work, "branch", "-D", "orphan");
  git(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
  // The project's clone only knows `main`, so the contract commits must be fetched to be read.
  const reader = NodePath.join(root, "reader");
  git(root, "clone", "--single-branch", "--branch", "main", remote, reader);
  return { work: reader, orphanSha, noSpecSha, baseSha, breakingSha, compatibleSha };
}

const repo = makeRepo();

const project: OrchestrationProjectShell = {
  id: projectId,
  title: "Team repo",
  workspaceRoot: repo.work,
  repositoryIdentity: {
    canonicalKey: "github.com/example/repo",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:example/repo.git",
    },
  },
  defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

const taskWith = (overrides: Partial<TeamHubTask> = {}): TeamHubTask => ({
  id: "task",
  authorId,
  assigneeId: selfId,
  text: "Build the users API",
  status: "suggested",
  threadId: null,
  result: null,
  contract: {
    branch: "contract/users",
    path: SPEC_PATH,
    sha: repo.breakingSha,
    base: { branch: "main", sha: repo.baseSha },
  },
  contractAwaiting: "assignee",
  contractBaseline: { kind: "base_branch", branch: "main", sha: repo.baseSha },
  createdAt: 1,
  ...overrides,
});

const GitLayer = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-contract-check-config-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

function makeHarness(
  task: TeamHubTask,
  options: {
    others?: ReadonlyArray<TeamHubTask>;
    emissions?: number;
    failPublishes?: number;
    removeProjectAfterFirstPublish?: boolean;
  } = {},
) {
  const published: TeamHubClientMessage[] = [];
  let failedPublishes = 0;
  const hubDecisions: string[] = [];
  const prompts: string[] = [];
  const snapshot: TeamHubSnapshot = {
    team: { id: "team", name: "Eng", repo: "https://github.com/example/repo.git" },
    selfId,
    members: [],
    summaries: [],
    tasks: [task, ...(options.others ?? [])],
    notes: [],
    claims: [],
    contractChanges: [],
  };
  const connected = {
    url: "http://localhost:3000",
    status: "connected" as const,
    snapshot,
    error: null,
  };
  const dependencies = Layer.mergeAll(
    Layer.mock(TeamHubService.TeamHubService)({
      stream: Stream.fromIterable(Array.from({ length: options.emissions ?? 1 }, () => connected)),
      state: Effect.succeed({
        url: "http://localhost:3000",
        status: "connected" as const,
        snapshot,
        error: null,
      }),
      publish: (message) =>
        failedPublishes < (options.failPublishes ?? 0)
          ? Effect.suspend(() => {
              failedPublishes += 1;
              return Effect.fail(new TeamHubService.TeamHubError({ reason: "down", cause: null }));
            })
          : Effect.sync(() => void published.push(message)),
      decideTask: (id) => Effect.sync(() => void hubDecisions.push(id)),
    }),
    Layer.mock(ProjectService.ProjectService)({
      listShells: () =>
        Effect.sync(() =>
          options.removeProjectAfterFirstPublish && published.length > 0 ? [] : [project],
        ),
      getShell: () =>
        Effect.sync(() =>
          options.removeProjectAfterFirstPublish && published.length > 0
            ? Option.none()
            : Option.some(project),
        ),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({}),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Effect.sync(() => {
          prompts.push(input.initialMessage?.text ?? "");
          return { threadId: revisionThreadId, projection: {} as never, resumed: false };
        }),
    }),
    ServerSettings.layerTest(),
    makeProviderRegistryLayer(),
    NodeCrypto.layer,
    GitLayer,
  );
  const recorded = () =>
    published.flatMap((message) =>
      message.type === "record_contract_check" ? [message.check] : [],
    );
  return {
    layer: layer.pipe(Layer.provideMerge(dependencies)),
    published,
    hubDecisions,
    prompts,
    recorded,
  };
}

const checkOnly = (check: TeamHubContractCheck | undefined) => {
  expect(check).toBeDefined();
  return check!;
};

describe("TeamHubContractCheckService", () => {
  it.live("reads the spec at the exact pinned commits and records the breaking findings", () => {
    // The branch tip is compatible again; only the pinned commit is breaking.
    const harness = makeHarness(taskWith());
    return Effect.gen(function* () {
      const service = yield* TeamHubContractCheckService;
      const check = yield* service.checkTask("task");
      expect(check.status).toBe("breaking");
      expect(check.proposedSha).toBe(repo.breakingSha);
      expect(check.baseline).toEqual({ kind: "base_branch", branch: "main", sha: repo.baseSha });
      expect(check.findings[0]).toMatchObject({
        endpoint: "GET /users/{id}",
        field: "userId",
        suggestion: "Keep `userId` and add `id` alongside it",
      });
      expect(harness.recorded()).toEqual([check]);
      expect(harness.hubDecisions).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("passes a compatible commit even when it is the branch tip", () => {
    const harness = makeHarness(
      taskWith({
        contract: {
          branch: "contract/users",
          path: SPEC_PATH,
          sha: repo.compatibleSha,
          base: { branch: "main", sha: repo.baseSha },
        },
      }),
    );
    return Effect.gen(function* () {
      const check = yield* (yield* TeamHubContractCheckService).checkTask("task");
      expect(check.status).toBe("compatible");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("treats a baseline without the file as a new API", () => {
    const harness = makeHarness(
      taskWith({
        contractBaseline: { kind: "base_branch", branch: "main", sha: repo.noSpecSha },
      }),
    );
    return Effect.gen(function* () {
      const check = yield* (yield* TeamHubContractCheckService).checkTask("task");
      expect(check.status).toBe("new_api");
      expect(check.baseline?.sha).toBe(repo.noSpecSha);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("records unavailable, not a throw, when git cannot find the baseline commit", () => {
    const missing = "f".repeat(40);
    const harness = makeHarness(
      taskWith({ contractBaseline: { kind: "base_branch", branch: "main", sha: missing } }),
    );
    return Effect.gen(function* () {
      const check = yield* (yield* TeamHubContractCheckService).checkTask("task");
      expect(check.status).toBe("unavailable");
      expect(check.error).toContain("is not on the remote");
      expect(harness.recorded()).toHaveLength(1);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("refuses a contract path that escapes the repository", () => {
    const harness = makeHarness(
      taskWith({
        contract: {
          branch: "contract/users",
          path: "../secret.yaml",
          sha: repo.breakingSha,
          base: { branch: "main", sha: repo.baseSha },
        },
      }),
    );
    return Effect.gen(function* () {
      const check = yield* (yield* TeamHubContractCheckService).checkTask("task");
      expect(check.status).toBe("invalid");
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("returns the current recorded result without running again", () => {
    const current: TeamHubContractCheck = {
      status: "compatible",
      proposedSha: repo.breakingSha,
      baseline: { kind: "base_branch", branch: "main", sha: repo.baseSha },
      format: "openapi-yaml",
      findings: [],
      error: null,
      checkedBy: authorId,
      checkedAt: 5,
    };
    const harness = makeHarness(taskWith({ contractCheck: current }));
    return Effect.gen(function* () {
      expect(yield* (yield* TeamHubContractCheckService).checkTask("task")).toEqual(current);
      expect(harness.published).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("republishes a cached result the hub has not shown yet", () => {
    const harness = makeHarness(taskWith());
    return Effect.gen(function* () {
      const service = yield* TeamHubContractCheckService;
      const first = yield* service.checkTask("task");
      const second = yield* service.checkTask("task");
      expect(second).toEqual(first);
      expect(harness.recorded()).toEqual([first, first]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("clips long errors to what the hub accepts", () => {
    const longPath = `api/${"x".repeat(900)}.yaml`;
    const harness = makeHarness(
      taskWith({
        contract: {
          branch: "contract/users",
          path: longPath,
          sha: repo.breakingSha,
          base: { branch: "main", sha: repo.baseSha },
        },
      }),
    );
    return Effect.gen(function* () {
      const check = yield* (yield* TeamHubContractCheckService).checkTask("task");
      expect(check.status).toBe("invalid");
      expect(check.error!.length).toBeLessThanOrEqual(500);
    }).pipe(Effect.provide(harness.layer));
  });

  it.live("fetches a commit by sha when the branch no longer reaches it", () => {
    const harness = makeHarness(
      taskWith({
        contract: {
          branch: "contract/users",
          path: SPEC_PATH,
          sha: repo.orphanSha,
          base: { branch: "main", sha: repo.baseSha },
        },
      }),
    );
    return Effect.gen(function* () {
      const check = yield* (yield* TeamHubContractCheckService).checkTask("task");
      expect(check.status).toBe("breaking");
      expect(check.proposedSha).toBe(repo.orphanSha);
    }).pipe(Effect.provide(harness.layer));
  });

  describe("automatic checks", () => {
    it.live("retries on a later emission when the hub failed to record the result", () => {
      const harness = makeHarness(taskWith(), { emissions: 2, failPublishes: 1 });
      return Effect.gen(function* () {
        yield* (yield* TeamHubContractCheckService).startAutomaticChecks;
        expect(harness.recorded()).toHaveLength(1);
      }).pipe(Effect.provide(harness.layer));
    });

    const other = (id: string, overrides: Partial<TeamHubTask>) => taskWith({ id, ...overrides });

    it.live("checks only tasks this server is a party to that lack a current result", () => {
      const harness = makeHarness(taskWith({ id: "mine" }), {
        others: [
          other("not-mine", { authorId: "bob", assigneeId: "carol" }),
          other("accepted", { status: "accepted" }),
          other("no-contract", { contract: null, contractBaseline: null }),
        ],
      });
      return Effect.gen(function* () {
        yield* (yield* TeamHubContractCheckService).startAutomaticChecks;
        expect(harness.recorded()).toHaveLength(1);
        expect(harness.published).toMatchObject([
          { type: "record_contract_check", taskId: "mine" },
        ]);
      }).pipe(Effect.provide(harness.layer));
    });

    it.live("stops using a project removed between checks in the same batch", () => {
      const harness = makeHarness(taskWith({ id: "first" }), {
        others: [other("second", {})],
        removeProjectAfterFirstPublish: true,
      });
      return Effect.gen(function* () {
        yield* (yield* TeamHubContractCheckService).startAutomaticChecks;
        expect(harness.published).toMatchObject([
          { type: "record_contract_check", taskId: "first" },
        ]);
      }).pipe(Effect.provide(harness.layer));
    });

    it.live("does not run an unavailable check again for the same commits", () => {
      const harness = makeHarness(
        taskWith({
          contractBaseline: { kind: "base_branch", branch: "main", sha: "f".repeat(40) },
        }),
        { emissions: 3 },
      );
      return Effect.gen(function* () {
        yield* (yield* TeamHubContractCheckService).startAutomaticChecks;
        expect(harness.recorded().map((check) => check.status)).toEqual(["unavailable"]);
      }).pipe(Effect.provide(harness.layer));
    });
  });

  describe("resolutions", () => {
    const breakingCheck: TeamHubContractCheck = {
      status: "breaking",
      proposedSha: repo.breakingSha,
      baseline: { kind: "base_branch", branch: "main", sha: repo.baseSha },
      format: "openapi-yaml",
      findings: [
        {
          code: "response.body.scope.add",
          endpoint: "GET /users/{id}",
          field: "userId",
          location: "paths./users/{id}.get",
          change: "Response field `userId` was removed and `id` was added",
          impact: "Callers that read `userId` get undefined",
          suggestion: "Keep `userId` and add `id` alongside it",
        },
      ],
      error: null,
      checkedBy: authorId,
      checkedAt: 5,
    };

    it.live("revise starts exactly one revision thread and never accepts the task", () => {
      const harness = makeHarness(taskWith({ contractCheck: breakingCheck }));
      return Effect.gen(function* () {
        const service = yield* TeamHubContractCheckService;
        const result = yield* service.resolve({
          type: "revise",
          taskId: "task",
          proposedSha: repo.breakingSha,
          mode: "compatible",
          instructions: "Keep the old field name",
        });
        expect(result).toEqual({ threadId: revisionThreadId, check: null });
        expect(harness.prompts).toHaveLength(1);
        const prompt = harness.prompts[0]!;
        expect(prompt).toContain("Response field `userId` was removed and `id` was added");
        expect(prompt).toContain("Keep `userId` and add `id` alongside it");
        expect(prompt).toContain(repo.breakingSha);
        expect(prompt).toContain(repo.baseSha);
        expect(prompt).toContain("Keep the old field name");
        expect(prompt).toContain("team_review_contract");
        expect(harness.hubDecisions).toEqual([]);
        expect(harness.published).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    });

    it.live(
      "plan_breaking_change posts a contract-less follow-up and leaves the task blocked",
      () => {
        const harness = makeHarness(taskWith({ contractCheck: breakingCheck }));
        return Effect.gen(function* () {
          const service = yield* TeamHubContractCheckService;
          yield* service.resolve({
            type: "plan_breaking_change",
            taskId: "task",
            proposedSha: repo.breakingSha,
            reason: "We are retiring userId in v2",
          });
          expect(harness.published).toHaveLength(1);
          expect(harness.published[0]).toMatchObject({
            type: "post_task",
            assigneeId: selfId,
            contract: null,
          });
          const text = (harness.published[0] as { text: string }).text;
          expect(text).toContain("We are retiring userId in v2");
          expect(text).toContain("task");
          expect(harness.hubDecisions).toEqual([]);
          expect(harness.prompts).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      },
    );

    it.live("retry_check re-runs even when the recorded result is current", () => {
      const harness = makeHarness(taskWith({ contractCheck: breakingCheck }));
      return Effect.gen(function* () {
        const service = yield* TeamHubContractCheckService;
        const result = yield* service.resolve({ type: "retry_check", taskId: "task" });
        expect(result.threadId).toBeNull();
        expect(checkOnly(result.check ?? undefined).status).toBe("breaking");
        expect(harness.recorded()).toHaveLength(1);
        expect(harness.hubDecisions).toEqual([]);
        expect(harness.prompts).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    });

    it.live("rejects a stale proposedSha without doing anything", () => {
      const harness = makeHarness(taskWith({ contractCheck: breakingCheck }));
      return Effect.gen(function* () {
        const service = yield* TeamHubContractCheckService;
        for (const input of [
          {
            type: "revise" as const,
            taskId: "task",
            proposedSha: "9".repeat(40),
            mode: "custom" as const,
            instructions: "x",
          },
          {
            type: "plan_breaking_change" as const,
            taskId: "task",
            proposedSha: "9".repeat(40),
            reason: "x",
          },
        ]) {
          const error = yield* service.resolve(input).pipe(Effect.flip);
          expect(error.reason).toBe("stale");
        }
        expect(harness.published).toEqual([]);
        expect(harness.prompts).toEqual([]);
        expect(harness.hubDecisions).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    });
  });
});
