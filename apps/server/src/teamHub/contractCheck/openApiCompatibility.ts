import type { TeamHubContractCheckFinding } from "@t3tools/contracts";
import SwaggerParser from "@apidevtools/swagger-parser";
import OpenApiDiff from "openapi-diff";
import { parse as parseYaml } from "yaml";

/**
 * Compares two OpenAPI documents. It answers "can a caller written against the baseline break?",
 * not "does an implementation match the spec". A contract test covers conformance.
 *
 * `openapi-diff` classifies the changes, but it reports at schema granularity (one finding for a
 * whole response body). The explainer below diffs the two schemas it points at to name the field,
 * and `openapi-diff` ignores parameters, so new required parameters are checked here too.
 */

export type OpenApiCompatibilityStatus =
  | "compatible"
  | "new_api"
  | "breaking"
  | "invalid"
  | "unavailable"
  | "unsupported";

export type OpenApiFormat = "openapi-yaml" | "openapi-json";

export interface OpenApiCompatibilityResult {
  readonly status: OpenApiCompatibilityStatus;
  readonly format: OpenApiFormat | null;
  readonly findings: ReadonlyArray<TeamHubContractCheckFinding>;
  readonly error: string | null;
}

export interface OpenApiSpecFile {
  /** Names the file in messages, e.g. a short commit sha. Defaults to `path`. */
  readonly ref?: string;
  readonly path: string;
  readonly content: string;
}

const MAX_FINDINGS = 20;
const MAX_TEXT = 500;
const MAX_DEPTH = 8;
const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

type Schema = { readonly [key: string]: unknown };

const isRecord = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const clip = (text: string, max = MAX_TEXT) => (text.length <= max ? text : text.slice(0, max));

const conciseError = (error: unknown) =>
  clip(
    (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim() ||
      "Unknown error",
    500,
  );

// --- Parsing and detection ---------------------------------------------------------------

type Detected =
  | { readonly kind: "unsupported"; readonly reason: string; readonly version?: string }
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "not_openapi" }
  | {
      readonly kind: "spec";
      readonly format: OpenApiFormat;
      readonly diffFormat: "swagger2" | "openapi3";
      readonly document: Schema;
    };

function detect(file: OpenApiSpecFile): Detected {
  const lower = file.path.toLowerCase();
  const isJson = lower.endsWith(".json");
  if (!isJson && !lower.endsWith(".yaml") && !lower.endsWith(".yml")) {
    return { kind: "unsupported", reason: `${file.path} is not a YAML or JSON file.` };
  }
  let document: unknown;
  try {
    document = parseYaml(file.content);
  } catch (cause) {
    return { kind: "invalid", reason: `${file.path} could not be parsed: ${conciseError(cause)}` };
  }
  if (!isRecord(document) || (!("openapi" in document) && !("swagger" in document))) {
    return { kind: "not_openapi" };
  }
  const format = isJson ? "openapi-json" : "openapi-yaml";
  const version = String(document.openapi ?? document.swagger);
  // openapi-diff cannot read 3.1 (or newer) documents. That is a limit of the checker, not a
  // defect in the spec, so such files fall back to the existing review flow instead of blocking.
  if (/^3\.0(\.|$)/.test(version)) {
    return { kind: "spec", format, diffFormat: "openapi3", document };
  }
  if (/^2\.0$/.test(version)) {
    return { kind: "spec", format, diffFormat: "swagger2", document };
  }
  return {
    kind: "unsupported",
    reason: `${file.path} uses OpenAPI ${version}; only 2.0 and 3.0 can be compared.`,
    version,
  };
}

/** `$ref`s to other files or URLs would make the checker read from disk or the network. */
function hasExternalRef(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (Array.isArray(value)) return value.some((item) => hasExternalRef(item, depth + 1));
  if (!isRecord(value)) return false;
  for (const [key, child] of Object.entries(value)) {
    if (key === "$ref" && typeof child === "string" && !child.startsWith("#")) return true;
    if (hasExternalRef(child, depth + 1)) return true;
  }
  return false;
}

async function validateSpec(file: OpenApiSpecFile, document: Schema) {
  try {
    const dereferenced = await SwaggerParser.validate(structuredClone(document) as never, {
      resolve: { external: false, http: false, file: false },
    });
    return { ok: true as const, dereferenced: dereferenced as unknown as Schema };
  } catch (cause) {
    return {
      ok: false as const,
      reason: conciseError(cause),
      error: `${file.path} is not a valid OpenAPI document: ${conciseError(cause)}`,
    };
  }
}

// --- Explainer ---------------------------------------------------------------------------

type Draft = Omit<TeamHubContractCheckFinding, "location" | "code"> & {
  readonly code?: string;
  readonly location?: string;
};

interface Operation {
  readonly path: string;
  readonly method: string | null;
}

/** `paths./users/{id}.get.responses.200...` -> `{ path: "/users/{id}", method: "GET" }`. */
function parseOperation(location: string): Operation {
  const rest = location.startsWith("paths.") ? location.slice("paths.".length) : location;
  const match = new RegExp(`\\.(${HTTP_METHODS.join("|")})(?=\\.|$)`).exec(rest);
  if (match === null) return { path: rest, method: null };
  return { path: rest.slice(0, match.index), method: match[1]!.toUpperCase() };
}

const endpointLabel = ({ path, method }: Operation) =>
  method === null ? path : `${method} ${path}`;

interface Shape {
  readonly properties: Map<string, unknown>;
  readonly required: Set<string>;
  type: string | null;
  items: unknown;
  enumValues: ReadonlyArray<unknown> | null;
}

/** The object shape of a schema, with `allOf` members merged in. */
function mergedShape(schema: unknown, depth = 0, shape?: Shape): Shape {
  const target: Shape = shape ?? {
    properties: new Map(),
    required: new Set(),
    type: null,
    items: null,
    enumValues: null,
  };
  if (!isRecord(schema) || depth > MAX_DEPTH) return target;
  if (typeof schema.type === "string") target.type = schema.type;
  if (Array.isArray(schema.enum)) target.enumValues = schema.enum;
  if (schema.items !== undefined) target.items = schema.items;
  if (isRecord(schema.properties)) {
    for (const [name, value] of Object.entries(schema.properties))
      target.properties.set(name, value);
  }
  if (Array.isArray(schema.required)) {
    for (const name of schema.required) if (typeof name === "string") target.required.add(name);
  }
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) mergedShape(part, depth + 1, target);
  }
  if (target.type === null && target.properties.size > 0) target.type = "object";
  return target;
}

type Direction = "response" | "request";

/**
 * Names what narrowed (request) or loosened (response) between two schemas. Request bodies break
 * when they demand more; response bodies break when they promise less.
 */
function explainSchemaChange(
  source: unknown,
  destination: unknown,
  direction: Direction,
  prefix = "",
  depth = 0,
): Draft[] {
  if (depth > MAX_DEPTH) return [];
  const from = mergedShape(source);
  const to = mergedShape(destination);
  const noun = direction === "response" ? "Response" : "Request";
  const out: Draft[] = [];

  if (from.type !== null && to.type !== null && from.type !== to.type) {
    const name = prefix.replace(/\.$/, "") || null;
    out.push({
      endpoint: null,
      field: name,
      change: `${noun} ${name ? `field \`${name}\`` : "body"} changed type from ${from.type} to ${to.type}`,
      impact:
        direction === "response"
          ? "Callers parse the old type and may fail on the new one"
          : "Callers that send the old type are rejected",
      suggestion: `Keep the ${from.type} type; add a new field for the ${to.type} value`,
    });
    return out;
  }

  if (direction === "response") {
    const removed = [...from.properties.keys()].filter((name) => !to.properties.has(name));
    const added = [...to.properties.keys()].filter((name) => !from.properties.has(name));
    const sameType = (a: string, b: string) => {
      const left = mergedShape(from.properties.get(a)).type;
      return left !== null && left === mergedShape(to.properties.get(b)).type;
    };
    if (removed.length === 1 && added.length === 1 && sameType(removed[0]!, added[0]!)) {
      const [old, replacement] = [`${prefix}${removed[0]}`, `${prefix}${added[0]}`];
      out.push({
        endpoint: null,
        field: old,
        change: `Response field \`${old}\` was removed and \`${replacement}\` was added`,
        impact: `Callers that read \`${old}\` get undefined`,
        suggestion: `Keep \`${old}\` and add \`${replacement}\` alongside it`,
      });
    } else {
      for (const name of removed) {
        const field = `${prefix}${name}`;
        out.push({
          endpoint: null,
          field,
          change: `Response field \`${field}\` was removed`,
          impact: `Callers that read \`${field}\` get undefined`,
          suggestion: `Keep \`${field}\` in the response`,
        });
      }
    }
    for (const name of from.required) {
      if (to.required.has(name) || !to.properties.has(name)) continue;
      const field = `${prefix}${name}`;
      out.push({
        endpoint: null,
        field,
        change: `Response field \`${field}\` is no longer always present`,
        impact: `Callers that assume \`${field}\` exists may get undefined`,
        suggestion: `Keep \`${field}\` required in the response`,
      });
    }
    if (from.enumValues !== null && to.enumValues !== null) {
      const fromValues = from.enumValues;
      const extra = to.enumValues.filter((value) => !fromValues.includes(value));
      if (extra.length > 0) {
        const name = prefix.replace(/\.$/, "") || null;
        out.push({
          endpoint: null,
          field: name,
          change: `Response ${name ? `field \`${name}\`` : "value"} can now be ${extra.map(String).join(", ")}`,
          impact: "Callers that switch over the known values may not handle the new ones",
          suggestion: "Keep the existing values and report new states in a separate field",
        });
      }
    }
  } else {
    for (const name of to.required) {
      if (from.required.has(name)) continue;
      const field = `${prefix}${name}`;
      out.push({
        endpoint: null,
        field,
        change: `Request field \`${field}\` is now required`,
        impact: `Callers that do not send \`${field}\` are rejected`,
        suggestion: `Make \`${field}\` optional or give it a default`,
      });
    }
    if (from.enumValues !== null && to.enumValues !== null) {
      const toValues = to.enumValues;
      const lost = from.enumValues.filter((value) => !toValues.includes(value));
      if (lost.length > 0) {
        const name = prefix.replace(/\.$/, "") || null;
        out.push({
          endpoint: null,
          field: name,
          change: `Request ${name ? `field \`${name}\`` : "value"} no longer accepts ${lost.map(String).join(", ")}`,
          impact: "Callers that send the removed values are rejected",
          suggestion: `Keep ${lost.map((value) => `\`${String(value)}\``).join(", ")} as accepted values`,
        });
      }
    }
  }

  for (const [name, child] of to.properties) {
    if (from.properties.has(name)) {
      out.push(
        ...explainSchemaChange(
          from.properties.get(name),
          child,
          direction,
          `${prefix}${name}.`,
          depth + 1,
        ),
      );
    }
  }
  if (from.items !== null && to.items !== null) {
    out.push(...explainSchemaChange(from.items, to.items, direction, `${prefix}[].`, depth + 1));
  }
  return out;
}

const GENERIC_IMPACT: Record<string, string> = {
  "path.remove": "Callers of this endpoint get 404",
  "method.remove": "Callers using this method get 405",
  "request.body.scope.remove": "Requests that were valid before may now be rejected",
  "response.body.scope.add": "Callers may receive a response they were not written to handle",
  "response.status-code.remove": "Callers that handle this status code never see it",
  "response.required.header.remove": "Callers that read this header get nothing",
  "response.optional.header.remove": "Callers that read this header get nothing",
};

/** Turns one `openapi-diff` breaking difference into findings a reviewer can act on. */
function explainDifference(difference: OpenApiDiff.DiffResult<"breaking">): Draft[] {
  const source = difference.sourceSpecEntityDetails[0];
  const destination = difference.destinationSpecEntityDetails[0];
  const location = (source ?? destination)?.location ?? "";
  const operation = parseOperation(location);
  const endpoint = endpointLabel(operation);
  const withEndpoint = (drafts: Draft[]) =>
    drafts.map((draft) => ({ ...draft, endpoint, location, code: difference.code }));

  switch (difference.code) {
    case "path.remove":
      return withEndpoint([
        {
          endpoint,
          field: null,
          change: `Endpoint \`${operation.path}\` was removed`,
          impact: `Callers of \`${operation.path}\` get 404`,
          suggestion: `Keep \`${operation.path}\` and add the new endpoint alongside it`,
        },
      ]);
    case "method.remove":
      return withEndpoint([
        {
          endpoint,
          field: null,
          change: `Operation \`${endpoint}\` was removed`,
          impact: `Callers of \`${endpoint}\` get 404 or 405`,
          suggestion: `Keep \`${endpoint}\` and add the new operation alongside it`,
        },
      ]);
    case "response.status-code.remove": {
      const status = location.split(".").at(-1) ?? "";
      return withEndpoint([
        {
          endpoint,
          field: status,
          change: `Response \`${status}\` was removed from \`${endpoint}\``,
          impact: GENERIC_IMPACT[difference.code]!,
          suggestion: `Keep the \`${status}\` response`,
        },
      ]);
    }
    case "response.body.scope.add":
    case "request.body.scope.remove": {
      const direction = difference.code === "response.body.scope.add" ? "response" : "request";
      const specific = explainSchemaChange(source?.value, destination?.value, direction);
      if (specific.length > 0) return withEndpoint(specific);
      break;
    }
    case "response.required.header.remove":
    case "response.optional.header.remove": {
      const header = location.split(".headers.").at(-1) ?? null;
      return withEndpoint([
        {
          endpoint,
          field: header,
          change: `Response header \`${header}\` was removed from \`${endpoint}\``,
          impact: GENERIC_IMPACT[difference.code]!,
          suggestion: `Keep the \`${header}\` header`,
        },
      ]);
    }
    default:
      break;
  }
  return withEndpoint([
    {
      endpoint,
      field: null,
      change: `Incompatible change at \`${location}\` (${difference.code})`,
      impact: GENERIC_IMPACT[difference.code] ?? "Existing callers may break",
      suggestion: null,
    },
  ]);
}

/** `openapi-diff` does not look at parameters, so a newly required one is checked here. */
function newRequiredParameters(baseline: Schema, proposed: Schema): Draft[] {
  const out: Draft[] = [];
  const keyed = (pathItem: Schema, operation: Schema) => {
    const params = new Map<string, Schema>();
    for (const list of [pathItem.parameters, operation.parameters]) {
      if (!Array.isArray(list)) continue;
      for (const param of list) {
        if (isRecord(param) && typeof param.name === "string" && typeof param.in === "string") {
          params.set(`${param.in}:${param.name}`, param);
        }
      }
    }
    return params;
  };
  const oldPaths = isRecord(baseline.paths) ? baseline.paths : {};
  const newPaths = isRecord(proposed.paths) ? proposed.paths : {};
  for (const [path, newItem] of Object.entries(newPaths)) {
    const oldItem = oldPaths[path];
    if (!isRecord(newItem) || !isRecord(oldItem)) continue;
    for (const method of HTTP_METHODS) {
      const newOperation = newItem[method];
      const oldOperation = oldItem[method];
      if (!isRecord(newOperation) || !isRecord(oldOperation)) continue;
      const before = keyed(oldItem, oldOperation);
      for (const [key, param] of keyed(newItem, newOperation)) {
        if (before.get(key)?.required === true || param.required !== true || param.in === "body")
          continue;
        const endpoint = `${method.toUpperCase()} ${path}`;
        const name = String(param.name);
        out.push({
          code: "request.parameter.required.add",
          location: `paths.${path}.${method}.parameters.${name}`,
          endpoint,
          field: name,
          change: `${before.has(key) ? "The" : "New required"} ${String(param.in)} parameter \`${name}\` ${before.has(key) ? "is now required" : "was added"} on \`${endpoint}\``,
          impact: `Callers that do not send \`${name}\` are rejected`,
          suggestion: `Make \`${name}\` optional or give it a default`,
        });
      }
    }
  }
  return out;
}

function toFinding(draft: Draft, fallbackCode: string): TeamHubContractCheckFinding {
  return {
    code: clip(draft.code ?? fallbackCode, 128),
    endpoint: draft.endpoint === null ? null : clip(draft.endpoint, 512),
    field: draft.field === null ? null : clip(draft.field, 256),
    location: clip(draft.location ?? ""),
    change: clip(draft.change),
    impact: clip(draft.impact),
    suggestion: draft.suggestion === null ? null : clip(draft.suggestion),
  };
}

// --- Entry point -------------------------------------------------------------------------

/**
 * Compares the proposed spec to the baseline. `baseline: null` means the baseline commit has no
 * file at that path, so the proposal is a new API and only needs to be valid.
 */
export async function compareOpenApiSpecs(input: {
  readonly proposed: OpenApiSpecFile;
  readonly baseline: OpenApiSpecFile | null;
}): Promise<OpenApiCompatibilityResult> {
  const result = (
    status: OpenApiCompatibilityStatus,
    format: OpenApiFormat | null,
    error: string | null = null,
    findings: ReadonlyArray<TeamHubContractCheckFinding> = [],
  ): OpenApiCompatibilityResult => ({
    status,
    format,
    findings: findings.slice(0, MAX_FINDINGS),
    error: error === null ? null : clip(error),
  });

  const baselineKind = input.baseline === null ? null : detect(input.baseline);
  const baselineSpec = baselineKind?.kind === "spec" ? baselineKind : null;
  const versionOf = (document: Schema) => String(document.openapi ?? document.swagger);

  /**
   * A proposal the checker cannot read is `unsupported` only when there was nothing checkable to
   * compare it with. Against a checkable baseline it would let a format change skip the check.
   */
  const unreadable = (reason: string, format: OpenApiFormat | null, changed: string) => {
    if (baselineSpec === null || input.baseline === null) {
      return result("unsupported", format, reason);
    }
    const from = versionOf(baselineSpec.document);
    return result("breaking", format, null, [
      {
        code: "spec.format.changed",
        endpoint: null,
        field: null,
        location: clip(input.proposed.path),
        change: changed.replace("{from}", from),
        impact: "Compatibility with existing callers can't be verified",
        suggestion: `Keep the spec on ${from} for this change, and migrate the format in a separate change`,
      },
    ]);
  };

  const proposed = detect(input.proposed);
  if (proposed.kind === "unsupported") {
    return unreadable(
      proposed.reason,
      null,
      proposed.version === undefined
        ? `${input.proposed.path} is no longer an OpenAPI document`
        : `The spec moved from OpenAPI {from} to ${proposed.version}`,
    );
  }
  if (proposed.kind === "not_openapi") {
    return unreadable(
      `${input.proposed.path} is not an OpenAPI document.`,
      null,
      `${input.proposed.path} is no longer an OpenAPI document`,
    );
  }
  if (proposed.kind === "invalid") return result("invalid", null, proposed.reason);
  if (hasExternalRef(proposed.document)) {
    return unreadable(
      `${input.proposed.path} references other files, so it cannot be compared.`,
      proposed.format,
      "The spec now references other files, so it cannot be compared with {from}",
    );
  }

  const baselineDetected = baselineKind;
  const canValidateBaseline =
    baselineDetected?.kind === "spec" &&
    input.baseline !== null &&
    !hasExternalRef(baselineDetected.document);

  // Validate proposed and baseline in parallel when both are specs, but judge the proposal first
  // so its own defects are reported even when the baseline is bad.
  const [proposedValidation, baselineValidation] = await Promise.all([
    validateSpec(input.proposed, proposed.document),
    canValidateBaseline
      ? validateSpec(input.baseline, baselineDetected.document)
      : Promise.resolve(null),
  ]);
  if (!proposedValidation.ok) return result("invalid", proposed.format, proposedValidation.error);

  // A broken baseline means the check cannot run. That blocks (`unavailable`) rather than passing.
  const baselineBroken = (reason: string) =>
    result(
      "unavailable",
      proposed.format,
      `The baseline spec at ${input.baseline?.ref ?? input.baseline?.path} is not a valid OpenAPI document, so compatibility could not be checked: ${reason}`,
    );
  if (baselineDetected?.kind === "invalid") return baselineBroken(baselineDetected.reason);
  if (baselineDetected?.kind === "unsupported") {
    return result("unsupported", proposed.format, `Baseline: ${baselineDetected.reason}`);
  }

  // A baseline file that is not an OpenAPI document is no prior spec to compare against.
  if (baselineDetected === null || baselineDetected.kind === "not_openapi") {
    return result("new_api", proposed.format);
  }
  if (baselineDetected.kind !== "spec" || input.baseline === null) {
    return result("unavailable", proposed.format, "The baseline spec could not be read.");
  }
  if (hasExternalRef(baselineDetected.document)) {
    return result(
      "unsupported",
      proposed.format,
      `Baseline ${input.baseline.path} references other files, so it cannot be compared.`,
    );
  }
  if (baselineValidation === null) {
    return result("unavailable", proposed.format, "The baseline spec could not be read.");
  }
  if (!baselineValidation.ok) {
    return baselineBroken(baselineValidation.reason);
  }

  try {
    const outcome = await OpenApiDiff.diffSpecs({
      sourceSpec: {
        content: input.baseline.content,
        location: input.baseline.path,
        format: baselineDetected.diffFormat,
      },
      destinationSpec: {
        content: input.proposed.content,
        location: input.proposed.path,
        format: proposed.diffFormat,
      },
    });
    const drafts = [
      ...(outcome.breakingDifferencesFound
        ? outcome.breakingDifferences.flatMap((difference) =>
            explainDifference(difference).map((draft) => toFinding(draft, difference.code)),
          )
        : []),
      ...newRequiredParameters(
        baselineValidation.dereferenced,
        proposedValidation.dereferenced,
      ).map((draft) => toFinding(draft, "request.parameter.required.add")),
    ];
    return drafts.length === 0
      ? result("compatible", proposed.format)
      : result("breaking", proposed.format, null, drafts);
  } catch (cause) {
    const code = isRecord(cause) ? cause.code : undefined;
    if (code === "OPENAPI_DIFF_PARSE_ERROR") {
      return result(
        "invalid",
        proposed.format,
        `The specs could not be compared: ${conciseError(cause)}`,
      );
    }
    return result(
      "unavailable",
      proposed.format,
      `The compatibility checker failed: ${conciseError(cause)}`,
    );
  }
}
