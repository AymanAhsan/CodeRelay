import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  teamHubActionErrorMessage,
  teamHubContractCheckView,
  teamHubContractResolutionInput,
  type TeamHubContractCheckOptionId,
  type TeamHubContractCheckState,
  type TeamHubContractCheckView,
} from "@t3tools/client-runtime/state/team-hub";
import type { ThreadId } from "@t3tools/contracts";
import type { TeamHubTask } from "@t3tools/contracts/teamHub";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/unstable/reactivity";
import { useId, useMemo, useState } from "react";

import { teamHubActionCommand } from "~/state/teamHub";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Label } from "../ui/label";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";

const BADGE_VARIANT = {
  compatible: "success",
  new_api: "success",
  unsupported: "warning",
  pending: "warning",
  breaking: "error",
  invalid: "error",
  unavailable: "error",
} as const satisfies Record<TeamHubContractCheckState, "success" | "warning" | "error">;

type Outcome =
  | { readonly kind: "success"; readonly message: string; readonly threadId: ThreadId | null }
  | { readonly kind: "error"; readonly message: string };

/**
 * The API compatibility result for a contract task, with the actions a teammate can take on it.
 * Callers key it by the contract sha so a revision resets the form.
 */
export function ContractCheckReview({
  prepared,
  task,
  view: providedView,
  disabled = false,
}: {
  prepared: PreparedConnection;
  task: TeamHubTask;
  view?: TeamHubContractCheckView | null;
  disabled?: boolean;
}) {
  const view = useMemo(
    () => (providedView !== undefined ? providedView : teamHubContractCheckView(task)),
    [providedView, task],
  );
  const command = useAtomCommand(teamHubActionCommand, { reportFailure: false });
  const navigate = useNavigate();
  const [optionId, setOptionId] = useState<TeamHubContractCheckOptionId | null>(null);
  const [texts, setTexts] = useState<Partial<Record<TeamHubContractCheckOptionId, string>>>({});
  const textId = useId();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  if (view === null) return null;
  const selected = view.options.find((option) => option.id === optionId) ?? view.options[0] ?? null;
  const text = selected === null ? "" : (texts[selected.id] ?? selected.defaultText);
  const input = selected === null ? null : teamHubContractResolutionInput(task, selected.id, text);
  const requiresReason = selected?.input === "reason";

  const run = async () => {
    if (input === null) return;
    setBusy(true);
    setOutcome(null);
    const result = await command({ prepared, action: { type: "resolveContractCheck", input } });
    setBusy(false);
    if (!AsyncResult.isSuccess(result)) {
      setOutcome({
        kind: "error",
        message: teamHubActionErrorMessage(squashAtomCommandFailure(result)),
      });
      return;
    }
    const threadId = "threadId" in result.value ? result.value.threadId : null;
    setOutcome({
      kind: "success",
      threadId,
      message:
        input.type === "revise"
          ? "The contract owner's agent is revising the spec."
          : input.type === "plan_breaking_change"
            ? "A follow-up task to plan the breaking change was created."
            : "Check requested.",
    });
  };

  return (
    <div className="mt-2 space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Badge size="sm" variant={BADGE_VARIANT[view.state]}>
          {view.title}
        </Badge>
      </div>
      <p className="text-muted-foreground">{view.comparison}</p>
      {view.detail ? <p className="break-words whitespace-pre-wrap">{view.detail}</p> : null}
      {view.findings.length > 0 ? (
        <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-4">
          {view.findings.map((finding) => (
            // Two distinct findings always differ in where or what changed.
            <li key={`${finding.code}|${finding.location}|${finding.field}|${finding.change}`}>
              {finding.endpoint || finding.field ? (
                <span className="font-mono">
                  {[finding.endpoint, finding.field].filter(Boolean).join(" · ")}
                </span>
              ) : null}
              <span className="block">{finding.change}</span>
              <span className="block text-muted-foreground">Impact: {finding.impact}</span>
              {finding.suggestion ? (
                <span className="block text-muted-foreground">
                  Suggestion: {finding.suggestion}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {selected !== null ? (
        <div className="space-y-2">
          {view.options.length > 1 ? (
            <RadioGroup
              aria-label="Resolution"
              value={selected.id}
              onValueChange={(value) => {
                setOptionId(view.options.find((option) => option.id === value)?.id ?? null);
                setOutcome(null);
              }}
            >
              {view.options.map((option) => (
                <Label key={option.id} className="items-start">
                  <Radio value={option.id} disabled={busy || disabled} />
                  <span className="space-y-0.5">
                    <span className="block">
                      {option.label}
                      {option.recommended ? " · Recommended" : ""}
                    </span>
                    <span className="block font-normal text-muted-foreground">
                      {option.description}
                    </span>
                  </span>
                </Label>
              ))}
            </RadioGroup>
          ) : (
            <p className="text-muted-foreground">{selected.description}</p>
          )}
          {selected.input !== "none" ? (
            <Label htmlFor={`${textId}-text`}>
              {requiresReason ? "Why is this breaking change intentional?" : "Instructions"}
            </Label>
          ) : null}
          {selected.input !== "none" ? (
            <Textarea
              id={`${textId}-text`}
              aria-invalid={requiresReason && input === null}
              aria-describedby={requiresReason && input === null ? `${textId}-hint` : undefined}
              required={requiresReason}
              rows={3}
              value={text}
              disabled={busy || disabled}
              onChange={(event) => {
                const value = event.target.value;
                setTexts((current) => ({ ...current, [selected.id]: value }));
              }}
            />
          ) : null}
          {requiresReason && input === null ? (
            <p id={`${textId}-hint`} className="text-muted-foreground">
              A reason is required.
            </p>
          ) : null}
          <Button
            size="xs"
            variant="outline"
            disabled={
              busy ||
              disabled ||
              input === null ||
              (outcome?.kind === "success" && input.type !== "retry_check")
            }
            onClick={() => void run()}
          >
            {selected.label}
          </Button>
        </div>
      ) : null}
      {outcome?.kind === "error" ? (
        <p role="alert" className="text-error">
          {outcome.message}
        </p>
      ) : null}
      {outcome?.kind === "success" ? (
        <p role="status" className="text-muted-foreground">
          {outcome.message}{" "}
          {outcome.threadId !== null ? (
            <Button
              size="xs"
              variant="link"
              onClick={() => {
                if (outcome.threadId !== null)
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: buildThreadRouteParams(
                      scopeThreadRef(prepared.environmentId, outcome.threadId),
                    ),
                  });
              }}
            >
              Open thread
            </Button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
