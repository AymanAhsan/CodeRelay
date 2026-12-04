import { describe, expect, it } from "@effect/vitest";
import { stringify } from "yaml";
import { compareOpenApiSpecs } from "./openApiCompatibility.ts";

const operation = (schema: unknown, extra: Record<string, unknown> = {}) => ({
  parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
  responses: {
    "200": { description: "ok", content: { "application/json": { schema } } },
    "404": { description: "missing" },
  },
  ...extra,
});

const userSchema = (idField: string) => ({
  type: "object",
  properties: { [idField]: { type: "string" }, name: { type: "string" } },
});

const spec = (overrides: { users?: unknown; extraPaths?: Record<string, unknown> } = {}) => ({
  openapi: "3.0.3",
  info: { title: "Users", version: "1.0.0" },
  paths: {
    "/users/{id}": { get: operation(overrides.users ?? userSchema("userId")) },
    ...overrides.extraPaths,
  },
});

const yaml = (path: string, document: unknown) => ({ path, content: stringify(document) });
const baseline = yaml("api/users.yaml", spec());

describe("compareOpenApiSpecs", () => {
  it("accepts an additive change", async () => {
    const result = await compareOpenApiSpecs({
      proposed: yaml(
        "api/users.yaml",
        spec({
          users: {
            ...userSchema("userId"),
            properties: { ...userSchema("userId").properties, email: { type: "string" } },
          },
          extraPaths: { "/health": { get: { responses: { "200": { description: "ok" } } } } },
        }),
      ),
      baseline,
    });
    expect(result).toEqual({
      status: "compatible",
      format: "openapi-yaml",
      findings: [],
      error: null,
    });
  });

  it("names the renamed response field and suggests keeping it", async () => {
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", spec({ users: userSchema("id") })),
      baseline,
    });
    expect(result.status).toBe("breaking");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      code: "response.body.scope.add",
      endpoint: "GET /users/{id}",
      field: "userId",
      location: "paths./users/{id}.get.responses.200.content.application/json.schema",
      change: "Response field `userId` was removed and `id` was added",
      impact: "Callers that read `userId` get undefined",
    });
    expect(result.findings[0]!.suggestion).toBe("Keep `userId` and add `id` alongside it");
  });

  it("reports a removed endpoint", async () => {
    const proposed = spec();
    delete (proposed.paths as Record<string, unknown>)["/users/{id}"];
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", { ...proposed, paths: { "/other": {} } }),
      baseline,
    });
    expect(result.status).toBe("breaking");
    expect(result.findings[0]).toMatchObject({
      code: "path.remove",
      endpoint: "/users/{id}",
      suggestion: "Keep `/users/{id}` and add the new endpoint alongside it",
    });
  });

  it("reports a new required request field and a new required parameter", async () => {
    const withBody = (required: string[], extra: unknown[] = []) => ({
      openapi: "3.0.3",
      info: { title: "Users", version: "1.0.0" },
      paths: {
        "/users": {
          post: {
            parameters: extra,
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    ...(required.length > 0 ? { required } : {}),
                    properties: { name: { type: "string" }, email: { type: "string" } },
                  },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const result = await compareOpenApiSpecs({
      proposed: yaml(
        "api/users.yaml",
        withBody(
          ["email"],
          [{ name: "tenant", in: "query", required: true, schema: { type: "string" } }],
        ),
      ),
      baseline: yaml("api/users.yaml", withBody([])),
    });
    expect(result.status).toBe("breaking");
    const email = result.findings.find((finding) => finding.field === "email");
    expect(email).toMatchObject({
      endpoint: "POST /users",
      suggestion: "Make `email` optional or give it a default",
    });
    expect(result.findings.find((finding) => finding.field === "tenant")).toMatchObject({
      code: "request.parameter.required.add",
      endpoint: "POST /users",
    });
  });

  it("caps findings", async () => {
    const many = (count: number) =>
      spec({
        extraPaths: Object.fromEntries(
          Array.from({ length: count }, (_, index) => [
            `/p${index}`,
            { get: { responses: { "200": { description: "ok" } } } },
          ]),
        ),
      });
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", spec()),
      baseline: yaml("api/users.yaml", many(60)),
    });
    expect(result.status).toBe("breaking");
    expect(result.findings).toHaveLength(20);
  });

  it("marks malformed YAML invalid", async () => {
    const result = await compareOpenApiSpecs({
      proposed: { path: "api/users.yaml", content: "openapi: [3.0.3\npaths: {" },
      baseline,
    });
    expect(result.status).toBe("invalid");
    expect(result.error).toContain("api/users.yaml could not be parsed");
  });

  it("marks an invalid OpenAPI document invalid", async () => {
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", { openapi: "3.0.3", info: "nope", paths: {} }),
      baseline,
    });
    expect(result.status).toBe("invalid");
    expect(result.error).toContain("not a valid OpenAPI document");
  });

  it("names the baseline when it is the invalid one", async () => {
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", spec()),
      baseline: { path: "api/users.yaml", content: "openapi: [3.0.3\npaths: {" },
    });
    expect(result.status).toBe("unavailable");
    expect(result.error).toContain("The baseline spec at");
  });

  it("treats a missing baseline as a new API when the proposal is valid", async () => {
    expect(
      await compareOpenApiSpecs({ proposed: yaml("api/users.yaml", spec()), baseline: null }),
    ).toEqual({ status: "new_api", format: "openapi-yaml", findings: [], error: null });
  });

  it("rejects an invalid proposal even without a baseline", async () => {
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", { openapi: "3.0.3", info: "nope", paths: {} }),
      baseline: null,
    });
    expect(result.status).toBe("invalid");
  });

  it("leaves other files to the existing review flow", async () => {
    for (const proposed of [
      { path: "docs/api.md", content: "# API" },
      { path: "config/app.yaml", content: "name: app\n" },
    ]) {
      const result = await compareOpenApiSpecs({ proposed, baseline: null });
      expect(result.status).toBe("unsupported");
    }
  });

  it("compares JSON specs", async () => {
    const json = (document: unknown) => ({
      path: "api/users.json",
      content: JSON.stringify(document),
    });
    const result = await compareOpenApiSpecs({
      proposed: json(spec({ users: userSchema("id") })),
      baseline: json(spec()),
    });
    expect(result.format).toBe("openapi-json");
    expect(result.status).toBe("breaking");
    expect(result.findings[0]!.field).toBe("userId");
  });

  it("leaves OpenAPI 3.1 to the review flow when there is nothing checkable to compare", async () => {
    const proposed = yaml("api/users.yaml", { ...spec(), openapi: "3.1.0" });
    expect((await compareOpenApiSpecs({ proposed, baseline: null })).status).toBe("unsupported");
    const baseline31 = yaml("api/users.yaml", { ...spec(), openapi: "3.1.0" });
    expect((await compareOpenApiSpecs({ proposed, baseline: baseline31 })).status).toBe(
      "unsupported",
    );
  });

  it("does not let a format change skip the check against a checkable baseline", async () => {
    const moved = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", { ...spec(), openapi: "3.1.0" }),
      baseline,
    });
    expect(moved.status).toBe("breaking");
    expect(moved.findings).toHaveLength(1);
    expect(moved.findings[0]).toMatchObject({
      code: "spec.format.changed",
      endpoint: null,
      field: null,
      change: "The spec moved from OpenAPI 3.0.3 to 3.1.0",
      impact: "Compatibility with existing callers can't be verified",
      suggestion:
        "Keep the spec on 3.0.3 for this change, and migrate the format in a separate change",
    });
    const notSpec = await compareOpenApiSpecs({
      proposed: { path: "api/users.yaml", content: "name: app\n" },
      baseline,
    });
    expect(notSpec.status).toBe("breaking");
    expect(notSpec.findings[0]!.change).toContain("no longer an OpenAPI document");
  });

  it("does not follow references to other files", async () => {
    const proposed = yaml("api/users.yaml", {
      ...spec(),
      paths: { "/x": { $ref: "../../secret.yaml#/paths/x" } },
    });
    expect((await compareOpenApiSpecs({ proposed, baseline })).status).toBe("breaking");
    expect((await compareOpenApiSpecs({ proposed, baseline: null })).status).toBe("unsupported");
  });

  it("reports a parameter that became required", async () => {
    const withParam = (required: boolean) => ({
      openapi: "3.0.3",
      info: { title: "Users", version: "1.0.0" },
      paths: {
        "/users": {
          get: {
            parameters: [{ name: "tenant", in: "query", required, schema: { type: "string" } }],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", withParam(true)),
      baseline: yaml("api/users.yaml", withParam(false)),
    });
    expect(result.status).toBe("breaking");
    expect(result.findings[0]).toMatchObject({ field: "tenant", endpoint: "GET /users" });
    expect(result.findings[0]!.change).toContain("now required");
  });

  it("blocks as unavailable when the baseline is not a valid document", async () => {
    const invalidBaseline = yaml("api/users.yaml", { openapi: "3.0.3", info: "nope", paths: {} });
    for (const broken of [
      { ...invalidBaseline, ref: "abc123def456" },
      { path: "api/users.yaml", ref: "abc123def456", content: "openapi: [3.0.3\npaths: {" },
    ]) {
      const result = await compareOpenApiSpecs({
        proposed: yaml("api/users.yaml", spec()),
        baseline: broken,
      });
      expect(result.status).toBe("unavailable");
      expect(result.error).toContain(
        "The baseline spec at abc123def456 is not a valid OpenAPI document, so compatibility could not be checked:",
      );
    }
  });

  it("validates the proposed spec first even when the baseline is invalid", async () => {
    const result = await compareOpenApiSpecs({
      proposed: yaml("api/users.yaml", { openapi: "3.0.3", info: "nope", paths: {} }),
      baseline: { path: "api/users.yaml", content: "openapi: [3.0.3\npaths: {" },
    });
    expect(result.status).toBe("invalid");
    expect(result.error).toContain("not a valid OpenAPI document");
  });
});
