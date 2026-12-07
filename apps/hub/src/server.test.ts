// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Tests use isolated SQLite databases and real local HTTP/WebSocket sockets.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { TEAM_HUB_PROTOCOL_VERSION } from "@t3tools/contracts/teamHub";
import { createHubServer } from "./server.ts";
import { HubStore } from "./store.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function nextMessage(socket: WebSocket): Promise<unknown> {
  return new Promise((resolve) =>
    socket.once("message", (data) => resolve(JSON.parse(data.toString()) as unknown)),
  );
}

describe("team hub server", () => {
  it("uses one membership for concurrent retries of the original bootstrap", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-bootstrap-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    const input = {
      token: store.setupToken!,
      teamName: "Engineering",
      repo: "https://github.com/example/repo",
      displayName: "Alice",
      operationSecret: Buffer.alloc(32, 1).toString("base64url"),
    };
    const bootstrap = (payload: unknown) =>
      fetch(`http://127.0.0.1:${server.port}/api/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    let original: { credential: string; memberId: string };
    try {
      const [first, retry] = await Promise.all([bootstrap(input), bootstrap(input)]);
      expect([first.status, retry.status]).toEqual([201, 201]);
      original = (await first.json()) as typeof original;
      expect(await retry.json()).toEqual(original);
      expect((await bootstrap({ ...input, repo: "https://github.com/example/other" })).status).toBe(
        409,
      );
      expect(
        (await bootstrap({ ...input, operationSecret: Buffer.alloc(32, 2).toString("base64url") }))
          .status,
      ).toBe(403);
      expect((await bootstrap({ ...input, operationSecret: undefined })).status).toBe(403);
      expect(store.db.prepare("SELECT COUNT(*) AS count FROM teams").get()).toMatchObject({
        count: 1,
      });
      expect(store.db.prepare("SELECT COUNT(*) AS count FROM members").get()).toMatchObject({
        count: 1,
      });
      const operations = store.db.prepare("SELECT * FROM bootstrap_operations").all();
      expect(operations).toHaveLength(1);
      expect(operations[0]).toMatchObject({ member_id: original.memberId });
      expect(JSON.stringify(operations)).not.toContain(input.operationSecret);
      expect(JSON.stringify(operations)).not.toContain(input.token);
      expect(JSON.stringify(operations)).not.toContain(original.credential);
    } finally {
      await server.close();
      store.close();
    }
    const reopened = new HubStore(dir);
    try {
      expect(
        reopened.bootstrap(input.token, input.teamName, input.repo, input.displayName, {
          operationSecret: input.operationSecret,
          defaultAdvertisedUrl: "https://changed.example.com",
        }),
      ).toEqual(original);
    } finally {
      reopened.close();
    }
  });

  it("lets admins change their team's invite address without affecting membership or existing invites", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-address-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const server = await createHubServer(store, {
      host: "127.0.0.1",
      port: 0,
      advertisedUrl: "https://first.example.com",
    });
    const post = (path: string, input: unknown, credential?: string) =>
      fetch(`http://127.0.0.1:${server.port}/api/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(credential ? { authorization: `Bearer ${credential}` } : {}),
        },
        body: JSON.stringify(input),
      });
    try {
      const bootstrapped = await post("bootstrap", {
        token: store.setupToken,
        teamName: "Engineering",
        displayName: "Alice",
        repo: "https://github.com/example/repo",
      });
      expect(bootstrapped.status).toBe(201);
      const { credential } = (await bootstrapped.json()) as { credential: string };
      const admin = store.authenticate(credential);
      const bob = store.join(store.createInvite(admin, admin.team_id).token, "Bob");
      const other = store.createTeam(admin, "Other team", "other-repo");
      const issued = await post("invites", {}, credential);
      const old = (await issued.json()) as { token: string; advertisedUrl: string };
      expect(old.advertisedUrl).toBe("https://first.example.com");
      const path = "team/advertised-url";
      const url = "https://new.example.com:8443/setup?x=y#ignored";
      expect((await post(path, { url })).status).toBe(401);
      expect((await post(path, { url }, bob.credential)).status).toBe(403);
      expect((await post(path, { url: "http://localhost:8080" }, credential)).status).toBe(400);
      expect((await post(path, { url }, credential)).status).toBe(200);
      const current = await post("invites", {}, credential);
      expect(await current.json()).toMatchObject({ advertisedUrl: "https://new.example.com:8443" });
      expect(store.snapshot(admin, new Set()).team.advertisedUrl).toBe(
        "https://new.example.com:8443",
      );
      expect(
        store.snapshot(store.authenticate(bob.credential), new Set()).team.advertisedUrl,
      ).toBeUndefined();
      expect(
        store.snapshot(store.authenticate(other.credential), new Set()).team.advertisedUrl,
      ).toBeNull();
      expect(store.join(old.token, "Charlie").teamId).toBe(admin.team_id);
    } finally {
      await server.close();
      store.close();
    }
    const reopened = new HubStore(dir);
    try {
      const persisted = reopened.db
        .prepare("SELECT advertised_url FROM team_advertised_urls")
        .get();
      expect(persisted).toMatchObject({ advertised_url: "https://new.example.com:8443" });
    } finally {
      reopened.close();
    }
  });

  it("allows only the team's owner to delete it and disconnects its teammates", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-delete-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const owner = store.bootstrap(store.setupToken!, "Engineering", "repo", "Alice");
    const admin = store.authenticate(owner.credential);
    const teammate = store.join(store.createInvite(admin, owner.team.id).token, "Bob");
    const other = store.createTeam(admin, "Other team", "other-repo");
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    const remove = (credential: string, teamId: string) =>
      fetch(`http://127.0.0.1:${server.port}/api/team/delete`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ teamId }),
      });
    const socket = new WebSocket(
      `ws://127.0.0.1:${server.port}/ws?version=${TEAM_HUB_PROTOCOL_VERSION}`,
    );
    try {
      await new Promise<void>((resolve) => socket.once("open", resolve));
      const initial = nextMessage(socket);
      socket.send(JSON.stringify({ type: "hello", credential: teammate.credential }));
      await initial;
      expect((await remove(teammate.credential, owner.team.id)).status).toBe(403);
      expect((await remove(other.credential, owner.team.id)).status).toBe(403);
      const closed = new Promise<number>((resolve) => socket.once("close", resolve));
      const deleted = await remove(owner.credential, owner.team.id);
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ empty: false });
      expect(await closed).toBe(4003);
      expect(() => store.authenticate(owner.credential)).toThrow("Invalid credential");
      expect(() => store.authenticate(teammate.credential)).toThrow("Invalid credential");
      expect(store.snapshot(store.authenticate(other.credential), new Set()).team).toEqual(
        other.team,
      );
      const last = await remove(other.credential, other.team.id);
      expect(last.status).toBe(200);
      expect(await last.json()).toEqual({ empty: true });
    } finally {
      socket.terminate();
      await server.close();
      store.close();
    }
  });

  it("rejects conflicting file claims through the acknowledged publish endpoint", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-claim-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const bob = store.join(
      store.createInvite(store.authenticate(admin.credential), admin.team.id).token,
      "Bob",
    );
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    const publish = (credential: string) =>
      fetch(`http://127.0.0.1:${server.port}/api/publish`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ type: "claim_files", paths: ["src/api.ts"] }),
      });
    try {
      expect((await publish(admin.credential)).status).toBe(200);
      const conflict = await publish(bob.credential);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: "File already claimed: src/api.ts" });
      const page = await fetch(`http://127.0.0.1:${server.port}/join`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Settings → Integrations → Team hub");
    } finally {
      await server.close();
      store.close();
    }
  });

  it("syncs presence, summaries, and admin repository edits to connected teammates", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-socket-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const alice = store.authenticate(admin.credential);
    const bob = store.join(store.createInvite(alice, admin.team.id).token, "Bob");
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${server.port}/ws?version=${TEAM_HUB_PROTOCOL_VERSION}`;
    const aliceSocket = new WebSocket(url);
    const bobSocket = new WebSocket(url);
    try {
      await Promise.all([
        new Promise<void>((resolve) => aliceSocket.once("open", resolve)),
        new Promise<void>((resolve) => bobSocket.once("open", resolve)),
      ]);
      const aliceInitial = nextMessage(aliceSocket);
      aliceSocket.send(JSON.stringify({ type: "hello", credential: admin.credential }));
      await aliceInitial;
      const bobInitial = nextMessage(bobSocket);
      const alicePresence = nextMessage(aliceSocket);
      bobSocket.send(JSON.stringify({ type: "hello", credential: bob.credential }));
      await bobInitial;
      const presence = (await alicePresence) as { snapshot: { members: { online: boolean }[] } };
      expect(presence.snapshot.members.every((member) => member.online)).toBe(true);
      const updateRepo = (credential: string, repo: unknown) =>
        fetch(`http://127.0.0.1:${server.port}/api/team/repo`, {
          method: "POST",
          headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
          body: JSON.stringify({ repo }),
        });
      expect((await updateRepo(bob.credential, "forbidden")).status).toBe(403);
      for (const invalid of [null, "   ", "x".repeat(257)]) {
        expect((await updateRepo(admin.credential, invalid)).status).toBe(400);
      }
      const aliceRepo = nextMessage(aliceSocket);
      const bobRepo = nextMessage(bobSocket);
      expect(
        (await updateRepo(admin.credential, "https://github.com/example/new-repo")).status,
      ).toBe(200);
      for (const update of await Promise.all([aliceRepo, bobRepo])) {
        expect(update).toMatchObject({
          snapshot: { team: { repo: "https://github.com/example/new-repo" } },
        });
      }
      const bobSummary = nextMessage(bobSocket);
      aliceSocket.send(
        JSON.stringify({
          type: "publish_summary",
          branch: "feature/team",
          files: ["src/api.ts"],
          description: "Updated API",
        }),
      );
      const snapshot = (await bobSummary) as { snapshot: { summaries: { branch: string }[] } };
      expect(snapshot.snapshot.summaries[0]?.branch).toBe("feature/team");
    } finally {
      aliceSocket.terminate();
      bobSocket.terminate();
      await server.close();
      store.close();
    }
  });

  it("shares member activity, skips unchanged reports, and keeps it after a disconnect", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-activity-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const bob = store.join(
      store.createInvite(store.authenticate(admin.credential), admin.team.id).token,
      "Bob",
    );
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${server.port}/ws?version=${TEAM_HUB_PROTOCOL_VERSION}`;
    const aliceSocket = new WebSocket(url);
    const bobSocket = new WebSocket(url);
    type Members = {
      snapshot: { members: { name: string; online: boolean; activity: unknown }[] };
    };
    const alice = (message: unknown) =>
      (message as Members).snapshot.members.find((member) => member.name === "Alice");
    try {
      await Promise.all([
        new Promise<void>((resolve) => aliceSocket.once("open", resolve)),
        new Promise<void>((resolve) => bobSocket.once("open", resolve)),
      ]);
      const aliceInitial = nextMessage(aliceSocket);
      aliceSocket.send(JSON.stringify({ type: "hello", credential: admin.credential }));
      await aliceInitial;
      const bobInitial = nextMessage(bobSocket);
      bobSocket.send(JSON.stringify({ type: "hello", credential: bob.credential }));
      expect(alice(await bobInitial)?.activity).toEqual({ provider: null, working: false });

      const working = { type: "set_activity", provider: "claudeAgent", working: true };
      const bobActivity = nextMessage(bobSocket);
      aliceSocket.send(JSON.stringify(working));
      expect(alice(await bobActivity)?.activity).toEqual({
        provider: "claudeAgent",
        working: true,
      });

      // The repeat is dropped, so Bob's next snapshot is the one for the summary.
      const bobNext = nextMessage(bobSocket);
      aliceSocket.send(JSON.stringify(working));
      aliceSocket.send(
        JSON.stringify({ type: "publish_summary", branch: "main", files: [], description: "x" }),
      );
      expect(await bobNext).toMatchObject({ snapshot: { summaries: [{ branch: "main" }] } });

      const bobPresence = nextMessage(bobSocket);
      aliceSocket.terminate();
      const offline = alice(await bobPresence);
      expect(offline?.online).toBe(false);
      expect(offline?.activity).toEqual({ provider: "claudeAgent", working: true });
    } finally {
      aliceSocket.terminate();
      bobSocket.terminate();
      await server.close();
      store.close();
    }
  });

  it("shares repository access, skips unchanged reports, and forgets it when the repo changes", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-repo-access-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const bob = store.join(
      store.createInvite(store.authenticate(admin.credential), admin.team.id).token,
      "Bob",
    );
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${server.port}/ws?version=${TEAM_HUB_PROTOCOL_VERSION}`;
    const aliceSocket = new WebSocket(url);
    const bobSocket = new WebSocket(url);
    type Members = { snapshot: { members: { name: string; repoAccess: string }[] } };
    const bobAccess = (message: unknown) =>
      (message as Members).snapshot.members.find((member) => member.name === "Bob")?.repoAccess;
    try {
      await Promise.all([
        new Promise<void>((resolve) => aliceSocket.once("open", resolve)),
        new Promise<void>((resolve) => bobSocket.once("open", resolve)),
      ]);
      const aliceInitial = nextMessage(aliceSocket);
      aliceSocket.send(JSON.stringify({ type: "hello", credential: admin.credential }));
      await aliceInitial;
      const alicePresence = nextMessage(aliceSocket);
      bobSocket.send(JSON.stringify({ type: "hello", credential: bob.credential }));
      expect(bobAccess(await alicePresence)).toBe("unknown");

      const denied = { type: "set_repo_access", access: "denied" };
      const aliceDenied = nextMessage(aliceSocket);
      bobSocket.send(JSON.stringify(denied));
      expect(bobAccess(await aliceDenied)).toBe("denied");

      // The repeat is dropped, so Alice's next snapshot is the one for the summary.
      const aliceNext = nextMessage(aliceSocket);
      bobSocket.send(JSON.stringify(denied));
      bobSocket.send(
        JSON.stringify({ type: "publish_summary", branch: "main", files: [], description: "x" }),
      );
      expect(await aliceNext).toMatchObject({ snapshot: { summaries: [{ branch: "main" }] } });

      const aliceRepo = nextMessage(aliceSocket);
      const response = await fetch(`http://127.0.0.1:${server.port}/api/team/repo`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${admin.credential}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ repo: "https://github.com/example/other" }),
      });
      expect(response.status).toBe(200);
      expect(bobAccess(await aliceRepo)).toBe("unknown");
    } finally {
      aliceSocket.terminate();
      bobSocket.terminate();
      await server.close();
      store.close();
    }
  });

  it("drops a client that stops answering pings and keeps one that does", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-heartbeat-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const bob = store.join(
      store.createInvite(store.authenticate(admin.credential), admin.team.id).token,
      "Bob",
    );
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0, heartbeatMs: 50 });
    const url = `ws://127.0.0.1:${server.port}/ws?version=${TEAM_HUB_PROTOCOL_VERSION}`;
    const responsive = new WebSocket(url);
    const silent = new WebSocket(url, { autoPong: false });
    try {
      await Promise.all([
        new Promise<void>((resolve) => responsive.once("open", resolve)),
        new Promise<void>((resolve) => silent.once("open", resolve)),
      ]);
      const closed = new Promise<void>((resolve) => silent.once("close", () => resolve()));
      let responsiveClosed = false;
      responsive.once("close", () => (responsiveClosed = true));
      responsive.send(JSON.stringify({ type: "hello", credential: admin.credential }));
      silent.send(JSON.stringify({ type: "hello", credential: bob.credential }));
      await closed;
      expect(responsiveClosed).toBe(false);
      expect(responsive.readyState).toBe(WebSocket.OPEN);
    } finally {
      responsive.terminate();
      silent.terminate();
      await server.close();
      store.close();
    }
  });

  it("rejects incompatible protocol versions before upgrading", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-version-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    try {
      const status = await new Promise<number>((resolve) => {
        const socket = new WebSocket(
          `ws://127.0.0.1:${server.port}/ws?version=${TEAM_HUB_PROTOCOL_VERSION - 1}`,
        );
        socket.once("unexpected-response", (_request, response) => {
          resolve(response.statusCode ?? 0);
          response.resume();
        });
      });
      expect(status).toBe(426);
    } finally {
      await server.close();
      store.close();
    }
  });

  it("negotiates incremental member deltas, preserves legacy snapshots, and supports resync", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-deltas-"));
    dirs.push(dir);
    const store = new HubStore(dir);
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const bob = store.join(
      store.createInvite(store.authenticate(admin.credential), admin.team.id).token,
      "Bob",
    );
    const server = await createHubServer(store, { host: "127.0.0.1", port: 0 });
    const url = `ws://127.0.0.1:${server.port}/ws?version=${TEAM_HUB_PROTOCOL_VERSION}`;
    const openAndWait = (credential: string, deltas: boolean) => {
      const ws = new WebSocket(url);
      const queue: Array<Record<string, unknown>> = [];
      let waiter: ((msg: Record<string, unknown>) => void) | null = null;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (waiter) {
          const fn = waiter;
          waiter = null;
          fn(msg);
        } else {
          queue.push(msg);
        }
      });
      const next = () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise<Record<string, unknown>>((resolve) => {
              waiter = resolve;
            });
      const ready = new Promise<void>((resolve) => {
        ws.once("open", () => {
          ws.send(
            JSON.stringify(
              deltas ? { type: "hello", credential, deltas: true } : { type: "hello", credential },
            ),
          );
          resolve();
        });
      });
      return { ws, ready, next };
    };

    const deltaAlice = openAndWait(admin.credential, true);
    let legacyBob: ReturnType<typeof openAndWait> | null = null;
    let secondAlice: ReturnType<typeof openAndWait> | null = null;
    try {
      await deltaAlice.ready;
      const initAlice = await deltaAlice.next();
      expect(initAlice.type).toBe("snapshot");
      expect(typeof initAlice.seq).toBe("number");

      legacyBob = openAndWait(bob.credential, false);
      await legacyBob.ready;
      const [bobOnlineDelta, initBob] = await Promise.all([deltaAlice.next(), legacyBob.next()]);
      expect(bobOnlineDelta.type).toBe("delta");
      expect(bobOnlineDelta.seq).toBe((initAlice.seq as number) + 1);
      expect(bobOnlineDelta.members).toEqual([{ id: bob.memberId, online: true }]);
      expect(initBob.type).toBe("snapshot");

      // Connecting & closing a duplicate socket while another stays open must not emit offline
      secondAlice = openAndWait(admin.credential, true);
      await secondAlice.ready;
      await secondAlice.next();
      const secondClosed = new Promise<void>((resolve) =>
        secondAlice!.ws.once("close", () => resolve()),
      );
      secondAlice.ws.close();
      await secondClosed;

      // Activity update -> delta for deltaAlice, full snapshot for legacyBob
      deltaAlice.ws.send(
        JSON.stringify({ type: "set_activity", provider: "codex", working: true }),
      );
      const [msgAlice, msgBob] = await Promise.all([deltaAlice.next(), legacyBob.next()]);
      expect(msgAlice.type).toBe("delta");
      expect(msgAlice.seq).toBe((bobOnlineDelta.seq as number) + 1);
      expect(msgAlice.members).toEqual([
        { id: admin.memberId, activity: { provider: "codex", working: true } },
      ]);
      expect(msgBob.type).toBe("snapshot");

      // Resync returns a fresh full snapshot at the current seq
      deltaAlice.ws.send(JSON.stringify({ type: "resync" }));
      const resynced = await deltaAlice.next();
      expect(resynced.type).toBe("snapshot");
      expect(resynced.seq).toBe(msgAlice.seq);
    } finally {
      deltaAlice.ws.terminate();
      legacyBob?.ws.terminate();
      secondAlice?.ws.terminate();
      await server.close();
      store.close();
    }
  });
});
