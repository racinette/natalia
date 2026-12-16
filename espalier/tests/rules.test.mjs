import assert from "node:assert/strict";
import process from "node:process";
import { describe, test } from "node:test";
import { check, runAggregate, runRule } from "espalier";
import * as linkedFromReadme from "../docs/[...path]/linked-from-readme.md.mjs";
import * as noCoreInternals from "../packages/natalia-postgres/src/[...path]/no-core-internals.ts.mjs";
import * as registeredScenarios from "../packages/natalia/test/conformance/[...path]/registered-scenarios.ts.mjs";

function makeMatches(tree) {
  return Object.keys(tree).map((filePath) => ({ path: filePath, captures: {} }));
}

describe("docs/[...path]/linked-from-readme.md", () => {
  test("passes when every guide is linked and ignores external links and code blocks", async () => {
    const tree = {
      "docs/README.md": [
        "# Docs",
        "- [Error model](./error-model.md#overview)",
        '- [Steps](./primitives/steps.md "Steps guide")',
        "- [Storage](implementation-details/storage-postgresql.md)",
        "- [External](https://example.com/nope.md)",
        "- Inline code `[ignored](./missing-inline.md)`",
        "```md",
        "[ignored in fence](./missing-fenced.md)",
        "```",
      ].join("\n"),
      "docs/error-model.md": "# Error model\n",
      "docs/primitives/steps.md": "# Steps\n",
      "docs/implementation-details/storage-postgresql.md": "# Storage\n",
    };

    const issues = await runAggregate(linkedFromReadme, {
      matches: makeMatches(tree),
      at: "docs/",
      tree,
    });
    assert.deepEqual(issues, []);
  });

  test("reports unlinked guides and broken links with line numbers", async () => {
    const tree = {
      "docs/README.md": [
        "# Docs",
        "- [Error model](./error-model.md)",
        "- [Removed](./primitives/ghost.md)",
      ].join("\n"),
      "docs/error-model.md": "# Error model\n",
      "docs/primitives/orphan.md": "# Orphan\n",
    };

    const issues = await runAggregate(linkedFromReadme, {
      matches: makeMatches(tree),
      at: "docs/",
      tree,
    });

    assert.deepEqual(
      issues.map((i) => ({ code: i.code, path: i.path, line: i.line })),
      [
        { code: "unlinked_doc", path: "docs/README.md", line: null },
        { code: "broken_doc_link", path: "docs/README.md", line: 3 },
      ],
    );
  });

  test("reports missing docs/README.md on an empty match set", async () => {
    const issues = await runAggregate(linkedFromReadme, {
      matches: [],
      at: "docs/",
      tree: {},
    });
    assert.deepEqual(
      issues.map((i) => i.code),
      ["missing_docs_readme"],
    );
  });
});

describe("packages/natalia-postgres/src/[...path]/no-core-internals.ts", () => {
  test("allows public entry points, external deps, and intra-driver relative imports", async () => {
    const filePath = "packages/natalia-postgres/src/workflow-runtime.ts";
    const source = [
      'import { randomUUID } from "node:crypto";',
      'import { sql } from "kysely";',
      'import type { WorkflowStatus } from "natalia";',
      'import type { StorageBackend } from "natalia/driver";',
      'import { eq } from "natalia/search";',
      'import { createBackendContext } from "./context";',
      '// comment mentioning "../../natalia/src/internal/clock"',
      'const docNote = "natalia/src/internal/clock";',
      "export { randomUUID, sql, eq, createBackendContext, docNote };",
      "export type { WorkflowStatus, StorageBackend };",
    ].join("\n");

    const issues = await runRule(noCoreInternals, {
      path: filePath,
      tree: { [filePath]: source },
    });
    assert.deepEqual(issues, []);
  });

  test("rejects escaping relative imports and deep natalia subpaths", async () => {
    const filePath = "packages/natalia-postgres/src/bad.ts";
    const source = [
      'import { VirtualClock } from "../../natalia/src/internal/clock";',
      'import type { Foo } from "natalia/src/internal/storage-backend";',
      'export { createTestHarness } from "natalia/testing";',
      'type Inline = import("../test/provisioning.test");',
      'const lazy = require("natalia/dist/driver");',
      "export { VirtualClock, lazy };",
      "export type { Foo, Inline };",
    ].join("\n");

    const issues = await runRule(noCoreInternals, {
      path: filePath,
      tree: { [filePath]: source },
    });

    assert.deepEqual(
      issues.map((i) => ({ code: i.code, line: i.line })),
      [
        { code: "escaped_relative_import", line: 1 },
        { code: "disallowed_core_subpath", line: 2 },
        { code: "disallowed_core_subpath", line: 3 },
        { code: "escaped_relative_import", line: 4 },
        { code: "disallowed_core_subpath", line: 5 },
      ],
    );
  });
});

describe("packages/natalia/test/conformance/[...path]/registered-scenarios.ts", () => {
  const BASE = "packages/natalia/test/conformance";

  test("passes when all modules and *Scenarios functions are transitively wired", async () => {
    const tree = {
      [`${BASE}/index.ts`]: [
        'import { parentScenarios as runParent } from "./parent";',
        'import * as ns from "./ns-group";',
        'import { forwardedScenarios } from "./barrel";',
        "export function runDriverConformance(target: unknown): void {",
        "  runParent(target);",
        "  ns.namespacedScenarios(target);",
        "  forwardedScenarios(target);",
        "}",
      ].join("\n"),
      [`${BASE}/barrel.ts`]:
        'export { forwardedScenarios } from "./forwarded";\n',
      [`${BASE}/forwarded.ts`]:
        "export function forwardedScenarios(_target: unknown): void {}\n",
      [`${BASE}/parent.ts`]: [
        'import { childScenarios } from "./child";',
        'import type { Helper } from "./harness";',
        "export function parentScenarios(target: Helper): void {",
        "  delegate(target);",
        "}",
        "function delegate(target: Helper): void {",
        "  childScenarios(target);",
        "}",
      ].join("\n"),
      [`${BASE}/child.ts`]:
        "export const childScenarios = (_target: unknown): void => {};\n",
      [`${BASE}/ns-group.ts`]:
        "export function namespacedScenarios(_target: unknown): void {}\n",
      [`${BASE}/harness.ts`]: "export type Helper = unknown;\n",
    };

    const issues = await runAggregate(registeredScenarios, {
      matches: makeMatches(tree),
      at: `${BASE}/`,
      tree,
    });
    assert.deepEqual(issues, []);
  });

  test("reports unreachable modules and uninvoked *Scenarios exports", async () => {
    const tree = {
      [`${BASE}/index.ts`]: [
        'import { usedScenarios, unusedScenarios } from "./group";',
        "void unusedScenarios;",
        "export function runDriverConformance(target: unknown): void {",
        "  usedScenarios(target);",
        "}",
      ].join("\n"),
      [`${BASE}/group.ts`]: [
        "export function usedScenarios(_target: unknown): void {}",
        "export function unusedScenarios(_target: unknown): void {}",
      ].join("\n"),
      [`${BASE}/orphan.ts`]:
        "export function orphanScenarios(_target: unknown): void {}\n",
    };

    const issues = await runAggregate(registeredScenarios, {
      matches: makeMatches(tree),
      at: `${BASE}/`,
      tree,
    });

    assert.deepEqual(
      issues.map((i) => ({ code: i.code, path: i.path, line: i.line })),
      [
        {
          code: "unreachable_conformance_module",
          path: `${BASE}/orphan.ts`,
          line: null,
        },
        {
          code: "unregistered_conformance_scenario",
          path: `${BASE}/group.ts`,
          line: 2,
        },
        {
          code: "unregistered_conformance_scenario",
          path: `${BASE}/orphan.ts`,
          line: 1,
        },
      ],
    );
  });

  test("reports missing runDriverConformance entry function", async () => {
    const tree = {
      [`${BASE}/index.ts`]: "export const placeholder = true;\n",
    };
    const issues = await runAggregate(registeredScenarios, {
      matches: makeMatches(tree),
      at: `${BASE}/`,
      tree,
    });
    assert.deepEqual(
      issues.map((i) => i.code),
      ["missing_conformance_entry"],
    );
  });

  test("reports missing index.ts on an empty match set", async () => {
    const issues = await runAggregate(registeredScenarios, {
      matches: [],
      at: `${BASE}/`,
      tree: {},
    });
    assert.deepEqual(
      issues.map((i) => i.code),
      ["missing_conformance_index"],
    );
  });
});

test("repository conforms to espalier rules", async () => {
  const issues = await check({ cwd: process.cwd() });
  assert.deepEqual(
    issues.filter((i) => i.severity === "error"),
    [],
  );
});
