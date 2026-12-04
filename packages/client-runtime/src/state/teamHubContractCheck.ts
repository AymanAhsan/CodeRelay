import {
  isTeamHubContractCheckCurrent,
  teamHubContractCheckAllowsStart,
  type TeamHubContractBaseline,
  type TeamHubContractCheckFinding,
  type TeamHubContractResolutionInput,
  type TeamHubTask,
} from "@t3tools/contracts/teamHub";

export type TeamHubContractCheckOptionId =
  | "revise_compatible"
  | "plan_breaking_change"
  | "custom"
  | "request_correction"
  | "retry_check";

/** One action a teammate can take on a check result. None of them starts the task's agent. */
export interface TeamHubContractCheckOption {
  readonly id: TeamHubContractCheckOptionId;
  readonly label: string;
  readonly description: string;
  readonly recommended: boolean;
  /** What the teammate types before running the action, if anything. */
  readonly input: "none" | "reason" | "instructions";
  /** Prefilled text for `input`. Empty when the teammate must write it. */
  readonly defaultText: string;
}

export type TeamHubContractCheckState =
  | "pending"
  | "compatible"
  | "new_api"
  | "breaking"
  | "invalid"
  | "unavailable"
  | "unsupported";

export interface TeamHubContractCheckView {
  readonly state: TeamHubContractCheckState;
  /** True when this result keeps the task from being accepted or started automatically. */
  readonly blocksStart: boolean;
  readonly title: string;
  /** The validation error, checker failure, or a short explanation. */
  readonly detail: string | null;
  /** Which two specs were compared, and what the check does not cover. */
  readonly comparison: string;
  readonly findings: ReadonlyArray<TeamHubContractCheckFinding>;
  /** Recommended option first. */
  readonly options: ReadonlyArray<TeamHubContractCheckOption>;
}

const CONFORMANCE_NOTE =
  "This compares two specs. It doesn't check that the finished implementation matches the spec; a separate contract test does that.";

const GENERIC_COMPATIBLE_DIRECTION =
  "Keep every endpoint, field, and parameter existing callers rely on. Add new ones alongside instead of renaming or removing them, and make new request fields optional.";

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function describeBaseline(baseline: TeamHubContractBaseline | null | undefined): string {
  if (!baseline) return "the base branch";
  return baseline.kind === "agreed"
    ? `the last agreed contract (${shortSha(baseline.sha)})`
    : `${baseline.branch} at ${shortSha(baseline.sha)}`;
}

/** The recommended direction for a compatible revision, built from the findings' suggestions. */
export function teamHubCompatibleRevisionDirection(
  findings: ReadonlyArray<TeamHubContractCheckFinding>,
): string {
  const suggestions = [
    ...new Set(findings.flatMap((finding) => (finding.suggestion ? [finding.suggestion] : []))),
  ];
  return suggestions.length === 0 ? GENERIC_COMPATIBLE_DIRECTION : suggestions.join("\n");
}

const retryOption = (label: string): TeamHubContractCheckOption => ({
  id: "retry_check",
  label,
  description: "Run the compatibility check again for the same commits.",
  recommended: true,
  input: "none",
  defaultText: "",
});

/**
 * What the handoff review shows for a contract task's compatibility check, or null when the task
 * has no contract. A result for older commits counts as pending: it never unblocks a revision.
 */
export function teamHubContractCheckView(task: TeamHubTask): TeamHubContractCheckView | null {
  const contract = task.contract;
  if (contract === null) return null;
  const current = isTeamHubContractCheckCurrent(task);
  const check = current ? (task.contractCheck ?? null) : null;
  const baseline = check?.baseline ?? task.contractBaseline ?? null;
  const comparison = `Compares ${contract.path} at ${shortSha(contract.sha)} with ${describeBaseline(baseline)}. ${CONFORMANCE_NOTE}`;
  const blocksStart = !teamHubContractCheckAllowsStart(task);
  const base = { blocksStart, comparison, findings: check?.findings ?? [] };

  if (check === null) {
    return {
      ...base,
      state: "pending",
      title: "Checking API compatibility…",
      detail: "The check runs on a teammate's environment that has the repository.",
      options: [retryOption("Run check now")],
    };
  }
  switch (check.status) {
    case "compatible":
      return {
        ...base,
        state: "compatible",
        title: `Compatible with ${describeBaseline(check.baseline)}`,
        detail: null,
        options: [],
      };
    case "new_api":
      return {
        ...base,
        state: "new_api",
        title: "New API · no prior spec to compare",
        detail: "The proposed spec is valid.",
        options: [],
      };
    case "unsupported":
      return {
        ...base,
        state: "unsupported",
        title: "Compatibility check unavailable",
        detail: "Only OpenAPI YAML and JSON specs are checked. Review this contract as usual.",
        options: [],
      };
    case "invalid":
      return {
        ...base,
        state: "invalid",
        title: "The spec is not valid",
        detail: check.error,
        options: [
          {
            id: "request_correction",
            label: "Request a correction",
            description: "Ask the contract owner's agent to fix the spec and push a revision.",
            recommended: true,
            input: "instructions",
            defaultText: `Fix the spec so it validates as OpenAPI.${check.error ? ` Validation error: ${check.error}` : ""}`,
          },
        ],
      };
    case "unavailable":
      return {
        ...base,
        state: "unavailable",
        title: "Couldn't run the compatibility check",
        detail: check.error,
        options: [retryOption("Retry check")],
      };
    case "breaking": {
      const direction = teamHubCompatibleRevisionDirection(check.findings);
      const tailored = check.findings.find((finding) => finding.suggestion)?.suggestion;
      return {
        ...base,
        state: "breaking",
        title: `Breaking change against ${describeBaseline(check.baseline)}`,
        detail: null,
        options: [
          {
            id: "revise_compatible",
            label: "Propose a compatible revision",
            description: tailored
              ? `${tailored} The contract owner's agent checks the affected code and callers, then pushes a revised spec.`
              : "The contract owner's agent checks the affected code and callers, then pushes a revised spec that keeps existing callers working.",
            recommended: true,
            input: "instructions",
            defaultText: direction,
          },
          {
            id: "plan_breaking_change",
            label: "Plan an intentional breaking change",
            description:
              "Opens a follow-up task to plan a versioned API or a coordinated migration. This handoff stays blocked meanwhile.",
            recommended: false,
            input: "reason",
            defaultText: "",
          },
          {
            id: "custom",
            label: "Give custom instructions",
            description: "Tell the contract owner's agent how to resolve the mismatch.",
            recommended: false,
            input: "instructions",
            defaultText: "",
          },
        ],
      };
    }
  }
}

/** The request for a chosen option, or null when the text it needs is empty. */
export function teamHubContractResolutionInput(
  task: TeamHubTask,
  optionId: TeamHubContractCheckOptionId,
  text: string,
): TeamHubContractResolutionInput | null {
  const contract = task.contract;
  if (contract === null) return null;
  const trimmed = text.trim();
  switch (optionId) {
    case "retry_check":
      return { type: "retry_check", taskId: task.id };
    case "plan_breaking_change":
      return trimmed
        ? {
            type: "plan_breaking_change",
            taskId: task.id,
            proposedSha: contract.sha,
            reason: trimmed,
          }
        : null;
    case "revise_compatible":
    case "custom":
    case "request_correction":
      return trimmed
        ? {
            type: "revise",
            taskId: task.id,
            proposedSha: contract.sha,
            mode:
              optionId === "revise_compatible"
                ? "compatible"
                : optionId === "custom"
                  ? "custom"
                  : "correction",
            instructions: trimmed,
          }
        : null;
  }
}
