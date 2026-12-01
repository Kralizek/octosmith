import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  buildApplyEvaluations,
  buildPlan,
  type DesiredState,
  projectOwnedCurrentState,
  renderReport,
  reportPlannedRepository,
} from "../../packages/octosmith/mod.ts";
import { currentState } from "./fixtures.ts";

Deno.test("Agents secrets are always set and variables only when missing or changed", () => {
  const current = currentState({
    agents: {
      secrets: ["FEED_CLIENT_ID", "UNOWNED"],
      variables: [
        { name: "SAME", value: "1" },
        { name: "CHANGE", value: "old" },
        { name: "UNOWNED", value: "x" },
      ],
    },
  });

  assertEquals(
    buildPlan(current, {
      repository: "sample",
      template: "code",
      agents: {
        secrets: [{ name: "FEED_CLIENT_ID", source: "FEED_CLIENT_ID" }],
        variables: [
          { name: "SAME", value: "1" },
          { name: "CHANGE", value: "new" },
          { name: "ADD", value: "y" },
        ],
      },
    }),
    {
      repository: "sample",
      operations: [
        {
          type: "set-agents-secret",
          secret: { name: "FEED_CLIENT_ID", source: "FEED_CLIENT_ID" },
        },
        {
          type: "set-agents-variable",
          variable: { name: "CHANGE", value: "new" },
        },
        {
          type: "set-agents-variable",
          variable: { name: "ADD", value: "y" },
        },
      ],
    },
  );
});

Deno.test("strict Agents values remove undeclared names independently of Actions", () => {
  const current = currentState({
    actions: { secrets: ["SHARED", "ACTIONS_ONLY"] },
    agents: {
      secrets: ["SHARED", "REMOVE"],
      variables: [
        { name: "KEEP", value: "same" },
        { name: "REMOVE", value: "old" },
      ],
    },
  });
  const desired: DesiredState = {
    repository: "sample",
    template: "code",
    collections: "strict",
    agents: {
      secrets: [{ name: "SHARED", source: "AGENTS_SHARED" }],
      variables: [{ name: "KEEP", value: "same" }],
    },
  };

  assertEquals(buildPlan(current, desired), {
    repository: "sample",
    operations: [
      { type: "remove-agents-secret", secret: "REMOVE" },
      {
        type: "set-agents-secret",
        secret: { name: "SHARED", source: "AGENTS_SHARED" },
      },
      { type: "remove-agents-variable", name: "REMOVE" },
    ],
  });
});

Deno.test("Agents secrets and variables are managed independently", () => {
  const current = currentState({
    agents: { secrets: ["SECRET"], variables: [{ name: "VAR", value: "x" }] },
  });

  assertEquals(
    buildPlan(current, {
      repository: "sample",
      template: "code",
      collections: "strict",
      agents: { variables: [] },
    }).operations,
    [{ type: "remove-agents-variable", name: "VAR" }],
  );
  assertEquals(
    buildPlan(current, {
      repository: "sample",
      template: "code",
      collections: "strict",
      agents: { secrets: [] },
    }).operations,
    [{ type: "remove-agents-secret", secret: "SECRET" }],
  );
});

Deno.test("missing current Agents state is planned as empty", () => {
  const current = currentState();

  assertEquals(current.agents, undefined);
  assertEquals(
    buildPlan(current, {
      repository: "sample",
      template: "code",
      collections: "strict",
      agents: {
        secrets: [{ name: "TOKEN", source: "TOKEN" }],
        variables: [{ name: "REGION", value: "eu-north-1" }],
      },
    }).operations,
    [
      { type: "set-agents-secret", secret: { name: "TOKEN", source: "TOKEN" } },
      {
        type: "set-agents-variable",
        variable: { name: "REGION", value: "eu-north-1" },
      },
    ],
  );
});

Deno.test("skipped Agents runtime values are neither set nor removed", () => {
  const current = currentState({
    agents: {
      secrets: ["SKIPPED_SECRET"],
      variables: [{ name: "SKIPPED_VARIABLE", value: "remote" }],
    },
  });

  assertEquals(
    buildPlan(current, {
      repository: "sample",
      template: "code",
      collections: "strict",
      agents: { secrets: [], variables: [] },
    }, {
      skippedRuntimeReferences: [
        {
          kind: "secret",
          name: "SOURCE_SECRET",
          target: "SKIPPED_SECRET",
          scope: "agents",
          path: "repository.agents.secrets[0]",
        },
        {
          kind: "variable",
          name: "SKIPPED_VARIABLE",
          target: "SKIPPED_VARIABLE",
          scope: "agents",
          path: "repository.agents.variables[0]",
        },
      ],
    }).operations,
    [],
  );
});

Deno.test("skipped Actions values do not protect Agents values", () => {
  const current = currentState({
    agents: { secrets: ["TOKEN"], variables: [] },
  });

  assertEquals(
    buildPlan(current, {
      repository: "sample",
      template: "code",
      collections: "strict",
      agents: { secrets: [] },
    }, {
      skippedRuntimeReferences: [{
        kind: "secret",
        name: "TOKEN",
        target: "TOKEN",
        scope: "actions",
        path: "repository.actions.secrets[0]",
      }],
    }).operations,
    [{ type: "remove-agents-secret", secret: "TOKEN" }],
  );
});

Deno.test("Agents values reject duplicate desired names", () => {
  assertThrows(
    () =>
      buildPlan(currentState(), {
        repository: "sample",
        template: "code",
        agents: {
          secrets: [
            { name: "TOKEN", source: "A" },
            { name: "TOKEN", source: "B" },
          ],
        },
      }),
    Error,
    "Agents secret",
  );
  assertThrows(
    () =>
      buildPlan(currentState(), {
        repository: "sample",
        template: "code",
        agents: {
          variables: [
            { name: "REGION", value: "a" },
            { name: "REGION", value: "b" },
          ],
        },
      }),
    Error,
    "Agents variable",
  );
});

Deno.test("Agents values are reported as distinct resources without secret values", () => {
  const current = currentState({
    agents: {
      secrets: ["OLD"],
      variables: [
        { name: "SAME", value: "1" },
        { name: "CHANGE", value: "old" },
        { name: "OLD", value: "x" },
      ],
    },
  });
  const desired: DesiredState = {
    repository: "sample",
    template: "code",
    collections: "strict",
    agents: {
      secrets: [{ name: "FEED_CLIENT_ID", source: "PRIVATE_SECRET_SOURCE" }],
      variables: [
        { name: "SAME", value: "1" },
        { name: "CHANGE", value: "new" },
        { name: "FEED_URI_PREFIX", value: "https://feed" },
      ],
    },
  };
  const plan = buildPlan(current, desired);
  const evaluations = buildApplyEvaluations(desired, plan.operations, current);

  assertEquals(
    evaluations.map(({ type, details }) => [type, details]),
    [
      ["agents-secret", { name: "OLD", action: "remove" }],
      ["agents-secret", { name: "FEED_CLIENT_ID", action: "set" }],
      ["agents-variable", { name: "OLD", action: "remove" }],
      ["agents-variable", { name: "CHANGE", action: "update" }],
      ["agents-variable", { name: "FEED_URI_PREFIX", action: "create" }],
      ["agents-variable", { name: "SAME" }],
    ],
  );

  const rendered = renderReport({
    organization: "example-org",
    startedAt: new Date(0),
    completedAt: new Date(1),
    mode: "plan",
    repositories: [reportPlannedRepository("code", plan, evaluations)],
  });
  assertStringIncludes(rendered, "Agents secret FEED_CLIENT_ID — set");
  assertStringIncludes(rendered, "Agents secret OLD — remove");
  assertStringIncludes(rendered, "Agents variable CHANGE — update");
  assertStringIncludes(rendered, "Agents variable FEED_URI_PREFIX — create");
  assertStringIncludes(rendered, "Agents variable OLD — remove");
  assertEquals(rendered.includes("PRIVATE_SECRET_SOURCE"), false);
});

Deno.test("owned state projects Agents values by collection mode", () => {
  const current = currentState({
    agents: {
      secrets: ["B", "A"],
      variables: [
        { name: "OWNED", value: "1" },
        { name: "UNOWNED", value: "2" },
      ],
    },
  });
  const desired: DesiredState = {
    repository: "sample",
    template: "code",
    agents: {
      secrets: [{ name: "A", source: "A" }],
      variables: [{ name: "OWNED", value: "1" }],
    },
  };

  assertEquals(projectOwnedCurrentState(current, desired).agents, {
    variables: [{ name: "OWNED", value: "1" }],
  });
  assertEquals(
    projectOwnedCurrentState(current, { ...desired, collections: "strict" })
      .agents,
    {
      secrets: ["A", "B"],
      variables: [
        { name: "OWNED", value: "1" },
        { name: "UNOWNED" },
      ],
    },
  );
});

Deno.test("strict Agents blocks without declared lists remove nothing", () => {
  // Manual secret mode resolves a secrets-only Agents block to `agents: {}`.
  const current = currentState({
    agents: { secrets: ["KEEP"], variables: [{ name: "KEEP", value: "x" }] },
  });
  const desired: DesiredState = {
    repository: "sample",
    template: "code",
    collections: "strict",
    agents: {},
  };

  assertEquals(buildPlan(current, desired).operations, []);
  assertEquals(projectOwnedCurrentState(current, desired).agents, undefined);
});
