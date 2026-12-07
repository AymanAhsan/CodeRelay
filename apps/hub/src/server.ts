// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalDate:off - The standalone hub binds a Node HTTP and WebSocket process.
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";
import { Schema } from "effect";
import WebSocket, { WebSocketServer } from "ws";
import {
  TEAM_HUB_PROTOCOL_VERSION,
  TeamHubClientMessage,
  type TeamHubActivity,
  type TeamHubMemberPatch,
  type TeamHubRepoAccess,
} from "@t3tools/contracts/teamHub";
import { ThreadId } from "@t3tools/contracts";
import { HubError, HubStore } from "./store.ts";

const decodeClientMessage = Schema.decodeUnknownSync(TeamHubClientMessage);
const decodeThreadId = Schema.decodeUnknownSync(ThreadId);

type Connected = {
  socket: WebSocket;
  member: ReturnType<HubStore["authenticate"]>;
  deltas: boolean;
  synced: boolean;
};

type PendingFlush = {
  handle: NodeJS.Immediate;
  full: boolean;
  memberPatches: Map<
    string,
    { id: string; online?: boolean; activity?: TeamHubActivity; repoAccess?: TeamHubRepoAccess }
  >;
};

function json(response: NodeHttp.ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(value));
}

function handoffPage(response: NodeHttp.ServerResponse, kind: "setup" | "join") {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  });
  response.end(
    `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Team hub ${kind}</title><main style="max-width:32rem;margin:4rem auto;font:16px system-ui;padding:0 1rem"><h1>${kind === "setup" ? "Set up your team hub" : "Join a team hub"}</h1><p>Open CodeRelay, go to Settings → Integrations → Team hub, and paste this complete link${kind === "setup" ? " under Set up a hub" : " under Join team"}. The token after # stays in your browser until you paste it into CodeRelay.</p><p>Keep this link private. It can be used once.</p></main></html>`,
  );
}

async function body(request: NodeHttp.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > 64 * 1024) throw new HubError("Request too large", 413);
    chunks.push(bytes);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Return one consistent error for malformed and non-object JSON.
  }
  throw new HubError("Invalid JSON body", 400);
}

function string(value: unknown, name: string, max = 256) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new HubError(`Invalid ${name}`, 400);
  }
  return value.trim();
}

function authenticate(store: HubStore, request: NodeHttp.IncomingMessage) {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? "");
  if (!match?.[1]) throw new HubError("Credential required", 401);
  return store.authenticate(match[1]);
}

function rejectUpgrade(socket: NodeStream.Duplex, status: number, message: string) {
  socket.end(
    `HTTP/1.1 ${status} ${status === 426 ? "Upgrade Required" : "Bad Request"}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${message}`,
  );
}

// Proxies such as Tailscale Funnel drop idle sockets, so the hub pings every client and
// terminates the ones that miss a pong. `heartbeatMs` is overridable for tests.
export async function createHubServer(
  store: HubStore,
  options: { host: string; port: number; heartbeatMs?: number; advertisedUrl?: string },
) {
  const connections = new Set<Connected>();
  const alive = new WeakSet<WebSocket>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024,
    perMessageDeflate: false,
  });
  // Last activity each member's server reported. Kept after they disconnect so the sidebar
  // still shows which agent they used last.
  const activity = new Map<string, TeamHubActivity>();
  // Whether each member's server could open the team repository, kept the same way.
  const repoAccess = new Map<string, TeamHubRepoAccess>();
  const online = (teamId: string) =>
    new Set(
      [...connections]
        .filter((item) => item.member.team_id === teamId)
        .map((item) => item.member.id),
    );
  const snapshot = (member: Connected["member"]) =>
    store.snapshot(member, online(member.team_id), activity, repoAccess);
  const teamSeq = new Map<string, number>();
  const pendingFlushes = new Map<string, PendingFlush>();

  const sendFullSnapshots = (
    teamId: string,
    targets: ReadonlyArray<Connected>,
    onlineIds: ReadonlySet<string>,
    seq: number,
  ) => {
    if (targets.length === 0) return;
    const shared = store.teamSnapshotShared(teamId, onlineIds, activity, repoAccess);
    const bodyTail = JSON.stringify(shared.body).slice(1);
    let adminTeamJson: string | null = null;
    let memberTeamJson: string | null = null;
    for (const connection of targets) {
      const teamJson =
        connection.member.role === "admin"
          ? (adminTeamJson ??= JSON.stringify({
              ...shared.team,
              advertisedUrl: shared.advertisedUrl,
            }))
          : (memberTeamJson ??= JSON.stringify(shared.team));
      connection.socket.send(
        `{"type":"snapshot","protocolVersion":${TEAM_HUB_PROTOCOL_VERSION},"seq":${seq},"snapshot":{"team":${teamJson},"selfId":${JSON.stringify(connection.member.id)},${bodyTail}}`,
      );
      connection.synced = true;
    }
  };

  const cancelPending = (teamId: string) => {
    const pending = pendingFlushes.get(teamId);
    if (pending !== undefined) {
      clearImmediate(pending.handle);
      pendingFlushes.delete(teamId);
    }
    return pending;
  };

  const flushBroadcast = (teamId: string, forceFull = false) => {
    const pending = cancelPending(teamId);
    const full = forceFull || (pending?.full ?? false);
    const patches = pending?.memberPatches;
    const hasPatches = patches !== undefined && patches.size > 0;
    const recipients: Connected[] = [];
    const onlineIds = new Set<string>();
    for (const connection of connections) {
      if (connection.member.team_id !== teamId) continue;
      onlineIds.add(connection.member.id);
      if (connection.socket.readyState === WebSocket.OPEN) recipients.push(connection);
    }
    if (recipients.length === 0) return;

    const prevSeq = teamSeq.get(teamId) ?? 0;
    const seq = full || hasPatches ? prevSeq + 1 : prevSeq;
    if (seq !== prevSeq) teamSeq.set(teamId, seq);

    if (full) {
      sendFullSnapshots(teamId, recipients, onlineIds, seq);
      return;
    }

    const fullTargets: Connected[] = [];
    const deltaTargets: Connected[] = [];
    for (const connection of recipients) {
      if (!connection.synced) {
        fullTargets.push(connection);
      } else if (hasPatches) {
        if (connection.deltas) deltaTargets.push(connection);
        else fullTargets.push(connection);
      }
    }
    if (fullTargets.length > 0) {
      sendFullSnapshots(teamId, fullTargets, onlineIds, seq);
    }
    if (deltaTargets.length > 0 && hasPatches) {
      const members: TeamHubMemberPatch[] = [...patches.values()];
      const deltaJson = JSON.stringify({
        type: "delta",
        protocolVersion: TEAM_HUB_PROTOCOL_VERSION,
        seq,
        serverTime: Date.now(),
        members,
      });
      for (const connection of deltaTargets) connection.socket.send(deltaJson);
    }
  };

  const ensurePending = (teamId: string): PendingFlush => {
    let pending = pendingFlushes.get(teamId);
    if (pending !== undefined) return pending;
    const handle = setImmediate(() => {
      try {
        flushBroadcast(teamId);
      } catch (error) {
        console.error("Failed to broadcast team snapshot", error);
      }
    });
    pending = { handle, full: false, memberPatches: new Map() };
    pendingFlushes.set(teamId, pending);
    return pending;
  };

  const broadcast = (teamId: string) => {
    const pending = ensurePending(teamId);
    pending.full = true;
    pending.memberPatches.clear();
  };

  const scheduleMemberDelta = (
    teamId: string,
    memberId: string,
    patch: { online?: boolean; activity?: TeamHubActivity; repoAccess?: TeamHubRepoAccess },
  ) => {
    const pending = ensurePending(teamId);
    if (pending.full) return;
    const existing = pending.memberPatches.get(memberId);
    pending.memberPatches.set(
      memberId,
      existing ? { ...existing, ...patch } : { id: memberId, ...patch },
    );
  };

  const isMemberOnline = (teamId: string, memberId: string) => {
    for (const item of connections) {
      if (item.member.team_id === teamId && item.member.id === memberId) return true;
    }
    return false;
  };

  /** Applies a client message and schedules either a full snapshot or an incremental member delta. */
  const applyAndNotify = (member: Connected["member"], message: TeamHubClientMessage) => {
    if (message.type === "set_repo_access") {
      if (repoAccess.get(member.id) === message.access) return;
      repoAccess.set(member.id, message.access);
      scheduleMemberDelta(member.team_id, member.id, { repoAccess: message.access });
      return;
    }
    if (message.type === "set_activity") {
      const prior = activity.get(member.id);
      if (prior?.provider === message.provider && prior.working === message.working) return;
      const next = { provider: message.provider, working: message.working };
      activity.set(member.id, next);
      scheduleMemberDelta(member.team_id, member.id, { activity: next });
      return;
    }
    if (store.publish(member, message)) broadcast(member.team_id);
  };
  const server = NodeHttp.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://hub.local");
      if (request.method === "GET" && url.pathname === "/health") {
        return json(response, 200, { ok: true, protocolVersion: TEAM_HUB_PROTOCOL_VERSION });
      }
      if (request.method === "GET" && (url.pathname === "/setup" || url.pathname === "/join")) {
        return handoffPage(response, url.pathname === "/setup" ? "setup" : "join");
      }
      if (request.method === "POST" && url.pathname === "/api/bootstrap") {
        const input = await body(request);
        const result = store.bootstrap(
          string(input.token, "setup token", 1000),
          string(input.teamName, "team name"),
          string(input.repo, "repository"),
          string(input.displayName, "display name"),
          {
            advertisedUrl:
              input.advertisedUrl === undefined
                ? undefined
                : string(input.advertisedUrl, "advertised hub address"),
            operationSecret:
              input.operationSecret === undefined
                ? undefined
                : string(input.operationSecret, "setup operation", 43),
            defaultAdvertisedUrl: options.advertisedUrl,
          },
        );
        return json(response, 201, result);
      }
      if (request.method === "POST" && url.pathname === "/api/join") {
        const input = await body(request);
        const result = store.join(
          string(input.token, "invite token", 1000),
          string(input.displayName, "display name"),
        );
        broadcast(result.teamId);
        return json(response, 201, result);
      }
      if (request.method === "GET" && url.pathname === "/api/snapshot") {
        const member = authenticate(store, request);
        return json(response, 200, snapshot(member));
      }
      if (request.method === "POST" && url.pathname === "/api/publish") {
        const member = authenticate(store, request);
        let message;
        try {
          message = decodeClientMessage(await body(request));
        } catch {
          throw new HubError("Invalid team message", 400);
        }
        applyAndNotify(member, message);
        return json(response, 200, { ok: true });
      }
      if (request.method === "POST" && url.pathname === "/api/invites") {
        const member = authenticate(store, request);
        const invite = store.createInvite(member, member.team_id);
        return json(response, 201, invite);
      }
      if (request.method === "POST" && url.pathname === "/api/teams") {
        const member = authenticate(store, request);
        const input = await body(request);
        return json(
          response,
          201,
          store.createTeam(
            member,
            string(input.teamName, "team name"),
            string(input.repo, "repository"),
          ),
        );
      }
      if (request.method === "POST" && url.pathname === "/api/invites/revoke") {
        const member = authenticate(store, request);
        const input = await body(request);
        store.revokeInvite(member, member.team_id, string(input.inviteId, "invite ID"));
        return json(response, 200, { ok: true });
      }
      if (request.method === "GET" && url.pathname === "/api/invites") {
        const member = authenticate(store, request);
        return json(response, 200, store.listInvites(member));
      }
      if (request.method === "POST" && url.pathname === "/api/team/delete") {
        const input = await body(request);
        const member = authenticate(store, request);
        const result = store.deleteTeam(member, string(input.teamId, "team ID"));
        cancelPending(member.team_id);
        teamSeq.delete(member.team_id);
        for (const connection of connections) {
          if (connection.member.team_id === member.team_id) {
            connections.delete(connection);
            activity.delete(connection.member.id);
            repoAccess.delete(connection.member.id);
            connection.socket.close(4003, "Team deleted");
          }
        }
        return json(response, 200, result);
      }
      if (request.method === "POST" && url.pathname === "/api/team/repo") {
        const member = authenticate(store, request);
        const input = await body(request);
        const baseBranch =
          input.baseBranch === undefined || input.baseBranch === null
            ? input.baseBranch
            : string(input.baseBranch, "base branch");
        const repoChanged = store.updateRepo(member, string(input.repo, "repository"), baseBranch);
        // Earlier checks were against the old repository; each server reports again.
        if (repoChanged) {
          for (const id of store.listActiveMemberIds(member.team_id)) repoAccess.delete(id);
          flushBroadcast(member.team_id, true);
        } else {
          broadcast(member.team_id);
        }
        return json(response, 200, { ok: true });
      }
      if (request.method === "POST" && url.pathname === "/api/team/advertised-url") {
        const member = authenticate(store, request);
        const input = await body(request);
        store.updateAdvertisedUrl(member, string(input.url, "advertised hub address"));
        broadcast(member.team_id);
        return json(response, 200, { ok: true });
      }
      if (request.method === "POST" && url.pathname === "/api/members/remove") {
        const member = authenticate(store, request);
        const input = await body(request);
        const memberId = string(input.memberId, "member ID");
        store.removeMember(member, member.team_id, memberId);
        activity.delete(memberId);
        repoAccess.delete(memberId);
        for (const connection of connections) {
          if (connection.member.id === memberId) {
            connections.delete(connection);
            connection.socket.close(4003, "Membership revoked");
          }
        }
        broadcast(member.team_id);
        return json(response, 200, { ok: true });
      }
      if (
        request.method === "POST" &&
        (url.pathname === "/api/tasks/auto-start" ||
          url.pathname === "/api/tasks/auto-start-release")
      ) {
        const member = authenticate(store, request);
        const input = await body(request);
        const taskId = string(input.taskId, "task ID");
        const token = string(input.token, "attempt token");
        const releasing = url.pathname.endsWith("release");
        const changed = releasing
          ? store.releaseAutoStart(member, taskId, token)
          : store.reserveAutoStart(member, taskId, token, string(input.sha, "contract commit"));
        if (changed) broadcast(member.team_id);
        return json(response, 200, { reserved: !releasing && changed });
      }
      if (request.method === "POST" && url.pathname === "/api/tasks/decide") {
        const member = authenticate(store, request);
        const input = await body(request);
        if (input.decision !== "accepted" && input.decision !== "dismissed") {
          throw new HubError("Invalid decision", 400);
        }
        const threadId = input.threadId === undefined ? null : decodeThreadId(input.threadId);
        store.decideTask(
          member,
          string(input.taskId, "task ID"),
          input.decision,
          threadId,
          input.autoStartToken === undefined ? null : string(input.autoStartToken, "attempt token"),
        );
        broadcast(member.team_id);
        return json(response, 200, { ok: true });
      }
      return json(response, 404, { error: "Not found" });
    } catch (error) {
      if (error instanceof HubError) return json(response, error.status, { error: error.message });
      console.error("Hub request failed", error);
      return json(response, 500, { error: "Internal error" });
    }
  });

  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://hub.local");
    if (url.pathname !== "/ws") return rejectUpgrade(socket, 404, "Not found");
    if (url.searchParams.get("version") !== String(TEAM_HUB_PROTOCOL_VERSION)) {
      return rejectUpgrade(socket, 426, `Hub protocol ${TEAM_HUB_PROTOCOL_VERSION} required`);
    }
    wss.handleUpgrade(request, socket, head, (client) => wss.emit("connection", client, request));
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (!alive.has(client)) {
        client.terminate();
        continue;
      }
      alive.delete(client);
      client.ping();
    }
  }, options.heartbeatMs ?? 25_000);

  wss.on("connection", (socket) => {
    alive.add(socket);
    socket.on("pong", () => alive.add(socket));
    let connection: Connected | null = null;
    const authDeadline = setTimeout(() => socket.close(4001, "Authentication required"), 10_000);
    socket.on("message", (data) => {
      try {
        const parsed: unknown = JSON.parse(data.toString());
        if (!connection) {
          if (
            !parsed ||
            typeof parsed !== "object" ||
            Array.isArray(parsed) ||
            (parsed as Record<string, unknown>).type !== "hello" ||
            typeof (parsed as Record<string, unknown>).credential !== "string"
          ) {
            throw new HubError("Authentication required", 401);
          }
          const credential = (parsed as { credential: string }).credential;
          const deltas = (parsed as { deltas?: unknown }).deltas === true;
          const member = store.authenticate(credential);
          clearTimeout(authDeadline);
          const wasOnline = isMemberOnline(member.team_id, member.id);
          connection = { socket, member, deltas, synced: false };
          connections.add(connection);
          if (!wasOnline) {
            scheduleMemberDelta(member.team_id, member.id, { online: true });
          } else {
            ensurePending(member.team_id);
          }
          return;
        }
        // A removed member's already-open socket must lose write access immediately.
        store.assertActiveMember(connection.member.id);
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>).type === "resync"
        ) {
          const seq = teamSeq.get(connection.member.team_id) ?? 0;
          sendFullSnapshots(
            connection.member.team_id,
            [connection],
            online(connection.member.team_id),
            seq,
          );
          return;
        }
        const message = decodeClientMessage(parsed);
        applyAndNotify(connection.member, message);
      } catch (error) {
        if (error instanceof HubError && error.status === 401) {
          socket.close(4003, "Membership revoked or invalid");
          return;
        }
        socket.send(
          JSON.stringify({
            type: "error",
            message: error instanceof HubError ? error.message : "Invalid message",
          }),
        );
      }
    });
    socket.on("close", () => {
      clearTimeout(authDeadline);
      if (connection && connections.delete(connection)) {
        if (!isMemberOnline(connection.member.team_id, connection.member.id)) {
          scheduleMemberDelta(connection.member.team_id, connection.member.id, { online: false });
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Hub did not bind a TCP port");
  return {
    port: address.port,
    close: async () => {
      clearInterval(heartbeat);
      for (const pending of pendingFlushes.values()) clearImmediate(pending.handle);
      pendingFlushes.clear();
      for (const connection of connections) connection.socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      wss.close();
    },
  };
}
