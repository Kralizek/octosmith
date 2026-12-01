import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  buildRepositoryCreationPreview,
  loadConfigurationDirectory,
  type LoadedConfiguration,
  MissingRuntimeValueError,
  preflightRepositoryCreation,
  renderRepositoryCreationPreview,
  type RepositoryCreationInput,
  type RepositoryCreationPreview,
  type RepositorySelector,
} from "../packages/octosmith/mod.ts";
import { main } from "../packages/cli/mod.ts";
import { renderOutput } from "../packages/cli/output.ts";
import type { ApplyRuntime } from "../packages/cli/apply.ts";

const fixture = "tests/fixtures/creation-preview";
const offlineRuntime: ApplyRuntime = {
  value: () => "AVAILABLE-VALUE-SENTINEL",
  discover: () => {
    throw new Error("Unexpected discovery");
  },
  read: () => {
    throw new Error("Unexpected read");
  },
  prepare: () => {
    throw new Error("Unexpected prepare");
  },
  recheck: () => {
    throw new Error("Unexpected recheck");
  },
  apply: () => {
    throw new Error("Unexpected apply");
  },
};

function configuration(
  include: RepositorySelector | "all" = {
    names: ["team-*-svcs"],
    visibility: "internal",
    teams: ["platform"],
    properties: { tier: "backend" },
  },
): LoadedConfiguration {
  return {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include } },
    },
    templates: {
      "repository:services": {
        version: 1,
        kind: "repository",
        match: { include: "all" },
        repository: {},
      },
    },
  };
}

async function preview(
  loaded: LoadedConfiguration,
  input: RepositoryCreationInput = { template: "services" },
): Promise<RepositoryCreationPreview> {
  const specification = await preflightRepositoryCreation(loaded, input, {
    randomBytes: (length) => new Uint8Array(length),
  });
  return buildRepositoryCreationPreview(loaded, specification);
}

Deno.test("creation preview includes configured label intent without remote work", async () => {
  const base = configuration("all");
  const loaded = {
    ...base,
    templates: {
      "repository:services": {
        ...base.templates["repository:services"],
        repository: { labels: [{ name: "security", color: "b60205" }] },
      },
    },
  };
  const result = await preview(loaded, {
    template: "services",
    name: "sample",
    visibility: "private",
  });
  assertEquals(
    result.resources.find((resource) => resource.category === "labels"),
    {
      category: "labels",
      status: "resolved",
      fields: [],
      targets: ["security"],
      count: 1,
    },
  );
});

Deno.test({
  name:
    "creation preview resolves explicit identity and defers remote branch and reconciliation",
  permissions: {
    read: false,
    write: false,
    net: false,
    env: false,
    run: false,
  },
  fn: async () => {
    const result = await preview(configuration(), {
      template: "services",
      name: "team-orders-svcs",
      visibility: "internal",
    });
    assertEquals(result.ready, true);
    assertEquals(result.identity, {
      name: "team-orders-svcs",
      visibility: "internal",
      nameOrigin: "explicit",
      nameProvisional: false,
      nameNotice:
        "Explicit name; availability must still be checked during execution.",
    });
    assertEquals(result.requirements, {
      teams: ["platform"],
      customProperties: { tier: "backend" },
    });
    assertEquals(result.bootstrap?.defaultBranch.status, "deferred");
    if (result.bootstrap?.defaultBranch.status === "deferred") {
      assertEquals(result.bootstrap.defaultBranch.precedence, [
        "organization",
        "github_fallback",
      ]);
    }
    assertEquals(result.bootstrap?.files, []);
    assertEquals(result.bootstrap?.plannedFileCount, 0);
    assertEquals(
      result.resources.map(({ category, status }) => [category, status]),
      [
        ["settings", "not_applicable"],
        ["teams", "not_applicable"],
        ["custom_properties", "not_applicable"],
        ["actions", "not_applicable"],
        ["dependabot", "not_applicable"],
        ["agents", "not_applicable"],
        ["environments", "not_applicable"],
        ["rulesets", "not_applicable"],
      ],
    );
    assertEquals(result.deferred.map(({ code }) => code), [
      "repository_availability",
      "classification_verification",
      "github_reconciliation",
    ]);
    const text = renderRepositoryCreationPreview(result);
    for (
      const value of [
        "acme",
        "repository:services",
        "team-orders-svcs",
        "explicit",
        "internal",
        "platform",
        "backend",
        "Default branch: deferred",
        "not_applicable",
      ]
    ) assertStringIncludes(text, value);
    assertEquals(
      JSON.parse(renderOutput("json", result, renderRepositoryCreationPreview)),
      result,
    );
  },
});

Deno.test("generated preview names are provisional, unreserved, and never regenerated by the builder", async () => {
  const loaded = configuration();
  let calls = 0;
  const specification = await preflightRepositoryCreation(
    loaded,
    { template: "services" },
    {
      randomBytes: (length) => {
        calls++;
        return new Uint8Array(length);
      },
    },
  );
  const result = buildRepositoryCreationPreview(loaded, specification);
  assertEquals(result.identity?.name, "team-aaaaaa-svcs");
  assertEquals(result.identity?.nameOrigin, "generated");
  assertEquals(result.identity?.nameProvisional, true);
  assertStringIncludes(result.identity!.nameNotice, "not reserved");
  assertStringIncludes(renderRepositoryCreationPreview(result), "--name");
  assertEquals(buildRepositoryCreationPreview(loaded, specification), result);
  assertEquals(calls, 1);
});

Deno.test("creation preview preserves structured ambiguities and invalid metadata without generating names", async () => {
  const cases: readonly {
    include: RepositorySelector | "all";
    input: RepositoryCreationInput;
    code: string;
  }[] = [
    {
      include: {
        names: ["team-*-svcs"],
        visibility: ["private", "internal"],
      },
      input: { template: "services" },
      code: "visibility_ambiguous",
    },
    {
      include: {
        names: ["team-*", "app-*"],
        visibility: "private",
      },
      input: { template: "services" },
      code: "ambiguous_name_strategy",
    },
    {
      include: "all",
      input: { template: "services", visibility: "private" },
      code: "name_required",
    },
    {
      include: { visibility: "private", properties: { tier: "backend" } },
      input: {
        template: "services",
        name: "api",
        properties: { tier: "frontend" },
      },
      code: "property_conflict",
    },
    {
      include: { visibility: "private" },
      input: { template: "services", name: "api", visibility: "internal" },
      code: "invalid_visibility",
    },
    {
      include: "all",
      input: { template: "services", name: "../invalid" },
      code: "invalid_name",
    },
  ];
  for (const { include, input, code } of cases) {
    const loaded = configuration(include);
    let calls = 0;
    const specification = await preflightRepositoryCreation(loaded, input, {
      randomBytes: (length) => {
        calls++;
        return new Uint8Array(length);
      },
    });
    const result = buildRepositoryCreationPreview(loaded, specification);
    assertEquals(result.ready, false);
    assertEquals(result.identity, undefined);
    assertEquals(result.bootstrap, undefined);
    assertEquals(result.resources, []);
    assertEquals(result.choices, specification.choices);
    assertEquals(result.diagnostics, specification.diagnostics);
    assertEquals(result.diagnostics.some((issue) => issue.code === code), true);
    assertStringIncludes(renderRepositoryCreationPreview(result), code);
    assertEquals(JSON.parse(JSON.stringify(result)).ready, false);
    assertEquals(calls, 0);
  }
});

Deno.test("creation preview rejects incompatible composed settings and malformed ready specifications", async () => {
  const loaded = configuration();
  const conflicting: LoadedConfiguration = {
    ...loaded,
    templates: {
      "repository:services": {
        ...loaded.templates["repository:services"],
        repository: { settings: { visibility: "public" } },
      },
    },
  };
  const result = await preview(conflicting);
  assertEquals(result.ready, false);
  assertEquals(
    result.diagnostics.some(({ code }) => code === "incompatible_constraints"),
    true,
  );
  const unreachable = await preview({
    ...loaded,
    templates: {
      "repository:services": {
        ...loaded.templates["repository:services"],
        match: { include: { visibility: "public" } },
      },
    },
  });
  assertEquals(unreachable.ready, false);
  assertEquals(
    unreachable.diagnostics.some(({ code }) => code === "template_unreachable"),
    true,
  );
  const valid = await preflightRepositoryCreation(loaded, {
    template: "services",
    name: "team-orders-svcs",
  });
  assertThrows(() =>
    buildRepositoryCreationPreview(loaded, { ...valid, repository: undefined })
  );
});

Deno.test({
  name:
    "creation preview uses composed files and all supported resource categories without side effects or value disclosure",
  permissions: { read: true, write: false, net: false, env: false, run: false },
  fn: async () => {
    const loaded = await loadConfigurationDirectory(fixture);
    const result = await preview(loaded, {
      template: "services",
      name: "team-orders-svcs",
      visibility: "internal",
    });
    assertEquals(result.ready, true);
    assertEquals(
      loaded.templates["repository:services"].repository.settings?.hasIssues,
      false,
    );
    assertEquals(result.bootstrap, {
      defaultBranch: {
        status: "resolved",
        source: "template",
        value: "trunk",
      },
      plannedFileCount: 2,
      postCreateCommands: [
        { command: "executable-that-must-not-be-probed" },
        { command: "another-missing-executable" },
      ],
      postCreateCommandCount: 2,
      files: [
        { path: ".editorconfig", presence: "present" },
        { path: "README.md", presence: "present" },
        { path: "obsolete.txt", presence: "absent" },
      ],
    });
    assertEquals(result.resources.map(({ status }) => status), [
      "resolved",
      "resolved",
      "resolved",
      "resolved",
      "resolved",
      "resolved",
      "resolved",
      "resolved",
    ]);
    assertEquals(
      result.resources.find(({ category }) => category === "teams"),
      {
        category: "teams",
        status: "resolved",
        fields: [],
        targets: ["platform: push"],
        count: 1,
      },
    );
    assertEquals(
      result.resources.find(({ category }) => category === "actions"),
      {
        category: "actions",
        status: "resolved",
        fields: ["enabled", "secrets", "variables"],
        targets: [],
        secretCount: 1,
        variableCount: 2,
      },
    );
    assertEquals(
      result.resources.find(({ category }) => category === "agents"),
      {
        category: "agents",
        status: "resolved",
        fields: ["secrets", "variables"],
        targets: [],
        secretCount: 1,
        variableCount: 1,
      },
    );
    assertEquals(
      result.deferred.some(({ code }) => code === "runtime_values"),
      true,
    );
    const outputs = [
      JSON.stringify(result),
      renderRepositoryCreationPreview(result),
    ];
    for (const output of outputs) {
      for (
        const sensitive of [
          "MANAGED_FILE_CONTENT_SENTINEL",
          "PRIVATE_LITERAL_SENTINEL",
          "PRIVATE_COMMAND_ARGUMENT_SENTINEL",
          "validation:",
          '"content"',
          "files/README.txt",
          '"from"',
        ]
      ) assertEquals(output.includes(sensitive), false, sensitive);
      assertStringIncludes(output, "trunk");
      assertStringIncludes(output, "production");
      assertStringIncludes(output, "protected");
    }
    const manual = await preview({
      ...loaded,
      configuration: {
        ...loaded.configuration,
        repositories: {
          ...loaded.configuration.repositories,
          settings: { secrets: "manual", collectionManagement: "strict" },
        },
      },
    }, { template: "services", visibility: "private" });
    assertEquals(manual.secretPolicy, "manual");
    assertEquals(manual.collectionManagement, "strict");
    assertEquals(
      manual.deferred.some(({ code }) => code === "secret_policy"),
      true,
    );
  },
});

Deno.test({
  name:
    "resource create dry-run renders valid JSON on success and failure offline with no writes, credentials, or Git",
  permissions: { read: true, write: false, net: false, env: false, run: false },
  fn: async () => {
    for (
      const { args, ready, code } of [
        {
          args: ["--name", "team-orders-svcs", "--visibility", "internal"],
          ready: true,
          code: undefined,
        },
        { args: ["--visibility", "private"], ready: true, code: undefined },
        { args: [], ready: false, code: "visibility_ambiguous" },
        {
          args: ["--name", "bad/name", "--visibility", "private"],
          ready: false,
          code: "invalid_name",
        },
        {
          args: ["--visibility", "invalid"],
          ready: false,
          code: "invalid_visibility",
        },
      ]
    ) {
      const output: string[] = [];
      const errors: string[] = [];
      let forbiddenCalls = 0;
      const forbidden = (): never => {
        forbiddenCalls++;
        throw new Error("Preview must not access credentials or GitHub");
      };
      assertEquals(
        await main(
          [
            "resource",
            "create",
            "services",
            "--path",
            fixture,
            "--dry-run",
            "--format",
            "json",
            ...args,
          ],
          {
            runtime: offlineRuntime,
            credentials: { getEnv: forbidden, runGhAuthToken: forbidden },
            bootstrap: { bootstrap: forbidden },
            fetch: forbidden,
            write: (value) => output.push(value),
            writeError: (value) => errors.push(value),
          },
        ),
        ready ? 0 : 1,
      );
      const result = JSON.parse(output.join("\n")) as RepositoryCreationPreview;
      assertEquals(result.kind, "repository_creation_preview");
      assertEquals(result.ready, ready);
      assertEquals(result.version, 1);
      if (code !== undefined) {
        assertEquals(
          result.diagnostics.some((issue) => issue.code === code),
          true,
        );
        assertEquals(result.identity, undefined);
      } else {
        const loaded = await loadConfigurationDirectory(fixture);
        const expected = await preview(loaded, {
          template: "services",
          name: result.identity!.name,
          visibility: result.identity!.visibility,
        });
        assertEquals(result.bootstrap, expected.bootstrap);
        assertEquals(result.resources, expected.resources);
      }
      assertEquals(errors, []);
      assertEquals(forbiddenCalls, 0);
      assertEquals(
        output.join("\n").includes("PRIVATE_LITERAL_SENTINEL"),
        false,
      );
      assertEquals(
        output.join("\n").includes("MANAGED_FILE_CONTENT_SENTINEL"),
        false,
      );
    }
  },
});

Deno.test("resource create dry-run text reports intent and fails strictly on ambiguity", async () => {
  for (const ready of [true, false]) {
    const output: string[] = [];
    const errors: string[] = [];
    assertEquals(
      await main([
        "resource",
        "create",
        "services",
        "--path",
        fixture,
        "--dry-run",
        ...(ready ? ["--visibility", "internal"] : []),
      ], {
        runtime: offlineRuntime,
        write: (value) => output.push(value),
        writeError: (value) => errors.push(value),
      }),
      ready ? 0 : 1,
    );
    const text = (ready ? output : errors).join("\n");
    assertStringIncludes(text, "Repository creation preview");
    assertStringIncludes(text, ready ? "Bootstrap:" : "visibility_ambiguous");
    if (ready) assertStringIncludes(text, "not reserved");
  }
});

Deno.test("creation dry-run checks runtime values and secret policy in text and JSON", async () => {
  for (const format of ["text", "json"]) {
    for (const skip of [false, true]) {
      const output: string[] = [];
      const errors: string[] = [];
      const status = await main([
        "resource",
        "create",
        "services",
        "--name",
        "team-orders-svcs",
        "--visibility",
        "internal",
        "--path",
        fixture,
        "--dry-run",
        "--format",
        format,
        ...(skip ? ["--skip-missing-values"] : []),
      ], {
        runtime: {
          ...offlineRuntime,
          value: (name) => {
            if (name === "BUILD_VALUE") return "PRIVATE-AVAILABLE-VALUE";
            throw new MissingRuntimeValueError(name);
          },
        },
        write: (value) => output.push(value),
        writeError: (value) => errors.push(value),
      });
      assertEquals(status, skip ? 0 : 1);
      const rendered = (format === "json" || skip ? output : errors).join("\n");
      assertEquals(rendered.includes("PRIVATE-AVAILABLE-VALUE"), false);
      assertStringIncludes(rendered, "DEPENDABOT_TOKEN");
      assertStringIncludes(rendered, "DEPLOY_REGION");
      assertStringIncludes(rendered, "FEED_SOURCE");
      assertStringIncludes(
        rendered,
        format === "json"
          ? skip ? "skipped_secret" : "missing_secret"
          : skip
          ? "Skipped secret"
          : "Required secret",
      );
      if (format === "json") {
        const result = JSON.parse(rendered) as RepositoryCreationPreview;
        assertEquals(result.ready, skip);
        assertEquals(result.runtimeDiagnostics?.length, 5);
        assertEquals(
          result.runtimeDiagnostics?.some(({ name }) => name === "BUILD_VALUE"),
          false,
        );
      }
    }
  }
});

Deno.test("creation preview separates manual policy exclusions from unavailable inputs", async () => {
  const original = await loadConfigurationDirectory(fixture);
  const loaded = {
    ...original,
    configuration: {
      ...original.configuration,
      repositories: {
        ...original.configuration.repositories,
        settings: { secrets: "manual" as const },
      },
    },
  };
  const specification = await preflightRepositoryCreation(loaded, {
    template: "services",
    name: "team-orders-svcs",
    visibility: "internal",
  });
  for (const includeSecrets of [false, true]) {
    const result = buildRepositoryCreationPreview(loaded, specification, {
      values: (name) => {
        throw new MissingRuntimeValueError(name);
      },
      includeSecrets,
      skipMissingValues: true,
    });
    assertEquals(result.ready, true);
    assertEquals(
      result.runtimeDiagnostics?.filter(({ code }) => code === "skipped_secret")
        .length,
      includeSecrets ? 4 : 0,
    );
    assertEquals(
      result.runtimeDiagnostics?.some(({ code }) =>
        code === "excluded_secrets"
      ),
      !includeSecrets,
    );
  }
});

Deno.test("resource create JSON remains structured on configuration loading failures", async () => {
  const output: string[] = [];
  const errors: string[] = [];
  assertEquals(
    await main([
      "resource",
      "create",
      "services",
      "--path",
      fixture + "/missing",
      "--dry-run",
      "--format",
      "json",
    ], {
      write: (value) => output.push(value),
      writeError: (value) => errors.push(value),
    }),
    1,
  );
  const result = JSON.parse(output.join("\n"));
  assertEquals(result.kind, "repository_creation_configuration_error");
  assertEquals(result.ready, false);
  assertEquals(result.diagnostics[0].code, "configuration_load_error");
  assertEquals(errors, []);
});

Deno.test("resource create JSON redacts parser snippets and schema-invalid values", async () => {
  const root = await Deno.makeTempDir();
  try {
    for (
      const content of [
        "version: 1\norganization: [PRIVATE_PARSER_SENTINEL\n",
        JSON.stringify({
          version: 1,
          organization: "acme",
          repositories: {
            scope: { include: { visibility: "PRIVATE_SCHEMA_SENTINEL" } },
          },
        }),
      ]
    ) {
      await Deno.writeTextFile(root + "/octosmith.yml", content);
      const output: string[] = [];
      const errors: string[] = [];
      assertEquals(
        await main([
          "resource",
          "create",
          "services",
          "--path",
          root,
          "--dry-run",
          "--format",
          "json",
        ], {
          write: (value) => output.push(value),
          writeError: (value) => errors.push(value),
        }),
        1,
      );
      assertEquals(
        JSON.parse(output.join("\n")).diagnostics[0].code,
        "configuration_load_error",
      );
      assertEquals(errors, []);
      assertEquals(output.join("\n").includes("PRIVATE_"), false);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
