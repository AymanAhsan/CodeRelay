import type {
  TeamHubContractCheck,
  TeamHubContractCheckFinding,
  TeamHubTask,
} from "@t3tools/contracts/teamHub";
import { describe, expect, it } from "vite-plus/test";

import {
  teamHubContractCheckView,
  teamHubContractResolutionInput,
} from "./teamHubContractCheck.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const BASE_SHA = "c".repeat(40);

const finding: TeamHubContractCheckFinding = {
  code: "response.body.scope.add",
  endpoint: "GET /users/{id}",
  field: "userId",
  location: "paths./users/{id}.get.responses.200.content.application/json.schema",
  change: "Response field `userId` was removed and `id` was added",
  impact: "Callers that read `userId` get undefined",
  suggestion: "Keep `userId` and add `id` alongside it",
};

const check = (overrides: Partial<TeamHubContractCheck> = {}): TeamHubContractCheck =>
  ({
    status: "compatible",
    proposedSha: SHA_A,
    baseline: { kind: "base_branch", branch: "main", sha: BASE_SHA },
    format: "openapi",
    findings: [],
    error: null,
    checkedBy: "member-1",
    checkedAt: 1,
    ...overrides,
  }) as TeamHubContractCheck;

const task = (
  contractCheck: TeamHubContractCheck | null | undefined,
  contractSha = SHA_A,
): TeamHubTask =>
  ({
    id: "task-1",
    authorId: "a",
    assigneeId: "b",
    text: "Build it",
    status: "suggested",
    threadId: null,
    result: null,
    contract: { branch: "feature", path: "api/openapi.yaml", sha: contractSha },
    contractAwaiting: null,
    contractBaseline: { kind: "base_branch", branch: "main", sha: BASE_SHA },
    contractCheck,
    createdAt: 1,
  }) as TeamHubTask;

describe("teamHubContractCheckView", () => {
  it("is null for a task without a contract", () => {
    expect(teamHubContractCheckView({ ...task(null), contract: null })).toBeNull();
  });

  it.each([
    ["compatible", false, "compatible"],
    ["new_api", false, "new_api"],
    ["unsupported", false, "unsupported"],
    ["breaking", true, "breaking"],
    ["invalid", true, "invalid"],
    ["unavailable", true, "unavailable"],
  ] as const)("maps %s", (status, blocksStart, state) => {
    const view = teamHubContractCheckView(task(check({ status, error: "boom" })));
    expect(view?.state).toBe(state);
    expect(view?.blocksStart).toBe(blocksStart);
    expect(view?.comparison).toContain("This compares two specs");
  });

  it("shows New API without options", () => {
    const view = teamHubContractCheckView(task(check({ status: "new_api" })));
    expect(view?.title).toBe("New API · no prior spec to compare");
    expect(view?.options).toEqual([]);
  });

  it("treats a result for an older commit as pending and blocking", () => {
    const view = teamHubContractCheckView(task(check({ proposedSha: SHA_A }), SHA_B));
    expect(view?.state).toBe("pending");
    expect(view?.blocksStart).toBe(true);
    expect(view?.findings).toEqual([]);
    expect(view?.options.map((option) => option.id)).toEqual(["retry_check"]);
  });

  it("treats a missing result as pending and blocking", () => {
    const view = teamHubContractCheckView(task(undefined));
    expect(view?.state).toBe("pending");
    expect(view?.blocksStart).toBe(true);
  });

  it("recommends a tailored compatible revision first for breaking changes", () => {
    const view = teamHubContractCheckView(task(check({ status: "breaking", findings: [finding] })));
    expect(view?.findings).toEqual([finding]);
    expect(view?.options.map((option) => option.id)).toEqual([
      "revise_compatible",
      "plan_breaking_change",
      "custom",
    ]);
    expect(view?.options.map((option) => option.recommended)).toEqual([true, false, false]);
    const [recommended, plan] = view?.options ?? [];
    expect(recommended?.defaultText).toContain("Keep `userId` and add `id` alongside it");
    expect(recommended?.input).toBe("instructions");
    expect(plan?.input).toBe("reason");
    expect(plan?.defaultText).toBe("");
  });

  it("offers a correction for an invalid spec", () => {
    const view = teamHubContractCheckView(
      task(check({ status: "invalid", error: "Unable to parse" })),
    );
    expect(view?.detail).toBe("Unable to parse");
    expect(view?.options.map((option) => option.label)).toEqual(["Request a correction"]);
    expect(view?.options[0]?.defaultText).toContain("Unable to parse");
  });

  it("offers a retry when the check was unavailable", () => {
    const view = teamHubContractCheckView(
      task(check({ status: "unavailable", error: "git fetch failed" })),
    );
    expect(view?.detail).toBe("git fetch failed");
    expect(view?.options.map((option) => option.label)).toEqual(["Retry check"]);
  });
});

describe("teamHubContractResolutionInput", () => {
  const current = task(check({ status: "breaking", findings: [finding] }));

  it("maps revisions with the current contract sha", () => {
    expect(teamHubContractResolutionInput(current, "revise_compatible", "  keep id  ")).toEqual({
      type: "revise",
      taskId: "task-1",
      proposedSha: SHA_A,
      mode: "compatible",
      instructions: "keep id",
    });
    expect(teamHubContractResolutionInput(current, "custom", "do x")).toMatchObject({
      mode: "custom",
    });
    expect(teamHubContractResolutionInput(current, "request_correction", "fix")).toMatchObject({
      mode: "correction",
    });
  });

  it("maps a breaking change plan and requires a reason", () => {
    expect(teamHubContractResolutionInput(current, "plan_breaking_change", "v2 launch")).toEqual({
      type: "plan_breaking_change",
      taskId: "task-1",
      proposedSha: SHA_A,
      reason: "v2 launch",
    });
    expect(teamHubContractResolutionInput(current, "plan_breaking_change", "   ")).toBeNull();
  });

  it("returns null for empty instructions and ignores text for retry", () => {
    expect(teamHubContractResolutionInput(current, "revise_compatible", "")).toBeNull();
    expect(teamHubContractResolutionInput(current, "retry_check", "")).toEqual({
      type: "retry_check",
      taskId: "task-1",
    });
  });

  it("returns null without a contract", () => {
    expect(
      teamHubContractResolutionInput({ ...current, contract: null }, "retry_check", ""),
    ).toBeNull();
  });
});
