import {
  teamHubContractCheckView,
  teamHubContractResolutionInput,
  type TeamHubContractCheckOptionId,
  type TeamHubContractCheckView,
} from "@t3tools/client-runtime/state/team-hub";
import type { TeamHubContractResolutionInput, TeamHubTask } from "@t3tools/contracts/teamHub";
import { useMemo, useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/AppText";

/** Resolves with a user-facing message; `ok` picks success or error styling. */
export type ResolveContractCheck = (
  input: TeamHubContractResolutionInput,
) => Promise<{ readonly ok: boolean; readonly message: string }>;

/** Compatibility check result for a contract task, with resolution actions. */
export function TeamHubContractCheck({
  task,
  view: providedView,
  disabled,
  onResolve,
}: {
  task: TeamHubTask;
  view?: TeamHubContractCheckView | null;
  disabled: boolean;
  onResolve: ResolveContractCheck;
}) {
  const view = useMemo(
    () => (providedView !== undefined ? providedView : teamHubContractCheckView(task)),
    [providedView, task],
  );
  const [selected, setSelected] = useState<TeamHubContractCheckOptionId | null>(null);
  const [texts, setTexts] = useState<Partial<Record<TeamHubContractCheckOptionId, string>>>({});
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string } | null>(null);
  if (!view) return null;

  const option = view.options.find((item) => item.id === selected) ?? view.options[0];
  const text = option ? (texts[option.id] ?? option.defaultText) : "";
  const input = option ? teamHubContractResolutionInput(task, option.id, text) : null;

  // A resolved revise or follow-up must not be started twice; a new revision remounts via key.
  const done = outcome?.ok === true && input?.type !== "retry_check";
  const run = async () => {
    if (!input) return;
    setPending(true);
    setOutcome(null);
    setOutcome(await onResolve(input));
    setPending(false);
  };

  return (
    <View className="gap-2 rounded-xl border border-border p-3">
      <Text className="font-t3-medium">{view.title}</Text>
      <Text className="text-foreground-muted">{view.comparison}</Text>
      {view.detail !== null && <Text className="text-foreground-muted">{view.detail}</Text>}
      {view.findings.map((finding) => (
        <View
          key={`${finding.code}|${finding.location}|${finding.field}|${finding.change}`}
          className="gap-0.5"
        >
          <Text>{finding.change}</Text>
          {finding.endpoint || finding.field ? (
            <Text className="text-foreground-muted">
              {[finding.endpoint, finding.field].filter(Boolean).join(" · ")}
            </Text>
          ) : null}
          <Text className="text-foreground-muted">Impact: {finding.impact}</Text>
          {finding.suggestion ? (
            <Text className="text-foreground-muted">Suggestion: {finding.suggestion}</Text>
          ) : null}
        </View>
      ))}
      {view.options.length > 0 && (
        <View className="gap-2">
          {view.options.length > 1 &&
            view.options.map((item) => (
              <Pressable
                key={item.id}
                accessibilityRole="radio"
                accessibilityState={{ selected: item.id === option?.id }}
                accessibilityLabel={item.label}
                disabled={disabled || pending}
                onPress={() => setSelected(item.id)}
                className={
                  item.id === option?.id
                    ? "gap-0.5 rounded-xl border border-accent p-2"
                    : "gap-0.5 rounded-xl border border-border p-2"
                }
              >
                <Text>
                  {item.label}
                  {item.recommended ? " · Recommended" : ""}
                </Text>
                <Text className="text-foreground-muted">{item.description}</Text>
              </Pressable>
            ))}
          {option && view.options.length === 1 && (
            <Text className="text-foreground-muted">{option.description}</Text>
          )}
          {option && option.input !== "none" && (
            <TextInput
              accessibilityLabel={option.input === "reason" ? "Reason" : "Instructions"}
              placeholder={
                option.input === "reason" ? "Why is this change needed?" : "Instructions"
              }
              value={text}
              onChangeText={(value) => setTexts((current) => ({ ...current, [option.id]: value }))}
              multiline
              editable={!disabled && !pending}
              className="rounded-xl bg-grouped-card p-3 text-foreground"
            />
          )}
          {option?.id === "plan_breaking_change" && !input && (
            <Text className="text-foreground-muted">A reason is required.</Text>
          )}
          {option && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={option.label}
              disabled={disabled || pending || !input || done}
              onPress={() => void run()}
              className="rounded-xl bg-accent px-4 py-2 disabled:opacity-50"
            >
              <Text className="text-center text-primary-text">{option.label}</Text>
            </Pressable>
          )}
        </View>
      )}
      {outcome && (
        <Text
          accessibilityRole={outcome.ok ? undefined : "alert"}
          className={outcome.ok ? "text-foreground-muted" : "text-destructive"}
        >
          {outcome.message}
        </Text>
      )}
    </View>
  );
}
