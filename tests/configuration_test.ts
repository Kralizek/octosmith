import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { fromFileUrl, join, relative } from "@std/path";
import {
  buildPlan,
  classifyResource,
  loadConfigurationDirectory,
  type LoadedConfiguration,
  matchesSelector,
  MissingRuntimeValueError,
  preflightRuntimeReferences,
  reportFailedRepository,
  resolveDesiredState,
  RuntimeReferenceError,
  RuntimeReferenceProviderError,
  validateConfigurationDirectory,
} from "../packages/octosmith/mod.ts";

import { currentState } from "./plan/fixtures.ts";

const ROOT = fromFileUrl(new URL("..", import.meta.url));
const CONFIGURATION_ROOT = join(ROOT, "examples", "configuration");
const FIXTURE_ROOT = join(ROOT, "tests", "fixtures", "configuration");

Deno.test("canonical classification distinguishes single, missing, and multiple matches", async () => {
  const primary = {
    version: 1 as const,
    kind: "repository" as const,
    match: {
      include: { names: ["service-*"] },
      exclude: { names: ["service-legacy"] },
    },
    repository: {},
  };
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include: "all" } },
    },
    templates: {
      "repository:primary": primary,
      "repository:fallback": {
        ...primary,
        match: { include: { names: ["service-legacy"] } },
      },
    },
  };
  const metadata = { name: "service-api", teams: [], properties: {} };
  assertEquals(classifyResource(loaded, metadata), {
    status: "matched",
    template: "repository:primary",
  });

  assertEquals(
    classifyResource(loaded, { ...metadata, name: "service-legacy" }),
    { status: "matched", template: "repository:fallback" },
  );
  assertEquals(classifyResource(loaded, { ...metadata, name: "other" }), {
    status: "unmatched",
    template: null,
  });
  const overlapping = {
    ...loaded,
    templates: { ...loaded.templates, "repository:duplicate": primary },
  };
  assertEquals(classifyResource(overlapping, metadata), {
    status: "invalid",
    templates: ["repository:primary", "repository:duplicate"],
  });
  const withFallback: LoadedConfiguration = {
    ...loaded,
    configuration: {
      ...loaded.configuration,
      repositories: {
        ...loaded.configuration.repositories,
        settings: {
          unmatchedRepositories: "fallback",
          fallbackTemplate: "repository:baseline",
        },
      },
    },
    templates: {
      ...loaded.templates,
      "repository:baseline": {
        version: 1,
        kind: "repository",
        repository: { settings: { description: "baseline" } },
      },
    },
  };
  assertEquals(classifyResource(withFallback, metadata), {
    status: "matched",
    template: "repository:primary",
  });
  assertEquals(
    (await resolveDesiredState(withFallback, metadata, () => "unused"))
      .template,
    "repository:primary",
  );
  assertEquals(classifyResource(withFallback, { ...metadata, name: "other" }), {
    status: "fallback",
    template: "repository:baseline",
  });
  const fallbackDesired = await resolveDesiredState(
    withFallback,
    { ...metadata, name: "other" },
    () => "unused",
  );
  assertEquals(fallbackDesired.template, "repository:baseline");
  assertEquals(fallbackDesired.settings?.description, "baseline");
  const overlappingFallback: LoadedConfiguration = {
    ...withFallback,
    templates: {
      ...withFallback.templates,
      "repository:duplicate": primary,
    },
  };
  assertEquals(classifyResource(overlappingFallback, metadata), {
    status: "invalid",
    templates: ["repository:primary", "repository:duplicate"],
  });
  await assertRejects(
    () => resolveDesiredState(overlappingFallback, metadata, () => "unused"),
    Error,
    "Resource service-api matches multiple templates",
  );
  await assertRejects(
    () => resolveDesiredState(overlapping, metadata, () => "unused"),
    Error,
    "Resource service-api matches multiple templates",
  );
  await assertRejects(
    () =>
      resolveDesiredState(
        loaded,
        { ...metadata, name: "other" },
        () => "unused",
      ),
    Error,
    "Resource other does not match any template",
  );
});

Deno.test("loads example configuration and templates", async () => {
  const loaded = await loadConfigurationDirectory(CONFIGURATION_ROOT);

  assertEquals(loaded.configuration, {
    version: 1,
    organization: "example-org",
    repositories: {
      settings: { defaultBranchDrift: "ignore" },
      fileChanges: {
        mode: "pull_request",
        pullRequest: {
          introduction:
            "Repository configuration is centrally managed.\nPlease review the changes before merging.\n",
        },
      },
      scope: {
        include: {
          teams: ["platform-team"],
        },
      },
    },
  });

  assertEquals(Object.keys(loaded.templates).sort(), [
    "repository:code",
    "repository:config",
    "repository:infrastructure",
    "repository:issues",
    "repository:shared-library",
  ]);

  assertEquals(
    loaded.templates["repository:code"].repository?.settings
      ?.deleteBranchOnMerge,
    true,
  );
  assertEquals(
    loaded.templates["repository:code"].repository.rulesets?.[0].conditions
      ?.refName?.include,
    ["~DEFAULT_BRANCH"],
  );
});

for (
  const repository of [
    "api-service",
    "terraform-networking",
    "shared-library",
    "issue-tracker",
    "config-repository",
  ]
) {
  Deno.test(
    "resolves " + repository + " to its golden DesiredState",
    async () => {
      const loaded = await loadConfigurationDirectory(CONFIGURATION_ROOT);
      const metadata = JSON.parse(
        await Deno.readTextFile(
          join(FIXTURE_ROOT, "repositories", repository + ".json"),
        ),
      );
      const expected = JSON.parse(
        await Deno.readTextFile(
          join(FIXTURE_ROOT, "expected", repository + ".json"),
        ),
      );

      const desired = await resolveDesiredState(
        loaded,
        metadata,
        (name) => name + "-value",
      );

      assertEquals(desired, expected);
    },
  );
}

Deno.test("root owner configuration requires exactly one explicit account kind", async () => {
  const root = await Deno.makeTempDir();
  await Deno.mkdir(join(root, "templates"));
  const configPath = join(root, "octosmith.yml");
  try {
    await Deno.writeTextFile(
      configPath,
      "version: 1\nowner: Alice\nrepositories:\n  scope:\n    include: all\n",
    );
    const personal = await loadConfigurationDirectory(root);
    assertEquals(personal.configuration.organization, "Alice");
    assertEquals(personal.configuration.owner, "Alice");

    await Deno.writeTextFile(
      configPath,
      "version: 1\norganization: acme\nrepositories:\n  scope:\n    include: all\n",
    );
    const organization = await loadConfigurationDirectory(root);
    assertEquals(organization.configuration.organization, "acme");
    assertEquals(organization.configuration.owner, undefined);

    for (const ownerProperties of ["", "organization: acme\nowner: alice\n"]) {
      await Deno.writeTextFile(
        configPath,
        "version: 1\n" + ownerProperties +
          "repositories:\n  scope:\n    include: all\n",
      );
      await assertRejects(
        () => loadConfigurationDirectory(root),
        Error,
        "Invalid configuration",
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("loads nested templates with kind-scoped path identities", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates", "team-a"), { recursive: true });
    await Deno.mkdir(join(root, "templates", "team-b"), { recursive: true });
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - '*'",
        "",
      ].join("\n"),
    );

    for (const team of ["team-a", "team-b"]) {
      await Deno.writeTextFile(
        join(root, "templates", team, "backend.yml"),
        [
          "version: 1",
          "kind: repository",
          "name: Backend services",
          "match:",
          "  include:",
          "    names:",
          "      - " + team + "-backend",
          "repository: {}",
          "",
        ].join("\n"),
      );
    }

    const loaded = await loadConfigurationDirectory(root);

    assertEquals(Object.keys(loaded.templates).sort(), [
      "repository:team-a/backend",
      "repository:team-b/backend",
    ]);
    assertEquals(
      loaded.templates["repository:team-a/backend"].name,
      "Backend services",
    );

    const desired = await resolveDesiredState(
      loaded,
      { name: "team-a-backend", teams: [], properties: {} },
      (name) => name,
    );
    assertEquals(desired.template, "repository:team-a/backend");
    assertEquals(desired.templateName, "Backend services");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("template exclusion falls through to another matching template", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include: all",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "primary.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        '    names: ["service-*"]',
        "  exclude:",
        '    names: ["service-legacy"]',
        "repository:",
        "  settings:",
        "    description: primary",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "legacy.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        '    names: ["service-legacy"]',
        "repository:",
        "  settings:",
        "    description: legacy",
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);

    const primary = await resolveDesiredState(
      loaded,
      { name: "service-api", teams: [], properties: {} },
      (name) => name,
    );
    assertEquals(primary.template, "repository:primary");
    assertEquals(primary.settings?.description, "primary");

    const legacy = await resolveDesiredState(
      loaded,
      { name: "service-legacy", teams: [], properties: {} },
      (name) => name,
    );
    assertEquals(legacy.template, "repository:legacy");
    assertEquals(legacy.settings?.description, "legacy");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("rejects nameless YAML template files", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", ".yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository: {}",
        "",
      ].join("\n"),
    );

    await assertRejects(
      () => loadConfigurationDirectory(root),
      Error,
      "Template filename must include a name before the YAML extension",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("rejects colliding template identities across yaml extensions", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );

    const source = [
      "version: 1",
      "kind: repository",
      "match:",
      "  include:",
      "    names:",
      "      - sample",
      "repository: {}",
      "",
    ].join("\n");

    await Deno.writeTextFile(join(root, "templates", "a.yml"), source);
    await Deno.writeTextFile(join(root, "templates", "a.yaml"), source);

    await assertRejects(
      () => loadConfigurationDirectory(root),
      Error,
      "Duplicate template identity: repository:a",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("template version is required", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository: {}",
        "",
      ].join("\n"),
    );

    await assertRejects(
      () => loadConfigurationDirectory(root),
      Error,
      "version",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("normalizes read and write team permission aliases", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  teams:",
        "    - name: readers",
        "      permission: read",
        "    - name: writers",
        "      permission: write",
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);
    const desired = await resolveDesiredState(
      loaded,
      { name: "sample", teams: [], properties: {} },
      (name) => name,
    );

    assertEquals(desired.teams, [
      {
        team: "readers",
        permission: { kind: "built-in", name: "pull" },
      },
      {
        team: "writers",
        permission: { kind: "built-in", name: "push" },
      },
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("preserves inherited object keys as custom team permissions", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  teams:",
        "    - name: maintainers",
        "      permission: constructor",
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);
    const desired = await resolveDesiredState(
      loaded,
      { name: "sample", teams: [], properties: {} },
      (name) => name,
    );

    assertEquals(desired.teams, [
      {
        team: "maintainers",
        permission: { kind: "custom", name: "constructor" },
      },
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("fixture organization agrees with root configuration", async () => {
  const loaded = await loadConfigurationDirectory(CONFIGURATION_ROOT);
  const organization = JSON.parse(
    await Deno.readTextFile(join(FIXTURE_ROOT, "organization.json")),
  );

  assertEquals(organization.organization, loaded.configuration.organization);
});

Deno.test("validation allows literal scope entries without templates when unmatched repositories are ignored", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - unmatched",
        "  settings:",
        "    unmatched_repositories: ignore",
        "",
      ].join("\n"),
    );

    await validateConfigurationDirectory(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("validation skips templates excluded from reachable scope", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "reachable.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository: {}",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "excluded.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include: all",
        "  exclude:",
        "    names:",
        "      - sample",
        "repository:",
        "  files:",
        "    README.md:",
        "      ensure: exact",
        "      source: /dev/zero",
        "",
      ].join("\n"),
    );

    await validateConfigurationDirectory(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("rejects symlinked root configuration file", async () => {
  const root = await Deno.makeTempDir();
  const outside = await Deno.makeTempFile();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      outside,
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.symlink(outside, join(root, "octosmith.yml"));

    await assertRejects(
      () => loadConfigurationDirectory(root),
      Error,
      "must be a regular file",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside);
  }
});

Deno.test("rejects symlinked templates directory", async () => {
  const root = await Deno.makeTempDir();
  const outside = await Deno.makeTempDir();

  try {
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.symlink(outside, join(root, "templates"));

    await assertRejects(
      () => loadConfigurationDirectory(root),
      Error,
      "Templates path must be a real directory",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("rejects oversized root configuration file", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    const configuration = await Deno.open(join(root, "octosmith.yml"), {
      create: true,
      write: true,
      truncate: true,
    });
    try {
      await configuration.truncate(10 * 1024 * 1024 + 1);
    } finally {
      configuration.close();
    }

    await assertRejects(
      () => loadConfigurationDirectory(root),
      Error,
      "exceeds the maximum size",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("preserves arbitrary configuration map keys", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.mkdir(join(root, "files"));

    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      properties:",
        "        repository_type: code",
        "",
      ].join("\n"),
    );

    await Deno.writeTextFile(
      join(root, "templates", "code.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    properties:",
        "      repository_type: code",
        "repository:",
        "  custom_properties:",
        "    deployment_region: eu-north-1",
        "  files:",
        "    .github/workflows/release_candidate.yml:",
        "      ensure: exact",
        "      source: files/workflow.yml",
        "",
      ].join("\n"),
    );

    await Deno.writeTextFile(
      join(root, "files", "workflow.yml"),
      "name: release\n",
    );

    const loaded = await loadConfigurationDirectory(root);

    assertEquals(loaded.configuration.repositories.scope.include, {
      properties: {
        repository_type: "code",
      },
    });
    assertEquals(loaded.templates["repository:code"].match!.include, {
      properties: {
        repository_type: "code",
      },
    });
    assertEquals(
      loaded.templates["repository:code"].repository?.customProperties,
      {
        deployment_region: "eu-north-1",
      },
    );
    assertEquals(
      Object.keys(loaded.templates["repository:code"].repository.files ?? {}),
      [
        ".github/workflows/release_candidate.yml",
      ],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("name selectors treat regex metacharacters literally", () => {
  assertEquals(
    matchesSelector(
      { names: ["lib+(core)*"] },
      {
        name: "lib+(core)-api",
        teams: [],
        properties: {},
      },
    ),
    true,
  );

  assertEquals(
    matchesSelector(
      { names: ["lib[core]"] },
      {
        name: "libc",
        teams: [],
        properties: {},
      },
    ),
    false,
  );
});

for (
  const [name, source, message] of [
    [
      "absolute configuration file source",
      "/dev/zero",
      "must be relative to the configuration root",
    ],
    [
      "configuration file source escaping root",
      "../outside.txt",
      "escapes the configuration root",
    ],
  ] as const
) {
  Deno.test(`rejects ${name}`, async () => {
    const root = await Deno.makeTempDir();
    let outsideFile: string | undefined;

    try {
      await Deno.mkdir(join(root, "templates"));
      await Deno.writeTextFile(
        join(root, "octosmith.yml"),
        [
          "version: 1",
          "organization: example-org",
          "repositories:",
          "  scope:",
          "    include:",
          "      names:",
          "        - sample",
          "",
        ].join("\n"),
      );
      let sourceValue: string = source;
      if (source.startsWith("..")) {
        outsideFile = await Deno.makeTempFile({
          dir: join(root, ".."),
          prefix: "octosmith-outside-",
        });
        await Deno.writeTextFile(outsideFile, "outside");
        sourceValue = relative(root, outsideFile);
      }

      await Deno.writeTextFile(
        join(root, "templates", "sample.yml"),
        [
          "version: 1",
          "kind: repository",
          "match:",
          "  include:",
          "    names:",
          "      - sample",
          "repository:",
          "  files:",
          "    README.md:",
          "      ensure: exact",
          `      source: ${sourceValue}`,
          "",
        ].join("\n"),
      );

      const loaded = await loadConfigurationDirectory(root);

      await assertRejects(
        () =>
          resolveDesiredState(
            loaded,
            { name: "sample", teams: [], properties: {} },
            (value) => value,
          ),
        Error,
        message,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
      if (outsideFile !== undefined) {
        await Deno.remove(outsideFile);
      }
    }
  });
}

Deno.test("rejects aggregate configuration file sources larger than 50 MiB", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.mkdir(join(root, "files"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );

    const fileEntries: string[] = [];
    for (let index = 0; index < 6; index++) {
      const source = `files/source-${index}.txt`;
      const file = await Deno.open(join(root, source), {
        create: true,
        write: true,
        truncate: true,
      });
      try {
        await file.truncate(9 * 1024 * 1024);
      } finally {
        file.close();
      }

      fileEntries.push(
        `    file-${index}.txt:`,
        "      ensure: exact",
        `      source: ${source}`,
      );
    }

    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  files:",
        ...fileEntries,
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);

    await assertRejects(
      () =>
        resolveDesiredState(
          loaded,
          { name: "sample", teams: [], properties: {} },
          (value) => value,
        ),
      Error,
      "aggregate limit",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("rejects configuration file sources larger than 10 MiB", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.mkdir(join(root, "files"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  files:",
        "    README.md:",
        "      ensure: exact",
        "      source: files/large.txt",
        "",
      ].join("\n"),
    );

    const largeFile = await Deno.open(join(root, "files", "large.txt"), {
      create: true,
      write: true,
      truncate: true,
    });
    try {
      await largeFile.truncate(10 * 1024 * 1024 + 1);
    } finally {
      largeFile.close();
    }

    const loaded = await loadConfigurationDirectory(root);

    await assertRejects(
      () =>
        resolveDesiredState(
          loaded,
          { name: "sample", teams: [], properties: {} },
          (value) => value,
        ),
      Error,
      "exceeds the maximum size",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("rejects symlinked configuration file sources escaping root", async () => {
  const root = await Deno.makeTempDir();
  const outside = await Deno.makeTempFile();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.mkdir(join(root, "files"));
    await Deno.symlink(outside, join(root, "files", "linked.txt"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  files:",
        "    README.md:",
        "      ensure: exact",
        "      source: files/linked.txt",
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);

    await assertRejects(
      () =>
        resolveDesiredState(
          loaded,
          { name: "sample", teams: [], properties: {} },
          (value) => value,
        ),
      Error,
      "escapes the configuration root",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside);
  }
});

Deno.test("resolves Actions settings and ruleset bypass actors", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));

    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );

    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  actions:",
        "    enabled: true",
        "    allowed_actions: local_only",
        "    sha_pinning_required: true",
        "    oidc:",
        "      subject_claim_template:",
        "        source: custom",
        "        claims:",
        "          - repo",
        "      immutable_subject: true",
        "  rulesets:",
        "    - name: protect",
        "      bypass_actors:",
        "        - actor_type: team",
        "          actor_id: 42",
        "          bypass_mode: pull-request",
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);
    const desired = await resolveDesiredState(
      loaded,
      {
        name: "sample",
        teams: [],
        properties: {},
      },
      (name) => name,
    );

    assertEquals(desired.actions, {
      enabled: true,
      allowedActions: "local-only",
      shaPinningRequired: true,
      oidc: {
        subjectClaimTemplate: {
          source: "custom",
          claims: ["repo"],
        },
        immutableSubject: true,
      },
    });
    assertEquals(desired.rulesets?.[0].bypassActors, [{
      actorType: "team",
      actorId: 42,
      bypassMode: "pull-request",
    }]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runtime preflight snapshots each source name once", () => {
  const template = {
    version: 1,
    kind: "repository",
    match: { include: { names: ["sample"] } },
    repository: {
      actions: {
        variables: [
          "SHARED",
          { from: "SHARED", to: "RENAMED" },
        ],
        secrets: ["SECRET"],
      },
      dependabot: {
        secrets: [{ from: "SECRET", to: "DEPENDABOT_SECRET" }],
      },
    },
  } as const;
  const calls = new Map<string, number>();
  const values = preflightRuntimeReferences(
    "repository:sample",
    template,
    { name: "sample", teams: [], properties: {} },
    (name) => {
      calls.set(name, (calls.get(name) ?? 0) + 1);
      return "runtime:" + name;
    },
  );

  assertEquals(
    calls,
    new Map([
      ["SHARED", 1],
      ["SECRET", 1],
    ]),
  );
  assertEquals(values("SHARED"), "runtime:SHARED");
  assertEquals(calls.get("SHARED"), 1);
});

Deno.test("normal runtime preflight collects every missing prerequisite", () => {
  const calls: string[] = [];
  const error = assertThrows(
    () =>
      preflightRuntimeReferences(
        "repository:sample",
        {
          version: 1,
          kind: "repository",
          match: { include: "all" },
          repository: {
            actions: {
              variables: ["MISSING_VARIABLE"],
              secrets: ["MISSING_SECRET"],
            },
            dependabot: { secrets: ["MISSING_DEPENDABOT_SECRET"] },
            agents: {
              variables: ["MISSING_AGENTS_VARIABLE"],
              secrets: [{ from: "MISSING_AGENTS_SOURCE", to: "TOKEN" }],
            },
          },
        },
        { name: "sample", teams: [], properties: {} },
        (name) => {
          calls.push(name);
          throw new MissingRuntimeValueError(name);
        },
      ),
    RuntimeReferenceError,
  );

  assertEquals(calls, [
    "MISSING_VARIABLE",
    "MISSING_SECRET",
    "MISSING_DEPENDABOT_SECRET",
    "MISSING_AGENTS_VARIABLE",
    "MISSING_AGENTS_SOURCE",
  ]);
  assertEquals(
    error.diagnostics.map(({ name, code, path }) => [name, code, path]),
    [
      [
        "MISSING_VARIABLE",
        "missing_variable",
        "repository.actions.variables[0]",
      ],
      ["MISSING_SECRET", "missing_secret", "repository.actions.secrets[0]"],
      [
        "MISSING_DEPENDABOT_SECRET",
        "missing_secret",
        "repository.dependabot.secrets[0]",
      ],
      [
        "MISSING_AGENTS_VARIABLE",
        "missing_variable",
        "repository.agents.variables[0]",
      ],
      [
        "MISSING_AGENTS_SOURCE",
        "missing_secret",
        "repository.agents.secrets[0]",
      ],
    ],
  );
});

Deno.test("runtime preflight preserves missing diagnostics on provider failure", () => {
  const providerError = new Error("provider unavailable");
  const error = assertThrows(
    () =>
      preflightRuntimeReferences(
        "repository:sample",
        {
          version: 1,
          kind: "repository",
          match: { include: "all" },
          repository: {
            actions: { variables: ["MISSING", "BROKEN"] },
          },
        },
        { name: "sample", teams: [], properties: {} },
        (name) => {
          if (name === "MISSING") {
            throw new MissingRuntimeValueError(name);
          }
          throw providerError;
        },
      ),
    RuntimeReferenceProviderError,
  );
  const report = reportFailedRepository("sample", error, "repository:sample");

  assertEquals(error.message, "provider unavailable");
  assertEquals(error.cause, providerError);
  assertEquals(report.error, "provider unavailable");
  assertEquals(report.diagnostics, [
    {
      severity: "error",
      code: "missing_variable",
      name: "MISSING",
      template: "repository:sample",
      path: "repository.actions.variables[0]",
      resource: { type: "repository", name: "sample" },
    },
  ]);
});

Deno.test("runtime preflight uses the mutation provider for secrets", () => {
  const calls: string[] = [];
  const values = preflightRuntimeReferences(
    "repository:sample",
    {
      version: 1,
      kind: "repository",
      match: { include: { names: ["sample"] } },
      repository: {
        actions: {
          variables: ["SHARED"],
          secrets: ["SHARED"],
        },
      },
    },
    { name: "sample", teams: [], properties: {} },
    (name) => {
      calls.push("variable:" + name);
      return "variable-provider";
    },
    {
      secretValues: (name) => {
        calls.push("secret:" + name);
        return "mutation-provider";
      },
    },
  );

  assertEquals(values("SHARED"), "variable-provider");
  assertEquals(calls, ["variable:SHARED", "secret:SHARED"]);
});

Deno.test("runtime preflight never substitutes a value for a missing source", () => {
  const skipped: string[] = [];
  let calls = 0;
  const values = preflightRuntimeReferences(
    "repository:sample",
    {
      version: 1,
      kind: "repository",
      match: { include: "all" },
      repository: {
        actions: {
          variables: ["SOURCE", { from: "SOURCE", to: "RENAMED" }],
          secrets: ["SOURCE"],
        },
      },
    },
    { name: "sample", teams: [], properties: {} },
    (name) => {
      calls++;
      throw new MissingRuntimeValueError(name);
    },
    {
      skipMissingValues: true,
      onSkipped: (reference) => {
        skipped.push(reference.target);
      },
    },
  );

  assertEquals(calls, 2);
  assertEquals(skipped, ["SOURCE", "RENAMED", "SOURCE"]);
  assertThrows(() => values("SOURCE"), MissingRuntimeValueError);
  assertEquals(calls, 2);
});

Deno.test("skipping runtime variables does not hide duplicate destinations", async () => {
  for (const scope of ["actions", "environment"] as const) {
    const variables = [{ from: "MISSING", to: "DUPLICATE" }, {
      name: "DUPLICATE",
      value: "inline",
    }];
    const loaded: LoadedConfiguration = {
      root: ".",
      configuration: {
        version: 1,
        organization: "acme",
        repositories: { scope: { include: "all" } },
      },
      templates: {
        "repository:sample": {
          version: 1,
          kind: "repository",
          match: { include: "all" },
          repository: scope === "actions" ? { actions: { variables } } : {
            environments: [{ name: "production", variables }],
          },
        },
      },
    };
    await assertRejects(
      () =>
        resolveDesiredState(loaded, {
          name: "sample",
          teams: [],
          properties: {},
        }, () => {
          throw new Error("must not resolve skipped source");
        }, {
          skippedRuntimeReferences: [{
            kind: "variable",
            name: "MISSING",
            target: "DUPLICATE",
            scope,
            ...(scope === "environment" && { environment: "production" }),
            path: "unused",
          }],
        }),
      Error,
      `Duplicate ${
        scope === "actions" ? "Actions" : "environment"
      } variable: DUPLICATE`,
    );
  }
});

Deno.test("runtime preflight does not skip a different missing value", () => {
  const template = {
    version: 1,
    kind: "repository",
    match: { include: { names: ["sample"] } },
    repository: { actions: { variables: ["EXPECTED"] } },
  } as const;

  assertThrows(
    () =>
      preflightRuntimeReferences(
        "repository:sample",
        template,
        { name: "sample", teams: [], properties: {} },
        () => {
          throw new MissingRuntimeValueError("OTHER");
        },
        { skipMissingValues: true },
      ),
    MissingRuntimeValueError,
    "Missing environment value: OTHER",
  );
});

Deno.test("resolves variable and secret binding forms", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));
    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );
    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  actions:",
        "    variables:",
        "      - SIMPLE_VARIABLE",
        "      - from: EXTERNAL_VARIABLE",
        "        to: IMPORTED_VARIABLE",
        "      - name: STATIC_VARIABLE",
        "        value: literal-value",
        "    secrets:",
        "      - SIMPLE_SECRET",
        "      - from: EXTERNAL_SECRET",
        "        to: IMPORTED_SECRET",
        "  dependabot:",
        "    secrets:",
        "      - from: EXTERNAL_DEPENDABOT_SECRET",
        "        to: IMPORTED_DEPENDABOT_SECRET",
        "  agents:",
        "    secrets:",
        "      - FEED_CLIENT_ID",
        "      - from: SHARED_FEED_TENANT_ID",
        "        to: FEED_TENANT_ID",
        "    variables:",
        "      - FEED_URI_PREFIX",
        "      - name: REGION",
        "        value: eu-north-1",
        "  environments:",
        "    - name: production",
        "      variables:",
        "        - from: EXTERNAL_ENV_VARIABLE",
        "          to: IMPORTED_ENV_VARIABLE",
        "        - name: STATIC_ENV_VARIABLE",
        "          value: environment-literal",
        "      secrets:",
        "        - from: EXTERNAL_ENV_SECRET",
        "          to: IMPORTED_ENV_SECRET",
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);
    const desired = await resolveDesiredState(
      loaded,
      { name: "sample", teams: [], properties: {} },
      (name) => "runtime:" + name,
    );

    assertEquals(desired.actions?.variables, [
      { name: "SIMPLE_VARIABLE", value: "runtime:SIMPLE_VARIABLE" },
      { name: "IMPORTED_VARIABLE", value: "runtime:EXTERNAL_VARIABLE" },
      { name: "STATIC_VARIABLE", value: "literal-value" },
    ]);
    assertEquals(desired.actions?.secrets, [
      { name: "SIMPLE_SECRET", source: "SIMPLE_SECRET" },
      { name: "IMPORTED_SECRET", source: "EXTERNAL_SECRET" },
    ]);
    assertEquals(desired.dependabot?.secrets, [{
      name: "IMPORTED_DEPENDABOT_SECRET",
      source: "EXTERNAL_DEPENDABOT_SECRET",
    }]);
    assertEquals(desired.agents, {
      secrets: [
        { name: "FEED_CLIENT_ID", source: "FEED_CLIENT_ID" },
        { name: "FEED_TENANT_ID", source: "SHARED_FEED_TENANT_ID" },
      ],
      variables: [
        { name: "FEED_URI_PREFIX", value: "runtime:FEED_URI_PREFIX" },
        { name: "REGION", value: "eu-north-1" },
      ],
    });
    assertEquals(desired.environments, [{
      name: "production",
      variables: [
        {
          name: "IMPORTED_ENV_VARIABLE",
          value: "runtime:EXTERNAL_ENV_VARIABLE",
        },
        { name: "STATIC_ENV_VARIABLE", value: "environment-literal" },
      ],
      secrets: [{
        name: "IMPORTED_ENV_SECRET",
        source: "EXTERNAL_ENV_SECRET",
      }],
    }]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("preserves omitted environment members in desired state", async () => {
  const root = await Deno.makeTempDir();

  try {
    await Deno.mkdir(join(root, "templates"));

    await Deno.writeTextFile(
      join(root, "octosmith.yml"),
      [
        "version: 1",
        "organization: example-org",
        "repositories:",
        "  scope:",
        "    include:",
        "      names:",
        "        - sample",
        "",
      ].join("\n"),
    );

    await Deno.writeTextFile(
      join(root, "templates", "sample.yml"),
      [
        "version: 1",
        "kind: repository",
        "match:",
        "  include:",
        "    names:",
        "      - sample",
        "repository:",
        "  environments:",
        "    - name: production",
        "",
      ].join("\n"),
    );

    const loaded = await loadConfigurationDirectory(root);
    const desired = await resolveDesiredState(
      loaded,
      {
        name: "sample",
        teams: [],
        properties: {},
      },
      (name) => name,
    );

    assertEquals(desired.environments, [{ name: "production" }]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const testCase of [
    {
      name: "YAML rules reject null required scalar before planning",
      rule: [
        "      - type: max_file_size",
        "        parameters:",
        "          max_file_size_mb: null",
      ],
      message: "requires maxFileSizeMb",
    },
    {
      name: "YAML rules reject null nested required field before planning",
      rule: [
        "      - type: required_status_checks",
        "        parameters:",
        "          do_not_enforce_on_create: false",
        "          checks:",
        "            - context: null",
        "          strict: true",
      ],
      message: "required status check at index 0 requires context",
    },
    {
      name: "YAML rules reject non-object nested entries before planning",
      rule: [
        "      - type: required_status_checks",
        "        parameters:",
        "          do_not_enforce_on_create: false",
        "          checks:",
        "            - bad",
        "          strict: true",
      ],
      message: "required status check at index 0 must be an object",
    },
  ] as const
) {
  Deno.test(testCase.name, async () => {
    const root = await Deno.makeTempDir();

    try {
      await Deno.mkdir(join(root, "templates"));
      await Deno.writeTextFile(
        join(root, "octosmith.yml"),
        [
          "version: 1",
          "organization: example-org",
          "repositories:",
          "  scope:",
          "    include:",
          "      names:",
          "        - sample",
          "",
        ].join("\n"),
      );
      await Deno.writeTextFile(
        join(root, "templates", "sample.yml"),
        [
          "version: 1",
          "kind: repository",
          "match:",
          "  include:",
          "    names:",
          "      - sample",
          "repository:",
          "  rulesets:",
          "    - name: policy",
          "      target: " +
          (testCase.rule[0].includes("max_file") ? "push" : "branch"),
          "      enforcement: active",
          ...(testCase.rule[0].includes("max_file") ? [] : [
            "      conditions:",
            "        ref_name:",
            "          include:",
            "            - ~DEFAULT_BRANCH",
          ]),
          "      rules:",
          ...testCase.rule.map((line) => "      " + line),
          "",
        ].join("\n"),
      );

      const loaded = await loadConfigurationDirectory(root);
      const desired = await resolveDesiredState(
        loaded,
        { name: "sample", teams: [], properties: {} },
        (name) => name,
      );

      assertThrows(
        () => buildPlan(currentState(), desired),
        Error,
        testCase.message,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}
