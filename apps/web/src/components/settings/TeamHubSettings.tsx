import { useAtomValue } from "@effect/atom-react";
import {
  canManageTeamHubTasks,
  findTeamHubProject,
  formatTeamHubContract,
  queuedTeamHubTasksForOthers,
  parseTeamHubDomains,
  parseTeamHubLink,
  readTeamHubInvites,
  incomingTeamHubTasks,
  delegatedTeamHubTasks,
  teamHubTaskTurn,
  teamHubCloneRemote,
  teamHubActionErrorMessage,
  teamHubContractCheckView,
  teamHubInviteLink,
  teamHubInviteOrigin,
  withTeamHubOrigin,
  type TeamHubAction,
} from "@t3tools/client-runtime/state/team-hub";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { TeamHubInvite } from "@t3tools/contracts/teamHub";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { TriangleAlertIcon } from "lucide-react";
import { ensureLocalApi } from "../../localApi";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { openCommandPalette } from "~/commandPaletteBus";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useProjects } from "~/state/entities";
import { useEnvironment, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentProjectClones } from "~/state/projectClones";
import { usePreparedConnection } from "~/state/session";
import { teamHubActionCommand, teamHubStateAtom } from "~/state/teamHub";
import { useAtomCommand } from "~/state/use-atom-command";
import { ContractCheckReview } from "../team/ContractCheckReview";
import { TEAM_HUB_INVITES_ID, type TeamHubMode } from "../team/teamHubRoute";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { HubAddressRow, HubConnectionCheck, HubLinkCheck, HubSharing } from "./TeamHubReach";
import { TeamHubAreaPicker } from "./TeamHubAreaPicker";
import {
  advertisedTeamHubOrigin,
  canLinkTeamHubRepository,
  DEFAULT_TEAM_HUB_SETUP,
  TeamHubSetupDraft,
  teamHubSetupStage,
  type LocalTeamHubSetup,
} from "./teamHubSetup";

// Most areas a member can publish; the hub keeps only this many.
const MAX_AREAS = 20;

const SavedTeamHubSetup = Schema.NullOr(TeamHubSetupDraft);

const HUB_REACH_OPTIONS: ReadonlyArray<{
  readonly value: TeamHubSetupDraft["reach"];
  readonly title: string;
  readonly description: string;
}> = [
  {
    value: "public",
    title: "Tailscale, public (Funnel)",
    description: "Teammates install nothing. Joining still needs an invite.",
  },
  {
    value: "private",
    title: "Tailscale, private",
    description: "Only people on your tailnet can reach it.",
  },
  {
    value: "other",
    title: "Another address",
    description: "A LAN address, your own domain, or a tunnel you already run.",
  },
];

/**
 * Bordered list inside a settings row, the same container the browser profiles use. Items are
 * direct children; the container draws the dividers.
 */
function HubList({ children }: { readonly children: ReactNode }) {
  return (
    <div className="mt-2 mb-2 overflow-hidden rounded-lg border border-border/60 [&>*+*]:border-t [&>*+*]:border-border/60">
      {children}
    </div>
  );
}

function HubListItem({
  children,
  action,
}: {
  readonly children: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">{children}</div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

function AdminInvites({
  prepared,
  url,
  advertisedUrl,
  invite,
  busy,
  onCreate,
  onRevoke,
  onUpdateAddress,
}: {
  prepared: PreparedConnection;
  url: string;
  advertisedUrl: string | null | undefined;
  invite: TeamHubInvite | null;
  busy: boolean;
  onCreate: () => void;
  onRevoke: (inviteId: string) => void;
  onUpdateAddress: (url: string) => Promise<boolean>;
}) {
  const [addressDraft, setAddressDraft] = useState<string | null>(null);
  const query = useMemo(
    () =>
      connectionAtomRuntime
        .atom(readTeamHubInvites(prepared))
        .pipe(
          Atom.swr({ staleTime: 4_000, revalidateOnMount: true }),
          Atom.withLabel("team-hub-invites"),
        ),
    [prepared],
  );
  const invites = Option.getOrNull(AsyncResult.value(useAtomValue(query))) ?? [];
  useEffect(() => {
    const timer = setInterval(() => appAtomRegistry.refresh(query), 5_000);
    return () => clearInterval(timer);
  }, [query]);
  const open = invites.filter((item) => !item.usedAt && !item.revokedAt);
  const inviteOrigin = teamHubInviteOrigin(url, advertisedUrl);
  const nextOrigin = addressDraft === null ? null : advertisedTeamHubOrigin(addressDraft);
  const link = invite === null ? null : teamHubInviteLink(url, invite);
  return (
    <>
      <HubAddressRow prepared={prepared} url={url} />
      <SettingsRow
        title="Invite address"
        description={inviteOrigin ?? "Set a hub address teammates can reach."}
        control={
          advertisedUrl !== undefined && addressDraft === null ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => setAddressDraft(inviteOrigin ?? "")}
            >
              Edit address
            </Button>
          ) : null
        }
      >
        {addressDraft !== null && (
          <form
            className="space-y-2 py-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (nextOrigin === null || busy) return;
              void onUpdateAddress(nextOrigin).then((saved) => {
                if (saved) setAddressDraft(null);
              });
            }}
          >
            <Input
              size="sm"
              aria-label="Advertised hub address"
              placeholder="https://hub.example.com"
              onChange={(event) => setAddressDraft(event.target.value)}
              value={addressDraft}
              disabled={busy}
            />
            <p className="text-xs text-muted-foreground">
              New invites use this address. Existing invite links keep their old address, and
              existing members keep their connections.
            </p>
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={busy || nextOrigin === null}>
                Save address
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setAddressDraft(null)}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}
      </SettingsRow>
      <SettingsRow
        id={TEAM_HUB_INVITES_ID}
        title="Invites"
        description="Create a link a teammate opens to join this team."
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={busy || inviteOrigin === null}
            onClick={onCreate}
          >
            Create invite
          </Button>
        }
      >
        {inviteOrigin === null || link !== null ? (
          <div className="space-y-2 pt-2 pb-1">
            {inviteOrigin === null && (
              <Alert variant="warning">
                <TriangleAlertIcon />
                <AlertDescription>
                  <p>
                    {advertisedUrl === undefined
                      ? "Update this hub to set an invite address your teammates can reach."
                      : "Set an invite address your teammates can reach. Localhost works only on this computer."}
                  </p>
                </AlertDescription>
              </Alert>
            )}
            {invite && link !== null && (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  New invite, expires {new Date(invite.expiresAt).toLocaleString()}.
                </p>
                <Input
                  size="sm"
                  font="mono"
                  aria-label="Invite link"
                  readOnly
                  value={link}
                  onFocus={(event) => event.target.select()}
                />
              </div>
            )}
          </div>
        ) : null}
        {open.length > 0 ? (
          <HubList>
            {open.map((item) => (
              <HubListItem
                key={item.id}
                action={
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onRevoke(item.id)}
                  >
                    Revoke
                  </Button>
                }
              >
                <p className="text-sm">Expires {new Date(item.expiresAt).toLocaleString()}</p>
              </HubListItem>
            ))}
          </HubList>
        ) : null}
      </SettingsRow>
    </>
  );
}

function ConnectedTeamHub({
  prepared,
  initialMode,
}: {
  prepared: PreparedConnection;
  initialMode: TeamHubMode;
}) {
  const query = teamHubStateAtom({ environmentId: prepared.environmentId, input: {} });
  const result = useAtomValue(query);
  const state = Option.getOrNull(AsyncResult.value(result));
  const [joinLink, setJoinLink] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [settingUp, setSettingUp] = useState(initialMode === "setup");
  const [savedSetup, setSavedSetup] = useLocalStorage(
    `t3code:team-hub-setup:v1:${prepared.environmentId}`,
    null,
    SavedTeamHubSetup,
  );
  const [showResume, setShowResume] = useState(() => savedSetup !== null);
  const draft = savedSetup ?? DEFAULT_TEAM_HUB_SETUP;
  const { reach } = draft;
  const [teamName, setTeamName] = useState("");
  const [repo, setRepo] = useState("");
  const [editingRepo, setEditingRepo] = useState(false);
  const [repoDraft, setRepoDraft] = useState("");
  const [baseBranchDraft, setBaseBranchDraft] = useState("");
  const [editingAreas, setEditingAreas] = useState(false);
  const [areasDraft, setAreasDraft] = useState("");
  const [areasSelection, setAreasSelection] = useState<ReadonlySet<string>>(new Set());
  const projects = useProjects();
  const environment = useEnvironment(prepared.environmentId);
  const clones = useEnvironmentProjectClones(prepared.environmentId);
  const openProject = useNewThreadHandler();
  const [invite, setInvite] = useState<TeamHubInvite | null>(null);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The address the shared hub answers on, once it does. Setup uses it in place of
  // whatever address the setup link printed.
  const [shareAddress, setShareAddress] = useState<string | null>(null);
  const [localSetup, setLocalSetup] = useState<LocalTeamHubSetup>({ status: "checking" });
  const [manualAddress, setManualAddress] = useState("");
  const updateDraft = useCallback(
    (patch: Partial<TeamHubSetupDraft>) => {
      if (
        Object.entries(patch).every(
          ([key, value]) => draft[key as keyof TeamHubSetupDraft] === value,
        )
      )
        return;
      if (
        (patch.hubPort !== undefined && patch.hubPort !== draft.hubPort) ||
        (patch.name !== undefined && patch.name !== draft.name)
      ) {
        setLocalSetup({ status: "checking" });
      }
      if (
        (patch.hubPort !== undefined && patch.hubPort !== draft.hubPort) ||
        (patch.servePort !== undefined && patch.servePort !== draft.servePort) ||
        (patch.reach !== undefined && patch.reach !== draft.reach)
      )
        setShareAddress(null);
      setSavedSetup((current) => ({ ...(current ?? DEFAULT_TEAM_HUB_SETUP), ...patch }));
    },
    [draft, setSavedSetup],
  );
  const setupLink = localSetup.status === "pending" ? localSetup.setupLink : null;
  const sharing = settingUp && reach !== "other";
  const parsedLink = useMemo(
    () => parseTeamHubLink(sharing ? (setupLink ?? "") : joinLink),
    [sharing, setupLink, joinLink],
  );
  const stage =
    reach === "other"
      ? "team"
      : teamHubSetupStage({
          localSetup: localSetup.status,
          advertisedAddress: shareAddress,
        });
  const command = useAtomCommand(teamHubActionCommand, { reportFailure: false });

  const enrolled = state?.url != null;
  useEffect(() => {
    if (enrolled && savedSetup !== null) {
      setSavedSetup(null);
    } else if (state?.url === null && settingUp && savedSetup === null) {
      setSavedSetup(DEFAULT_TEAM_HUB_SETUP);
    }
  }, [enrolled, savedSetup, setSavedSetup, settingUp, state?.url]);

  const act = async (action: TeamHubAction) => {
    setBusy(true);
    setError(null);
    const outcome = await command({ prepared, action });
    setBusy(false);
    if (AsyncResult.isSuccess(outcome)) {
      if (
        action.type === "bootstrap" ||
        action.type === "retryBootstrap" ||
        action.type === "join"
      ) {
        setJoinLink("");
        setShowResume(false);
      }
      if (action.type === "updateRepo") setEditingRepo(false);
      if (action.type === "publish" && action.input.type === "set_domains") setEditingAreas(false);
      if (action.type === "invite") setInvite(outcome.value as TeamHubInvite);
      if (
        action.type === "decideTask" &&
        action.decision === "accepted" &&
        "threadId" in outcome.value &&
        outcome.value.threadId !== null
      ) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(prepared.environmentId, outcome.value.threadId),
          ),
        });
      }
      return true;
    } else {
      setError(teamHubActionErrorMessage(squashAtomCommandFailure(outcome)));
      return false;
    }
  };

  if (state === null) {
    return <SettingsRow title="Hub status" description="Loading…" />;
  }
  const snapshot = state.snapshot;
  const self = snapshot?.members.find((member) => member.id === snapshot.selfId);
  const pendingTasks = incomingTeamHubTasks(snapshot, { includeWaiting: true });
  const queuedTasks = queuedTeamHubTasksForOthers(snapshot);
  const teamProject = snapshot
    ? findTeamHubProject(snapshot.team.repo, prepared.environmentId, projects, clones)
    : undefined;
  const teamRoot = teamProject?.repositoryIdentity
    ? (teamProject.repositoryIdentity.rootPath ?? teamProject.workspaceRoot)
    : null;
  const cloneRemote = snapshot ? teamHubCloneRemote(snapshot.team.repo) : null;
  const memberName = (memberId: string) =>
    snapshot?.members.find((member) => member.id === memberId)?.name ?? "Teammate";

  const submit = () => {
    if (busy || (settingUp && stage !== "team")) return;
    if (!parsedLink || !displayName.trim() || (settingUp && (!teamName.trim() || !repo.trim()))) {
      setError("Enter a valid hub link and all required fields.");
      return;
    }
    const address = settingUp
      ? advertisedTeamHubOrigin((sharing ? shareAddress : manualAddress.trim()) || parsedLink.url)
      : null;
    const target = settingUp
      ? address === null
        ? null
        : withTeamHubOrigin(parsedLink, address)
      : parsedLink;
    if (target === null) {
      setError("Enter the address teammates will use. Localhost only works on this computer.");
      return;
    }
    if (settingUp && !canLinkTeamHubRepository(repo)) {
      setError(
        "Enter a Git remote URL without embedded credentials, query parameters, or fragments.",
      );
      return;
    }
    void act(
      settingUp
        ? {
            type: "bootstrap",
            input: {
              ...target,
              displayName: displayName.trim(),
              teamName: teamName.trim(),
              repo: repo.trim(),
            },
          }
        : { type: "join", input: { ...target, displayName: displayName.trim() } },
    );
  };

  const errorRow = error ? (
    <div role="alert" className="px-3 py-2.5 text-xs text-destructive sm:px-4">
      {error}
    </div>
  ) : null;

  const retrySetupRow = state.hasPendingBootstrap ? (
    <SettingsRow
      title="Finish submitted setup"
      description="CodeRelay saved this setup securely. Once the hub is reachable, retry to finish creating or connecting to the team."
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void act({ type: "retryBootstrap" })}
        >
          Retry team setup
        </Button>
      }
    />
  ) : null;

  if (state.url === null) {
    if (savedSetup !== null && showResume) {
      return (
        <>
          {retrySetupRow}
          <SettingsRow
            title="Continue setting up your team?"
            description="CodeRelay saved your hosting choices. Continue to check which steps still need attention."
            control={
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setSavedSetup(null);
                    setShowResume(false);
                    setSettingUp(false);
                  }}
                >
                  Discard setup draft
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    setSettingUp(true);
                    setShowResume(false);
                  }}
                >
                  Continue setup
                </Button>
              </div>
            }
          />
          {errorRow}
        </>
      );
    }
    return (
      <>
        {retrySetupRow}
        <SettingsRow
          title={settingUp ? "Set up a hub" : "Join a team"}
          description={
            settingUp
              ? "Start a hub, choose how teammates reach it, and create its first team."
              : "Join a team with the invite link from its admin."
          }
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                if (!settingUp && savedSetup === null) setSavedSetup(DEFAULT_TEAM_HUB_SETUP);
                if (settingUp && savedSetup !== null) setShowResume(true);
                setSettingUp(!settingUp);
                setShareAddress(null);
                setLocalSetup({ status: "checking" });
                setJoinLink("");
                setError(null);
              }}
            >
              {settingUp && savedSetup !== null
                ? "Pause setup"
                : settingUp
                  ? "Join a team instead"
                  : "Set up a hub"}
            </Button>
          }
        />
        {settingUp && (
          <SettingsRow
            title={stage === "deploy" ? "Start your hub" : "How teammates reach the hub"}
            description={
              stage === "already-initialized"
                ? "This hub already has a team. Ask an administrator for an invite to join it."
                : stage === "deploy"
                  ? "Step 1 of 3. Start the hub."
                  : stage === "network"
                    ? "Step 2 of 3. Choose how teammates connect."
                    : "Step 3 of 3. Create your team."
            }
          >
            <div className="space-y-3 pt-3 pb-2">
              <RadioGroup
                aria-label="How will teammates reach the hub?"
                value={reach}
                onValueChange={(value) => {
                  if (value === "public" || value === "private" || value === "other") {
                    if (value === reach) return;
                    updateDraft({ reach: value });
                    setLocalSetup({ status: "checking" });
                    setJoinLink("");
                  }
                }}
              >
                {HUB_REACH_OPTIONS.map((option) => (
                  <label key={option.value} className="flex cursor-pointer items-start gap-2">
                    <Radio value={option.value} className="mt-0.5" />
                    <span>
                      <span className="block text-sm font-medium">{option.title}</span>
                      <span className="block text-xs text-muted-foreground">
                        {option.description}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
              {reach !== "other" && (
                <HubSharing
                  key={reach}
                  prepared={prepared}
                  exposure={reach}
                  draft={draft}
                  setupStatus={localSetup.status}
                  onDraft={updateDraft}
                  onAddress={setShareAddress}
                  onSetupState={setLocalSetup}
                />
              )}
            </div>
          </SettingsRow>
        )}
        <SettingsRow
          title={settingUp ? "Create team" : "Join team"}
          description={
            settingUp
              ? "Your name, the team, and the repository it works on."
              : "Paste the invite link and choose the name teammates will see."
          }
          control={
            <Button
              type="submit"
              form="team-hub-form"
              size="sm"
              disabled={busy || (settingUp && stage !== "team")}
            >
              {settingUp ? "Create team" : "Join team"}
            </Button>
          }
        >
          <form
            id="team-hub-form"
            className="space-y-2 pt-3 pb-2"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            {sharing ? (
              <p className="text-xs text-muted-foreground">
                {stage === "team"
                  ? `Teammates will use ${shareAddress}.`
                  : "Start and share your hub to create a team."}
              </p>
            ) : (
              <Input
                size="sm"
                aria-label={settingUp ? "Hub setup link" : "Team invite link"}
                autoComplete="off"
                placeholder={
                  settingUp
                    ? "https://hub.example.com/setup#token=…"
                    : "https://hub.example.com/join#token=…"
                }
                value={joinLink}
                onChange={(event) => setJoinLink(event.target.value)}
              />
            )}
            {settingUp && !sharing && (
              <Input
                size="sm"
                aria-label="Address teammates will use"
                placeholder="Address teammates will use (if different from the setup link)"
                value={manualAddress}
                onChange={(event) => setManualAddress(event.target.value)}
              />
            )}
            {!settingUp && parsedLink !== null && (
              <HubLinkCheck prepared={prepared} url={parsedLink.url} />
            )}
            <Input
              size="sm"
              aria-label="Your display name"
              placeholder="Your display name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
            />
            {settingUp && (
              <>
                <Input
                  size="sm"
                  aria-label="Team name"
                  placeholder="Team name"
                  value={teamName}
                  onChange={(event) => setTeamName(event.target.value)}
                />
                <Input
                  size="sm"
                  aria-label="Git repository"
                  placeholder="Git remote URL"
                  value={repo}
                  onChange={(event) => setRepo(event.target.value)}
                />
              </>
            )}
          </form>
        </SettingsRow>
        {errorRow}
      </>
    );
  }

  return (
    <>
      <SettingsRow
        title={snapshot?.team.name ?? state.url}
        status={
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge size="sm" variant={state.status === "connected" ? "success" : "warning"}>
                {state.status.charAt(0).toUpperCase() + state.status.slice(1)}
              </Badge>
              {state.error ? <span>{state.error}</span> : null}
            </div>
            {state.status !== "connected" && (
              <HubConnectionCheck prepared={prepared} url={state.url} />
            )}
          </div>
        }
        control={
          snapshot && self?.role === "admin" ? (
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={async () => {
                const confirmed = await ensureLocalApi().dialogs.confirm(
                  `Permanently delete "${snapshot.team.name}" for everyone?`,
                  { variant: "destructive" },
                );
                if (confirmed) await act({ type: "deleteTeam", teamId: snapshot.team.id });
              }}
            >
              Delete team
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void act({ type: "leave" })}
            >
              Leave team
            </Button>
          )
        }
      />
      {snapshot && (
        <>
          <SettingsRow
            title="GitHub repository"
            description="The repository whose checkpoints are shared with this team."
            control={
              self?.role === "admin" && !editingRepo ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || state.status !== "connected"}
                  onClick={() => {
                    setRepoDraft(snapshot.team.repo);
                    setBaseBranchDraft(snapshot.team.baseBranch ?? "");
                    setEditingRepo(true);
                  }}
                >
                  Edit repository
                </Button>
              ) : undefined
            }
          >
            {editingRepo && self?.role === "admin" ? (
              <form
                className="space-y-2 pt-3 pb-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (repoDraft.trim())
                    void act({
                      type: "updateRepo",
                      repo: repoDraft.trim(),
                      baseBranch: baseBranchDraft.trim() || null,
                    });
                }}
              >
                <Input
                  size="sm"
                  aria-label="GitHub repository"
                  placeholder="Git remote URL"
                  value={repoDraft}
                  maxLength={256}
                  disabled={busy}
                  onChange={(event) => setRepoDraft(event.target.value)}
                  autoFocus
                />
                <Input
                  size="sm"
                  aria-label="Base branch"
                  placeholder="Base branch (empty uses the remote default branch)"
                  value={baseBranchDraft}
                  maxLength={256}
                  disabled={busy}
                  onChange={(event) => setBaseBranchDraft(event.target.value)}
                />
                <div className="flex gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={busy || state.status !== "connected" || !repoDraft.trim()}
                  >
                    Save
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setEditingRepo(false);
                      setError(null);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : (
              <div className="space-y-2 py-2">
                <p className="font-mono text-xs break-all">{snapshot.team.repo}</p>
                <p className="text-xs text-muted-foreground">
                  Base branch: {snapshot.team.baseBranch ?? "remote default"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {prepared.label}
                  {teamProject ? ` · ${teamProject.workspaceRoot}` : ""}
                </p>
                {teamProject || cloneRemote ? (
                  <Button
                    size="sm"
                    disabled={environment?.connection.phase !== "connected"}
                    onClick={() => {
                      if (teamProject) {
                        setError(null);
                        void openProject(
                          scopeProjectRef(prepared.environmentId, teamProject.id),
                        ).catch(() => setError("Could not open the team project. Try again."));
                      } else if (cloneRemote) {
                        openCommandPalette({
                          clone: { environmentId: prepared.environmentId, remoteUrl: cloneRemote },
                        });
                      }
                    }}
                  >
                    {teamProject ? "Open project" : "Clone & open"}
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    A team admin needs to set a Git clone URL.
                  </p>
                )}
              </div>
            )}
          </SettingsRow>
          <SettingsRow title="Members">
            <HubList>
              {snapshot.members.map((member) => (
                <HubListItem
                  key={member.id}
                  action={
                    self?.role === "admin" && member.id !== snapshot.selfId ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void act({ type: "removeMember", memberId: member.id })}
                      >
                        Remove
                      </Button>
                    ) : null
                  }
                >
                  <p className="flex items-center gap-2 text-sm">
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        member.online ? "bg-success" : "bg-muted-foreground/40",
                      )}
                    />
                    <span className="sr-only">{member.online ? "Online" : "Offline"}</span>
                    <span className="truncate">{member.name}</span>
                    {member.id === snapshot.selfId ? (
                      <span className="text-xs text-muted-foreground">You</span>
                    ) : null}
                    {member.repoAccess === "denied" ? (
                      <span className="text-xs text-destructive">No access to the team repo</span>
                    ) : null}
                  </p>
                  {member.domains.length > 0 ? (
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {member.domains.join(", ")}
                    </p>
                  ) : null}
                </HubListItem>
              ))}
            </HubList>
          </SettingsRow>
          <SettingsRow
            title="Your areas"
            description="Repository paths you own, such as apps/api/**. Teammates' agents send tasks for these paths to you."
            control={
              !editingAreas ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || state.status !== "connected"}
                  onClick={() => {
                    setAreasDraft(self?.domains.join("\n") ?? "");
                    setAreasSelection(new Set(self?.domains));
                    setEditingAreas(true);
                  }}
                >
                  Edit areas
                </Button>
              ) : undefined
            }
          >
            {editingAreas ? (
              <form
                className="space-y-2 pt-3 pb-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void act({
                    type: "publish",
                    input: {
                      type: "set_domains",
                      domains:
                        teamRoot !== null ? [...areasSelection] : parseTeamHubDomains(areasDraft),
                    },
                  });
                }}
              >
                {teamRoot !== null ? (
                  <>
                    <p className="text-xs text-muted-foreground">
                      Press a file or folder to select it, or drag across rows to select several. A
                      folder includes everything inside it.
                    </p>
                    <TeamHubAreaPicker
                      environmentId={prepared.environmentId}
                      cwd={teamRoot}
                      areas={areasSelection}
                      disabled={busy}
                      onChange={setAreasSelection}
                    />
                    {areasSelection.size > MAX_AREAS ? (
                      <p className="text-xs text-destructive">
                        {areasSelection.size} areas selected. Choose at most {MAX_AREAS}; a parent
                        folder covers everything inside it.
                      </p>
                    ) : null}
                  </>
                ) : (
                  <>
                    <Textarea
                      size="sm"
                      aria-label="Your areas"
                      placeholder={"apps/api/**\npackages/contracts/**"}
                      value={areasDraft}
                      disabled={busy}
                      onChange={(event) => setAreasDraft(event.target.value)}
                      autoFocus
                    />
                    <p className="text-xs text-muted-foreground">
                      Add the team's repository as a project to pick areas from its files.
                    </p>
                  </>
                )}
                <div className="flex gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={
                      busy ||
                      state.status !== "connected" ||
                      (teamRoot !== null && areasSelection.size > MAX_AREAS)
                    }
                  >
                    Save
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      setEditingAreas(false);
                      setError(null);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </form>
            ) : self && self.domains.length > 0 ? (
              <p className="py-2 font-mono text-xs break-all">{self.domains.join(", ")}</p>
            ) : null}
          </SettingsRow>
          <SettingsRow
            title="Automatic tasks"
            description="Allow contract tasks inside your areas from trusted teammates to start agents. One automatic task runs at a time. Each allowance permits up to 3 attempts, including failures; renew it when needed."
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={
                  busy ||
                  state.status !== "connected" ||
                  ((self?.autoAccept?.remainingStarts ?? 0) === 0 &&
                    !self?.autoAccept?.trustedAuthorIds.length)
                }
                onClick={() =>
                  void act({
                    type: "publish",
                    input: {
                      type: "set_auto_accept",
                      policy: {
                        trustedAuthorIds: self?.autoAccept?.trustedAuthorIds ?? [],
                        remainingStarts: (self?.autoAccept?.remainingStarts ?? 0) > 0 ? 0 : 3,
                      },
                    },
                  })
                }
              >
                {(self?.autoAccept?.remainingStarts ?? 0) > 0 ? "Turn off" : "Allow 3 starts"}
              </Button>
            }
          >
            <p className="py-2 text-xs text-muted-foreground">
              {self?.autoAccept?.remainingStarts ?? 0} automatic starts remaining. Turning off
              leaves existing threads running. Changing trust turns off the allowance.
            </p>
            <HubList>
              {snapshot.members
                .filter((member) => member.id !== snapshot.selfId)
                .map((member) => {
                  const trusted = self?.autoAccept?.trustedAuthorIds ?? [];
                  const selected = trusted.includes(member.id);
                  return (
                    <HubListItem
                      key={member.id}
                      action={
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={busy || state.status !== "connected"}
                          onClick={() =>
                            void act({
                              type: "publish",
                              input: {
                                type: "set_auto_accept",
                                policy: {
                                  remainingStarts: 0,
                                  trustedAuthorIds: selected
                                    ? trusted.filter((id) => id !== member.id)
                                    : [...trusted, member.id],
                                },
                              },
                            })
                          }
                        >
                          {selected ? "Remove trust" : "Trust"}
                        </Button>
                      }
                    >
                      <p className="text-sm">{member.name}</p>
                    </HubListItem>
                  );
                })}
            </HubList>
          </SettingsRow>
          {self?.role === "admin" && (
            <AdminInvites
              prepared={prepared}
              url={state.url}
              advertisedUrl={snapshot.team.advertisedUrl}
              invite={invite}
              busy={busy}
              onCreate={() => void act({ type: "invite" })}
              onRevoke={(inviteId) => void act({ type: "revokeInvite", inviteId })}
              onUpdateAddress={(url) => act({ type: "updateAdvertisedUrl", url })}
            />
          )}
          <SettingsRow
            title="Suggested tasks"
            description={pendingTasks.length === 0 ? "No incoming tasks." : undefined}
          >
            {pendingTasks.length > 0 ? (
              <HubList>
                {pendingTasks.map((task) => {
                  const turn = teamHubTaskTurn(task, snapshot.selfId);
                  const acceptBlocked = teamHubContractCheckView(task)?.blocksStart === true;
                  return (
                    <HubListItem
                      key={task.id}
                      action={
                        turn === "agree" ? (
                          <Button
                            size="xs"
                            disabled={busy || state.status !== "connected"}
                            onClick={() =>
                              void act({
                                type: "publish",
                                input: {
                                  type: "agree_contract",
                                  taskId: task.id,
                                  sha: task.contract?.sha ?? "",
                                },
                              })
                            }
                          >
                            Agree
                          </Button>
                        ) : (
                          <>
                            <Button
                              size="xs"
                              disabled={
                                busy ||
                                state.status !== "connected" ||
                                turn === "waiting" ||
                                acceptBlocked
                              }
                              onClick={() =>
                                void act({
                                  type: "decideTask",
                                  taskId: task.id,
                                  decision: "accepted",
                                })
                              }
                            >
                              Accept
                            </Button>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              onClick={() =>
                                void act({
                                  type: "decideTask",
                                  taskId: task.id,
                                  decision: "dismissed",
                                })
                              }
                            >
                              Dismiss
                            </Button>
                          </>
                        )
                      }
                    >
                      <p className="text-sm">{task.text}</p>
                      {task.status === "suggested" && task.autoStartAttempted ? (
                        <p className="text-xs text-muted-foreground">
                          Automatic start attempted. Accept manually to retry, or dismiss to cancel
                          a pending start.
                        </p>
                      ) : null}
                      {task.contract !== null ? (
                        <p className="truncate font-mono text-xs text-muted-foreground">
                          Contract: {formatTeamHubContract(task.contract)}
                        </p>
                      ) : null}
                      {task.contract !== null ? (
                        <ContractCheckReview
                          key={task.contract.sha}
                          prepared={prepared}
                          task={task}
                          disabled={state.status !== "connected"}
                        />
                      ) : null}
                      {turn !== "agree" && acceptBlocked ? (
                        <p className="text-xs text-muted-foreground">
                          Accept is unavailable until the API compatibility check passes.
                        </p>
                      ) : null}
                      {turn === "agree" ? (
                        <p className="text-xs text-muted-foreground">
                          {memberName(task.assigneeId ?? "")} revised the contract. Agree so work
                          can start, or ask your agent to revise it.
                        </p>
                      ) : turn === "waiting" ? (
                        <p className="text-xs text-muted-foreground">
                          Waiting for {memberName(task.authorId)} to agree to the revised contract.
                        </p>
                      ) : null}
                    </HubListItem>
                  );
                })}
              </HubList>
            ) : null}
          </SettingsRow>
          {canManageTeamHubTasks(snapshot) ? (
            <SettingsRow
              title="Queued for teammates"
              description={
                queuedTasks.length === 0
                  ? "No tasks are waiting on teammates."
                  : "As an admin you can move a queued task to someone else or take it yourself."
              }
            >
              {queuedTasks.length > 0 ? (
                <HubList>
                  {queuedTasks.map((task) => {
                    const assignee = snapshot.members.find(
                      (member) => member.id === task.assigneeId,
                    );
                    const reassign = (assigneeId: string) =>
                      void act({
                        type: "publish",
                        input: { type: "reassign_task", taskId: task.id, assigneeId },
                      });
                    const disabled = busy || state.status !== "connected";
                    return (
                      <HubListItem
                        key={task.id}
                        action={
                          <>
                            <Button
                              size="xs"
                              disabled={disabled}
                              onClick={() => reassign(snapshot.selfId)}
                            >
                              Take
                            </Button>
                            <Menu>
                              <MenuTrigger
                                render={<Button size="xs" variant="outline" disabled={disabled} />}
                              >
                                Move to
                              </MenuTrigger>
                              <MenuPopup align="end">
                                {snapshot.members
                                  .filter(
                                    (member) =>
                                      member.id !== task.assigneeId &&
                                      member.id !== snapshot.selfId,
                                  )
                                  .map((member) => (
                                    <MenuItem key={member.id} onClick={() => reassign(member.id)}>
                                      {member.name}
                                      {member.online ? "" : " · offline"}
                                    </MenuItem>
                                  ))}
                              </MenuPopup>
                            </Menu>
                          </>
                        }
                      >
                        <p className="text-sm">{task.text}</p>
                        <p className="text-xs text-muted-foreground">
                          From {memberName(task.authorId)} · queued for{" "}
                          {assignee?.name ?? "Teammate"}
                          {assignee && !assignee.online ? " (offline)" : ""}
                        </p>
                      </HubListItem>
                    );
                  })}
                </HubList>
              ) : null}
            </SettingsRow>
          ) : null}
          <SettingsRow
            title="Delegated work"
            description="Completed work is ready to fetch and integrate. Reopening keeps the original thread; ask the assignee to continue it."
          >
            <HubList>
              {delegatedTeamHubTasks(snapshot).map((task) => (
                <HubListItem
                  key={task.id}
                  action={
                    task.status === "done" ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || state.status !== "connected"}
                        onClick={() =>
                          void act({
                            type: "publish",
                            input: { type: "reopen_task", taskId: task.id },
                          })
                        }
                      >
                        Reopen
                      </Button>
                    ) : undefined
                  }
                >
                  <p className="text-sm">{task.text}</p>
                  {task.status === "suggested" && task.autoStartAttempted ? (
                    <p className="text-xs text-muted-foreground">
                      Automatic start attempted. Accept manually to retry, or dismiss to cancel a
                      pending start.
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {memberName(task.assigneeId ?? "")} ·{" "}
                    {task.status === "done"
                      ? "Done"
                      : task.status === "suggested"
                        ? "Awaiting acceptance"
                        : "In progress"}
                    {task.autoStarted ? " · Started automatically" : ""}
                  </p>
                  {task.status === "suggested" && task.contract !== null ? (
                    <ContractCheckReview
                      key={task.contract.sha}
                      prepared={prepared}
                      task={task}
                      disabled={state.status !== "connected"}
                    />
                  ) : null}
                  {task.autoStarted &&
                  task.threadId !== null &&
                  task.assigneeId === snapshot.selfId ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        if (task.threadId !== null)
                          void navigate({
                            to: "/$environmentId/$threadId",
                            params: buildThreadRouteParams(
                              scopeThreadRef(prepared.environmentId, task.threadId),
                            ),
                          });
                      }}
                    >
                      Open thread
                    </Button>
                  ) : null}
                  {task.result !== null ? (
                    <>
                      <p className="text-sm">{task.result.description}</p>
                      <p className="break-all font-mono text-xs text-muted-foreground">
                        {task.result.branch} @ {task.result.sha}
                      </p>
                    </>
                  ) : null}
                </HubListItem>
              ))}
            </HubList>
          </SettingsRow>
          <SettingsRow
            title="Recent activity"
            description={snapshot.summaries.length === 0 ? "No activity yet." : undefined}
          >
            {snapshot.summaries.length > 0 ? (
              <HubList>
                {snapshot.summaries.slice(0, 10).map((summary) => (
                  <HubListItem key={summary.id}>
                    <p className="text-sm">{summary.description}</p>
                    <p className="text-xs text-muted-foreground">
                      {memberName(summary.memberId)} · {summary.branch} · {summary.files.length}{" "}
                      {summary.files.length === 1 ? "file" : "files"}
                    </p>
                  </HubListItem>
                ))}
              </HubList>
            ) : null}
          </SettingsRow>
          {snapshot.claims.length > 0 && (
            <SettingsRow title="File claims">
              <HubList>
                {snapshot.claims.map((claim) => (
                  <HubListItem key={claim.path}>
                    <p className="truncate font-mono text-xs">{claim.path}</p>
                    <p className="text-xs text-muted-foreground">{memberName(claim.memberId)}</p>
                  </HubListItem>
                ))}
              </HubList>
            </SettingsRow>
          )}
          {snapshot.notes.length > 0 && (
            <SettingsRow title="Notes">
              <HubList>
                {snapshot.notes.slice(0, 10).map((note) => (
                  <HubListItem key={note.id}>
                    <p className="text-sm">{note.text}</p>
                  </HubListItem>
                ))}
              </HubList>
            </SettingsRow>
          )}
          {snapshot.contractChanges.length > 0 && (
            <SettingsRow title="Interface changes">
              <HubList>
                {snapshot.contractChanges.slice(0, 10).map((change) => (
                  <HubListItem key={change.id}>
                    <p className="text-sm">{change.description}</p>
                    <p className="truncate font-mono text-xs text-muted-foreground">
                      {change.paths.join(", ")}
                    </p>
                  </HubListItem>
                ))}
              </HubList>
            </SettingsRow>
          )}
        </>
      )}
      {errorRow}
    </>
  );
}

export function TeamHubSettings({ initialMode = "join" }: { initialMode?: TeamHubMode }) {
  const environmentId = usePrimaryEnvironmentId();
  const prepared = usePreparedConnection(environmentId);
  return (
    <SettingsSection id="team-hub" title="Team hub" hideTitle>
      {Option.isSome(prepared) ? (
        <ConnectedTeamHub
          key={prepared.value.environmentId}
          prepared={prepared.value}
          initialMode={initialMode}
        />
      ) : (
        <SettingsRow
          title="No environment"
          description="Connect an environment to use a team hub."
        />
      )}
    </SettingsSection>
  );
}
