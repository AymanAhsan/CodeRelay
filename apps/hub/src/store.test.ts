// @effect-diagnostics nodeBuiltinImport:off - Tests use isolated temporary SQLite databases.
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { HubStore } from "./store.ts";
import { ThreadId } from "@t3tools/contracts";
import type { TeamHubContractCheck } from "@t3tools/contracts/teamHub";

const dirs: string[] = [];
const open = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-team-hub-"));
  dirs.push(dir);
  return { dir, store: new HubStore(dir) };
};

const sha = (char: string) => char.repeat(40);
const checkFor = (
  proposedSha: string,
  status: TeamHubContractCheck["status"] = "compatible",
  baseline: TeamHubContractCheck["baseline"] = null,
): TeamHubContractCheck => ({
  status,
  proposedSha,
  baseline,
  format: "openapi-yaml",
  findings: [],
  error: status === "invalid" || status === "unavailable" ? "failed" : null,
  checkedBy: "ignored",
  checkedAt: 0,
});

afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

describe("team hub store", () => {
  it("opens a legacy database without changing membership when it adds the invite address", () => {
    const { dir, store } = open();
    const { credential } = store.bootstrap(store.setupToken!, "Legacy team", "repo", "Alice");
    store.db.exec("DROP TABLE team_advertised_urls");
    store.close();
    const reopened = new HubStore(dir);
    try {
      const admin = reopened.authenticate(credential);
      expect(reopened.snapshot(admin, new Set()).team.advertisedUrl).toBeNull();
      reopened.updateAdvertisedUrl(admin, "https://hub.example.com");
      expect(reopened.createInvite(admin, admin.team_id).advertisedUrl).toBe(
        "https://hub.example.com",
      );
      // Previous hub releases insert using the original column order.
      reopened.db
        .prepare("INSERT INTO teams VALUES (?,?,?,?)")
        .run("old-insert", "Original writer", "repo", 1);
      reopened.deleteTeam(admin, admin.team_id);
      expect(reopened.db.prepare("SELECT * FROM team_advertised_urls").all()).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it("links accepted threads and progress, persists completion, and supports reopening and completing again", () => {
    const { dir, store } = open();
    const admin = store.bootstrap(store.setupToken!, "Team", "repo", "Alice");
    const alice = store.authenticate(admin.credential);
    const bob = store.authenticate(
      store.join(store.createInvite(alice, alice.team_id).token, "Bob").credential,
    );
    const eve = store.authenticate(
      store.join(store.createInvite(alice, alice.team_id).token, "Eve").credential,
    );
    store.publish(alice, {
      type: "post_task",
      assigneeId: null,
      text: "Build API",
      contract: null,
    });
    const taskId = store.snapshot(alice, new Set()).tasks[0]!.id;
    const result = {
      branch: "work/api",
      sha: "a".repeat(40),
      description: "Built API; contract tests passed",
    };
    const complete = { type: "complete_task" as const, taskId, result };
    expect(() => store.publish(bob, complete)).toThrow();
    const threadId = ThreadId.make("bob-thread");
    store.decideTask(bob, taskId, "accepted", threadId);
    expect(store.snapshot(alice, new Set()).tasks[0]).toMatchObject({
      assigneeId: bob.id,
      threadId,
      contractAwaiting: null,
    });
    expect(() => store.publish(alice, complete)).toThrow("assignee");
    expect(() => store.publish(eve, complete)).toThrow("assignee");
    store.publish(bob, {
      type: "publish_summary",
      taskId,
      branch: result.branch,
      files: ["api.ts"],
      description: "Progress",
    });
    expect(store.snapshot(alice, new Set()).tasks[0]?.status).toBe("accepted");
    expect(store.snapshot(alice, new Set()).summaries[0]?.taskId).toBe(taskId);
    store.publish(bob, complete);
    expect(() => store.publish(bob, complete)).toThrow("accepted");
    store.close();
    const reopened = new HubStore(dir);
    try {
      expect(reopened.snapshot(alice, new Set()).tasks[0]).toMatchObject({
        status: "done",
        result,
        threadId,
      });
      expect(reopened.snapshot(alice, new Set()).summaries).toHaveLength(2);
      expect(() => reopened.publish(eve, { type: "reopen_task", taskId })).toThrow(
        "author or assignee",
      );
      reopened.publish(alice, { type: "reopen_task", taskId });
      expect(reopened.snapshot(alice, new Set()).tasks[0]).toMatchObject({
        status: "accepted",
        result: null,
        threadId,
      });
      expect(() => reopened.publish(alice, { type: "reopen_task", taskId })).toThrow("completed");
      reopened.publish(bob, complete);
      reopened.publish(bob, { type: "reopen_task", taskId });
      expect(reopened.snapshot(alice, new Set()).tasks[0]?.status).toBe("accepted");
    } finally {
      reopened.close();
    }
  });

  it("lets only admins move or take tasks queued for another teammate", () => {
    const { store } = open();
    try {
      const admin = store.bootstrap(store.setupToken!, "Team", "repo", "Alice");
      const alice = store.authenticate(admin.credential);
      const join = (name: string) =>
        store.authenticate(
          store.join(store.createInvite(alice, alice.team_id).token, name).credential,
        );
      const bob = join("Bob");
      const eve = join("Eve");
      store.publish(eve, {
        type: "post_task",
        assigneeId: bob.id,
        text: "Build API",
        contract: null,
      });
      const taskId = store.snapshot(alice, new Set()).tasks[0]!.id;

      expect(() =>
        store.publish(eve, { type: "reassign_task", taskId, assigneeId: eve.id }),
      ).toThrow("Only team admins");
      expect(() => store.decideTask(eve, taskId, "accepted")).toThrow("Task unavailable");

      store.publish(alice, { type: "reassign_task", taskId, assigneeId: eve.id });
      expect(store.snapshot(alice, new Set()).tasks[0]?.assigneeId).toBe(eve.id);
      expect(() => store.decideTask(bob, taskId, "accepted")).toThrow("Task unavailable");

      // The admin takes it for themself, then accepts it like any assigned task.
      store.publish(alice, { type: "reassign_task", taskId, assigneeId: alice.id });
      expect(() =>
        store.publish(alice, { type: "reassign_task", taskId, assigneeId: alice.id }),
      ).toThrow("already queued");
      store.decideTask(alice, taskId, "accepted");
      expect(store.snapshot(alice, new Set()).tasks[0]).toMatchObject({
        status: "accepted",
        assigneeId: alice.id,
      });
      expect(() =>
        store.publish(alice, { type: "reassign_task", taskId, assigneeId: bob.id }),
      ).toThrow("Only queued tasks");
    } finally {
      store.close();
    }
  });

  it("bootstraps once and preserves the setup link across an interrupted first start", () => {
    const { dir, store } = open();
    const token = store.setupToken;
    expect(token).not.toBeNull();
    store.close();
    const restarted = new HubStore(dir);
    expect(restarted.setupToken).toBe(token);
    const admin = restarted.bootstrap(token!, "Engineering", "github.com/example/repo", "Alice");
    expect(restarted.authenticate(admin.credential).role).toBe("admin");
    expect(() => restarted.bootstrap(token!, "Other", "repo", "Bob")).toThrow();
    restarted.close();
    const configured = new HubStore(dir);
    expect(configured.setupToken).toBeNull();
    configured.close();
  });

  it("persists admin repository edits without changing membership or coordination history", () => {
    const { dir, store } = open();
    const admin = store.bootstrap(store.setupToken!, "Engineering", "old-repo", "Alice");
    const alice = store.authenticate(admin.credential);
    const bob = store.join(store.createInvite(alice, admin.team.id).token, "Bob");
    const member = store.authenticate(bob.credential);
    store.publish(alice, { type: "post_note", text: "Keep this note" });
    expect(() => store.updateRepo(member, "unauthorized-repo")).toThrow("Admin required");
    for (const invalid of ["", "   ", "x".repeat(257)]) {
      expect(() => store.updateRepo(alice, invalid)).toThrow("Invalid repository");
    }
    expect(store.snapshot(alice, new Set()).team.repo).toBe("old-repo");
    store.updateRepo(alice, " https://github.com/example/new-repo ");
    store.close();
    const reopened = new HubStore(dir);
    try {
      const snapshot = reopened.snapshot(reopened.authenticate(bob.credential), new Set());
      expect(snapshot.team).toEqual({
        id: admin.team.id,
        name: admin.team.name,
        repo: "https://github.com/example/new-repo",
        baseBranch: null,
      });
      expect(snapshot.members).toHaveLength(2);
      expect(snapshot.notes[0]?.text).toBe("Keep this note");
    } finally {
      reopened.close();
    }
  });

  it("uses expiring single-use invites and revocable credentials", () => {
    const { store } = open();
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const adminMember = store.authenticate(admin.credential);
    const invite = store.createInvite(adminMember, admin.team.id);
    const joined = store.join(invite.token, "Bob");
    expect(() => store.join(invite.token, "Eve")).toThrow();
    expect(store.authenticate(joined.credential).name).toBe("Bob");
    const revoked = store.createInvite(adminMember, admin.team.id);
    store.revokeInvite(adminMember, admin.team.id, revoked.id);
    expect(() => store.join(revoked.token, "Eve")).toThrow();
    store.removeMember(adminMember, admin.team.id, joined.memberId);
    expect(() => store.authenticate(joined.credential)).toThrow();
    store.close();
  });

  it("keeps file claims exclusive and teammate tasks suggested until a member accepts", () => {
    const { store } = open();
    const admin = store.bootstrap(
      store.setupToken!,
      "Engineering",
      "github.com/example/repo",
      "Alice",
    );
    const alice = store.authenticate(admin.credential);
    const bob = store.join(store.createInvite(alice, admin.team.id).token, "Bob");
    const bobMember = store.authenticate(bob.credential);
    store.publish(alice, { type: "claim_files", paths: ["src/api.ts"] });
    expect(() =>
      store.publish(bobMember, { type: "claim_files", paths: ["src/api.ts"] }),
    ).toThrow();
    store.publish(alice, {
      type: "post_task",
      assigneeId: bob.memberId,
      text: "Update the client",
      contract: null,
    });
    const before = store.snapshot(bobMember, new Set()).tasks[0];
    expect(before?.status).toBe("suggested");
    expect(() => store.decideTask(alice, before!.id, "accepted")).toThrow();
    store.decideTask(bobMember, before!.id, "accepted");
    expect(store.snapshot(bobMember, new Set()).tasks[0]?.status).toBe("accepted");
    store.close();
  });
  it("routes tasks with a pinned contract and keeps each member's domains their own", () => {
    const { dir, store } = open();
    const admin = store.bootstrap(store.setupToken!, "Engineering", "repo", "Alice");
    const alice = store.authenticate(admin.credential);
    const bob = store.join(store.createInvite(alice, admin.team.id).token, "Bob");
    const bobMember = store.authenticate(bob.credential);
    store.publish(bobMember, { type: "set_domains", domains: ["apps/api/**", "apps/api/**"] });
    const contract = {
      branch: "contract/login-api",
      path: "api/auth.openapi.yaml",
      sha: "a".repeat(40),
    };
    store.publish(alice, {
      type: "post_task",
      assigneeId: bob.memberId,
      text: "Build the login API",
      contract,
    });
    store.close();
    const reopened = new HubStore(dir);
    try {
      const snapshot = reopened.snapshot(reopened.authenticate(admin.credential), new Set());
      expect(snapshot.members.find((m) => m.id === bob.memberId)?.domains).toEqual(["apps/api/**"]);
      expect(snapshot.members.find((m) => m.id === alice.id)?.domains).toEqual([]);
      expect(snapshot.tasks[0]?.contract).toEqual(contract);
    } finally {
      reopened.close();
    }
  });

  it("adds new columns to a hub database created before domains and contracts", () => {
    const { dir, store } = open();
    const admin = store.bootstrap(store.setupToken!, "Engineering", "repo", "Alice");
    const alice = store.authenticate(admin.credential);
    store.publish(alice, { type: "post_task", assigneeId: null, text: "Old task", contract: null });
    store.publish(alice, {
      type: "publish_summary",
      branch: "main",
      files: [],
      description: "Old summary",
    });
    store.close();
    const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "hub.sqlite"));
    db.exec(
      "ALTER TABLE members DROP COLUMN domains_json; ALTER TABLE tasks DROP COLUMN contract_json; ALTER TABLE tasks DROP COLUMN contract_awaiting; ALTER TABLE tasks DROP COLUMN thread_id; ALTER TABLE tasks DROP COLUMN result_json; ALTER TABLE summaries DROP COLUMN task_id; ALTER TABLE tasks DROP COLUMN contract_baseline_json; ALTER TABLE tasks DROP COLUMN contract_check_json; ALTER TABLE tasks DROP COLUMN agreed_contract_sha; DROP TABLE team_base_branches;",
    );
    db.close();
    const migrated = new HubStore(dir);
    try {
      const snapshot = migrated.snapshot(migrated.authenticate(admin.credential), new Set());
      expect(snapshot.members[0]?.domains).toEqual([]);
      expect(snapshot.tasks[0]).toMatchObject({
        text: "Old task",
        contract: null,
        contractAwaiting: null,
        threadId: null,
        result: null,
      });
      expect(snapshot.summaries[0]).toMatchObject({ description: "Old summary", taskId: null });
      expect(snapshot.team.baseBranch).toBeNull();
      // A contract task without a pinned base is checked and accepted, pinning the base.
      const member = migrated.authenticate(admin.credential);
      migrated.publish(member, {
        type: "post_task",
        assigneeId: null,
        text: "Old contract",
        contract: { branch: "c", path: "api.yaml", sha: sha("a") },
      });
      const old = () => migrated.snapshot(member, new Set()).tasks.find((x) => x.contract)!;
      const base = { kind: "base_branch", branch: "main", sha: sha("1") } as const;
      migrated.publish(member, {
        type: "record_contract_check",
        taskId: old().id,
        check: checkFor(sha("a"), "compatible", base),
      });
      expect(old().contractBaseline).toEqual(base);
      migrated.decideTask(member, old().id, "accepted");
      expect(migrated.snapshot(member, new Set()).tasks.find((x) => x.contract)?.status).toBe(
        "accepted",
      );
    } finally {
      migrated.close();
    }
  });

  it("only lets the assignee accept a contract both sides agreed to", () => {
    const { store } = open();
    const admin = store.bootstrap(store.setupToken!, "Engineering", "repo", "Alice");
    const alice = store.authenticate(admin.credential);
    const bob = store.authenticate(
      store.join(store.createInvite(alice, admin.team.id).token, "Bob").credential,
    );
    const carol = store.authenticate(
      store.join(store.createInvite(alice, admin.team.id).token, "Carol").credential,
    );
    const contract = { branch: "contract/login-api", path: "api/auth.yaml", sha: "a".repeat(40) };
    store.publish(alice, { type: "post_task", assigneeId: bob.id, text: "Login API", contract });
    const task = () => store.snapshot(alice, new Set()).tasks[0]!;
    expect(task().contractAwaiting).toBe("assignee");

    // Bob revises; now Alice has to agree before Bob can accept.
    store.publish(bob, { type: "revise_contract", taskId: task().id, sha: "b".repeat(40) });
    expect(task()).toMatchObject({
      contract: { ...contract, sha: "b".repeat(40) },
      contractAwaiting: "author",
    });
    expect(() => store.decideTask(bob, task().id, "accepted")).toThrow(/waiting on/);
    expect(() =>
      store.publish(carol, { type: "agree_contract", taskId: task().id, sha: "b".repeat(40) }),
    ).toThrow(/author or assignee/);
    expect(() =>
      store.publish(bob, { type: "agree_contract", taskId: task().id, sha: "b".repeat(40) }),
    ).toThrow(/not waiting on you/);
    expect(() =>
      store.publish(alice, { type: "agree_contract", taskId: task().id, sha: "a".repeat(40) }),
    ).toThrow(/changed/);

    store.publish(alice, { type: "agree_contract", taskId: task().id, sha: "b".repeat(40) });
    expect(task().contractAwaiting).toBeNull();
    store.publish(alice, {
      type: "record_contract_check",
      taskId: task().id,
      check: checkFor(sha("b"), "unsupported"),
    });
    store.decideTask(bob, task().id, "accepted");
    expect(task()).toMatchObject({ status: "accepted", contract: { sha: "b".repeat(40) } });
    expect(() =>
      store.publish(alice, { type: "revise_contract", taskId: task().id, sha: "c".repeat(40) }),
    ).toThrow(/unavailable/);
    store.close();
  });
});

describe("contract compatibility checks", () => {
  const base = { kind: "base_branch", branch: "main", sha: sha("1") } as const;
  const setup = () => {
    const { store } = open();
    const alice = store.authenticate(
      store.bootstrap(store.setupToken!, "Team", "repo", "Alice").credential,
    );
    const bob = store.authenticate(
      store.join(store.createInvite(alice, alice.team_id).token, "Bob").credential,
    );
    store.publish(alice, {
      type: "post_task",
      assigneeId: bob.id,
      text: "Build API",
      contract: {
        branch: "contract/api",
        path: "api/openapi.yaml",
        sha: sha("a"),
        base: { branch: "main", sha: sha("1") },
      },
    });
    const task = () => store.snapshot(alice, new Set()).tasks[0]!;
    const record = (who: typeof alice, check: TeamHubContractCheck) =>
      store.publish(who, { type: "record_contract_check", taskId: task().id, check });
    return { store, alice, bob, task, record };
  };

  it("records a current check as the publishing member and refuses stale ones", () => {
    const { store, alice, bob, task, record } = setup();
    expect(task().contractBaseline).toEqual(base);
    expect(task().contractCheck).toBeNull();
    expect(() => record(bob, checkFor(sha("b"), "compatible", base))).toThrow(/older contract/);
    expect(() => record(bob, checkFor(sha("a"), "compatible", { ...base, sha: sha("2") }))).toThrow(
      /older contract/,
    );
    expect(() => record(bob, checkFor(sha("a"), "compatible", null))).toThrow(/older contract/);
    record(bob, checkFor(sha("a"), "compatible", base));
    expect(task().contractCheck).toMatchObject({ status: "compatible", checkedBy: bob.id });
    const first = task().contractCheck!.checkedAt;
    expect(first).toBeGreaterThan(0);
    // Same result again is a no-op, so the first publisher stays recorded.
    record(alice, checkFor(sha("a"), "compatible", base));
    expect(task().contractCheck).toMatchObject({ checkedBy: bob.id, checkedAt: first });
    // An unavailable result can be replaced by a rerun.
    record(alice, checkFor(sha("a"), "unavailable", base));
    expect(task().contractCheck?.status).toBe("compatible");
    store.close();
  });

  it("replaces an unavailable result on retry", () => {
    const { store, alice, bob, task, record } = setup();
    record(alice, checkFor(sha("a"), "unavailable", base));
    record(bob, checkFor(sha("a"), "new_api", base));
    expect(task().contractCheck).toMatchObject({ status: "new_api", checkedBy: bob.id });
    store.close();
  });

  it("clears the check on revision and moves the baseline only after agreement and a passing check", () => {
    const { store, alice, bob, task, record } = setup();
    // Not yet agreed by both sides: the passing check alone does not promote.
    record(bob, checkFor(sha("a"), "compatible", base));
    store.publish(bob, { type: "revise_contract", taskId: task().id, sha: sha("b") });
    expect(task().contractCheck).toBeNull();
    expect(task().contractBaseline).toEqual(base);
    record(bob, checkFor(sha("b"), "compatible", base));
    store.publish(alice, { type: "agree_contract", taskId: task().id, sha: sha("b") });
    // Agreed and passing: the next revision compares against sha b.
    store.publish(alice, { type: "revise_contract", taskId: task().id, sha: sha("c") });
    expect(task().contractCheck).toBeNull();
    expect(task().contractBaseline).toEqual({
      kind: "agreed",
      branch: "contract/api",
      sha: sha("b"),
    });
    // A breaking c is never agreed, so d still compares against b.
    record(alice, checkFor(sha("c"), "breaking", task().contractBaseline));
    store.publish(bob, { type: "agree_contract", taskId: task().id, sha: sha("c") });
    store.publish(bob, { type: "revise_contract", taskId: task().id, sha: sha("d") });
    expect(task().contractBaseline).toEqual({
      kind: "agreed",
      branch: "contract/api",
      sha: sha("b"),
    });
    store.close();
  });

  it("promotes a check recorded after agreement and refuses checks for the old baseline", () => {
    const { store, alice, bob, task, record } = setup();
    store.publish(bob, { type: "agree_contract", taskId: task().id, sha: sha("a") });
    record(bob, checkFor(sha("a"), "compatible", base));
    store.publish(alice, { type: "revise_contract", taskId: task().id, sha: sha("b") });
    const agreed = { kind: "agreed", branch: "contract/api", sha: sha("a") } as const;
    expect(task().contractBaseline).toEqual(agreed);
    expect(() => record(bob, checkFor(sha("b"), "compatible", base))).toThrow(/older contract/);
    record(bob, checkFor(sha("b"), "compatible", agreed));
    store.close();
  });

  it("refuses checks while an automatic start is reserved", () => {
    const { store, alice, bob, task, record } = setup();
    store.publish(bob, { type: "set_domains", domains: ["api/**"] });
    store.publish(bob, {
      type: "set_auto_accept",
      policy: { trustedAuthorIds: [alice.id], remainingStarts: 1 },
    });
    store.publish(bob, { type: "agree_contract", taskId: task().id, sha: sha("a") });
    record(bob, checkFor(sha("a"), "compatible", base));
    expect(store.reserveAutoStart(bob, task().id, "t", sha("a"))).toBe(true);
    expect(() => record(alice, checkFor(sha("a"), "breaking", base))).toThrow(
      /starting automatically/,
    );
    store.close();
  });

  it("blocks manual acceptance until the current check passes", () => {
    const { store, alice, bob, task, record } = setup();
    const blocked = /compatibility check has not passed/;
    expect(() => store.decideTask(bob, task().id, "accepted")).toThrow(blocked);
    for (const status of ["unavailable", "breaking", "invalid"] as const) {
      record(bob, checkFor(sha("a"), status, base));
      expect(() => store.decideTask(bob, task().id, "accepted")).toThrow(blocked);
    }
    record(bob, checkFor(sha("a"), "breaking", base));
    // A revision makes the old result stale even if it was passing.
    store.publish(bob, { type: "revise_contract", taskId: task().id, sha: sha("b") });
    store.publish(alice, { type: "agree_contract", taskId: task().id, sha: sha("b") });
    expect(() => store.decideTask(bob, task().id, "accepted")).toThrow(blocked);
    store.close();
  });

  it.each(["compatible", "new_api", "unsupported"] as const)(
    "allows acceptance when %s",
    (status) => {
      const { store, bob, task, record } = setup();
      record(bob, checkFor(sha("a"), status, base));
      store.decideTask(bob, task().id, "accepted");
      expect(task().status).toBe("accepted");
      store.close();
    },
  );

  it("never gates dismissal or tasks without a contract", () => {
    const { store, alice, bob, task } = setup();
    const contractTaskId = task().id;
    store.publish(alice, { type: "post_task", assigneeId: bob.id, text: "Note", contract: null });
    const note = store.snapshot(alice, new Set()).tasks.find((t) => t.contract === null)!;
    store.decideTask(bob, note.id, "accepted");
    store.decideTask(bob, contractTaskId, "dismissed");
    expect(
      store.snapshot(alice, new Set()).tasks.find((t) => t.id === contractTaskId)?.status,
    ).toBe("dismissed");
    store.close();
  });

  it("does not reserve an automatic start while the check is blocked", () => {
    const { store, alice, bob, task, record } = setup();
    store.publish(bob, { type: "set_domains", domains: ["api/**"] });
    store.publish(bob, {
      type: "set_auto_accept",
      policy: { trustedAuthorIds: [alice.id], remainingStarts: 1 },
    });
    store.publish(bob, { type: "agree_contract", taskId: task().id, sha: sha("a") });
    expect(store.reserveAutoStart(bob, task().id, "t1", sha("a"))).toBe(false);
    record(bob, checkFor(sha("a"), "unavailable", base));
    expect(store.reserveAutoStart(bob, task().id, "t2", sha("a"))).toBe(false);
    record(bob, checkFor(sha("a"), "compatible", base));
    expect(store.reserveAutoStart(bob, task().id, "t3", sha("a"))).toBe(true);
    store.close();
  });

  it("keeps a blocking result for the same commits until a revision clears it", () => {
    const { store, bob, task, record } = setup();
    record(bob, checkFor(sha("a"), "breaking", base));
    record(bob, checkFor(sha("a"), "compatible", base));
    expect(task().contractCheck?.status).toBe("breaking");
    expect(() => store.decideTask(bob, task().id, "accepted")).toThrow(/has not passed/);
    store.close();
  });

  it("keeps opt-ins when only the base branch changes", () => {
    const { store, alice, bob } = setup();
    const policy = { trustedAuthorIds: [alice.id], remainingStarts: 2 };
    store.publish(bob, { type: "set_auto_accept", policy });
    const remaining = () =>
      store.snapshot(bob, new Set()).members.find((m) => m.id === bob.id)?.autoAccept;
    expect(store.updateRepo(alice, "repo", "develop")).toBe(false);
    expect(remaining()).toEqual(policy);
    expect(store.updateRepo(alice, "other-repo")).toBe(true);
    expect(remaining()?.remainingStarts).toBe(0);
    store.close();
  });

  it("stores the team base branch, keeps it when omitted, and validates names", () => {
    const { store, alice } = setup();
    const baseBranch = () => store.snapshot(alice, new Set()).team.baseBranch;
    expect(baseBranch()).toBeNull();
    store.updateRepo(alice, "repo", "release/1.x");
    expect(baseBranch()).toBe("release/1.x");
    store.updateRepo(alice, "repo");
    expect(baseBranch()).toBe("release/1.x");
    for (const bad of ["", "-x", "/x", "a..b", "a b", "a".repeat(257)]) {
      expect(() => store.updateRepo(alice, "repo", bad)).toThrow("Invalid base branch");
    }
    store.updateRepo(alice, "repo", null);
    expect(baseBranch()).toBeNull();
    store.close();
  });
});

describe("automatic team task allowances", () => {
  const setup = () => {
    const { dir, store } = open();
    const alice = store.authenticate(
      store.bootstrap(store.setupToken!, "Team", "repo", "Alice").credential,
    );
    const bob = store.authenticate(
      store.join(store.createInvite(alice, alice.team_id).token, "Bob").credential,
    );
    store.publish(bob, { type: "set_domains", domains: ["api/**"] });
    const arm = (remainingStarts = 3) =>
      store.publish(bob, {
        type: "set_auto_accept",
        policy: { trustedAuthorIds: [alice.id], remainingStarts },
      });
    const post = (path: string | null = "api/auth.yaml") => {
      store.publish(alice, {
        type: "post_task",
        assigneeId: bob.id,
        text: "Build API",
        contract: path === null ? null : { path, branch: "contract/api", sha: "a".repeat(40) },
      });
      const id = store.snapshot(bob, new Set()).tasks.find((t) => !ids.has(t.id))!.id;
      if (path !== null) {
        store.publish(bob, {
          type: "record_contract_check",
          taskId: id,
          check: checkFor(sha("a"), "compatible"),
        });
      }
      return id;
    };
    const ids = new Set<string>();
    const task = (path?: string | null) => {
      const id = post(path);
      ids.add(id);
      return id;
    };
    return { dir, store, alice, bob, arm, task };
  };

  it("defaults off and only reserves trusted assigned contract work in owned areas", () => {
    const { store, alice, bob, arm, task } = setup();
    const valid = task();
    expect(store.reserveAutoStart(bob, valid, "off", "a".repeat(40))).toBe(false);
    arm();
    expect(store.reserveAutoStart(bob, task(null), "note", "a".repeat(40))).toBe(false);
    expect(store.reserveAutoStart(bob, task("web/ui.yaml"), "outside", "a".repeat(40))).toBe(false);
    expect(
      store.reserveAutoStart(bob, task("api/../private.yaml"), "traversal", "a".repeat(40)),
    ).toBe(false);
    store.publish(bob, {
      type: "set_auto_accept",
      policy: { trustedAuthorIds: [], remainingStarts: 3 },
    });
    expect(store.reserveAutoStart(bob, valid, "untrusted", "a".repeat(40))).toBe(false);
    arm();
    store.publish(bob, { type: "revise_contract", taskId: valid, sha: "b".repeat(40) });
    expect(store.reserveAutoStart(bob, valid, "pending", "a".repeat(40))).toBe(false);
    store.publish(alice, { type: "agree_contract", taskId: valid, sha: "b".repeat(40) });
    expect(store.reserveAutoStart(bob, valid, "stale", "a".repeat(40))).toBe(false);
    expect(store.reserveAutoStart(bob, valid, "unchecked", "b".repeat(40))).toBe(false);
    store.publish(bob, {
      type: "record_contract_check",
      taskId: valid,
      check: checkFor(sha("b"), "compatible"),
    });
    expect(store.reserveAutoStart(bob, valid, "agreed", "b".repeat(40))).toBe(true);
    expect(() =>
      store.publish(alice, { type: "revise_contract", taskId: valid, sha: "c".repeat(40) }),
    ).toThrow("starting automatically");
    store.close();
  });

  it("persists spent attempts, prevents duplicate starts, and shares one active slot across connections", () => {
    const { dir, store, bob, arm, task } = setup();
    arm(2);
    const first = task(),
      second = task(),
      third = task();
    expect(store.reserveAutoStart(bob, first, "first", "a".repeat(40))).toBe(true);
    expect(store.reserveAutoStart(bob, first, "duplicate", "a".repeat(40))).toBe(false);
    expect(store.reserveAutoStart(bob, second, "busy", "a".repeat(40))).toBe(false);
    expect(() => store.decideTask(bob, first, "accepted", ThreadId.make("manual"))).toThrow();
    expect(store.releaseAutoStart(bob, first, "wrong-token")).toBe(false);
    expect(store.releaseAutoStart(bob, first, "first")).toBe(true);
    expect(store.reserveAutoStart(bob, first, "retry", "a".repeat(40))).toBe(false);
    expect(store.reserveAutoStart(bob, second, "second", "a".repeat(40))).toBe(true);
    store.decideTask(bob, second, "accepted", ThreadId.make("auto-thread"), "second");
    expect(store.reserveAutoStart(bob, third, "exhausted", "a".repeat(40))).toBe(false);
    store.close();
    const reopened = new HubStore(dir);
    expect(
      reopened.snapshot(bob, new Set()).members.find((m) => m.id === bob.id)?.autoAccept
        ?.remainingStarts,
    ).toBe(0);
    expect(reopened.reserveAutoStart(bob, first, "restart", "a".repeat(40))).toBe(false);
    reopened.close();
  });

  it("holds the active slot until completion even while unused allowance remains", () => {
    const { store, bob, arm, task } = setup();
    arm();
    const first = task(),
      second = task();
    expect(store.reserveAutoStart(bob, first, "first", "a".repeat(40))).toBe(true);
    store.decideTask(bob, first, "accepted", ThreadId.make("auto-thread"), "first");
    expect(store.snapshot(bob, new Set()).tasks.find((t) => t.id === first)?.autoStarted).toBe(
      true,
    );
    expect(store.reserveAutoStart(bob, second, "busy", "a".repeat(40))).toBe(false);
    store.publish(bob, {
      type: "complete_task",
      taskId: first,
      result: { branch: "work/api", sha: "b".repeat(40), description: "Ready" },
    });
    expect(store.reserveAutoStart(bob, second, "next", "a".repeat(40))).toBe(true);
    store.close();
  });

  it("does not refill on completion and clears opt-in when the repository changes", () => {
    const { store, alice, bob, arm, task } = setup();
    arm(1);
    const first = task(),
      second = task();
    expect(store.reserveAutoStart(bob, first, "first", "a".repeat(40))).toBe(true);
    store.decideTask(bob, first, "accepted", ThreadId.make("auto-thread"), "first");
    store.publish(bob, {
      type: "complete_task",
      taskId: first,
      result: { branch: "work/api", sha: "b".repeat(40), description: "Ready" },
    });
    expect(store.reserveAutoStart(bob, second, "loop", "a".repeat(40))).toBe(false);
    arm();
    store.updateRepo(alice, "another-repo");
    expect(store.reserveAutoStart(bob, second, "new-repo", "a".repeat(40))).toBe(false);
    store.close();
  });

  it("lets a member dismiss a stranded reservation and turn off future starts", () => {
    const { store, bob, arm, task } = setup();
    arm();
    const first = task(),
      second = task();
    expect(store.reserveAutoStart(bob, first, "stranded", "a".repeat(40))).toBe(true);
    store.decideTask(bob, first, "dismissed");
    expect(store.reserveAutoStart(bob, second, "next", "a".repeat(40))).toBe(true);
    store.releaseAutoStart(bob, second, "next");
    arm(0);
    expect(store.reserveAutoStart(bob, task(), "disabled", "a".repeat(40))).toBe(false);
    store.close();
  });
});
