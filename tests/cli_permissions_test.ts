import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  aggregateGitHubPermissionRequirements,
  loadConfigurationDirectory,
  requiredPermissionsForConfiguration,
} from "../packages/octosmith/mod.ts";
import { main } from "../packages/cli/mod.ts";

async function configuration(mode: "explicit" | "strict" = "explicit") {
  const root = await Deno.makeTempDir();
  await Deno.mkdir(root + "/templates");
  await Deno.mkdir(root + "/fragments");
  await Deno.writeTextFile(
    root + "/octosmith.yml",
    `version: 1
organization: acme
repositories:
  scope:
    include: all
  settings:
    collection_management: ${mode}
`,
  );
  await Deno.writeTextFile(
    root + "/fragments/shared.yml",
    `version: 1
kind: fragment
resource: repository
repository:
  teams:
    - name: developers
      permission: push
  actions:
    oidc:
      immutable_subject: true
`,
  );
  await Deno.writeTextFile(
    root + "/templates/first.yml",
    `version: 1
kind: repository
match:
  include:
    names: [first]
includes: [../fragments/shared.yml]
repository:
  settings:
    description: Managed
  files:
    absent.txt:
      ensure: absent
`,
  );
  await Deno.writeTextFile(
    root + "/templates/second.yml",
    `version: 1
kind: repository
match:
  include:
    names: [second]
repository:
  actions:
    secrets: []
  dependabot:
    secrets: []
  rulesets: []
  environments: []
`,
  );
  await Deno.writeTextFile(
    root + "/templates/third.yml",
    `version: 1
kind: repository
match:
  include:
    names: [third]
repository:
  actions:
    variables:
      - name: CHANNEL
        value: stable
`,
  );
  await Deno.writeTextFile(
    root + "/templates/fourth.yml",
    `version: 1
kind: repository
match:
  include:
    names: [fourth]
repository:
  settings:
    merge: {}
    security_and_analysis: {}
`,
  );
  return root;
}

Deno.test("creation authorization headings match the target account type", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(root + "/templates");
    await Deno.writeTextFile(
      root + "/templates/sample.yml",
      "version: 1\nkind: repository\nmatch:\n  include: all\nrepository: {}\n",
    );
    for (
      const [declaration, target, heading] of [
        ["owner: alice", "owner: alice", "Personal"],
        ["organization: acme", "organization: acme", "Organization"],
      ]
    ) {
      await Deno.writeTextFile(
        root + "/octosmith.yml",
        `version: 1\n${declaration}\nrepositories:\n  scope:\n    include: all\n`,
      );
      const output: string[] = [];
      assertEquals(
        await main(
          ["template", "permissions", "sample", "--creation", "--path", root],
          { write: (text) => output.push(text) },
        ),
        0,
      );
      assertEquals(output[0].split("\n").slice(0, 2), [
        `Creation target ${target}`,
        `${heading} repository creation authorization:`,
      ]);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("permission analysis is offline, composed and structured", async () => {
  const root = await configuration();
  const output: string[] = [];
  const originalFetch = globalThis.fetch;
  const previous = Deno.env.get("GITHUB_TOKEN");
  let calls = 0;
  try {
    Deno.env.delete("GITHUB_TOKEN");
    globalThis.fetch = ((_input, _init) => {
      calls++;
      throw new Error("Unexpected GitHub request");
    }) as typeof globalThis.fetch;
    assertEquals(
      await main(
        ["template", "permissions", "--path", root, "--format", "json"],
        { write: (text) => output.push(text) },
      ),
      0,
    );
    assertEquals(calls, 0);
    assertEquals(JSON.parse(output[0]), {
      requirements: [
        { scope: "organization", permission: "members", access: "read" },
        { scope: "repository", permission: "actions", access: "write" },
        {
          scope: "repository",
          permission: "actions_variables",
          access: "write",
        },
        { scope: "repository", permission: "administration", access: "write" },
        { scope: "repository", permission: "contents", access: "write" },
        { scope: "repository", permission: "issues", access: "write" },
        { scope: "repository", permission: "metadata", access: "read" },
        { scope: "repository", permission: "pull_requests", access: "write" },
      ],
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) Deno.env.delete("GITHUB_TOKEN");
    else Deno.env.set("GITHUB_TOKEN", previous);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("single template text output excludes other templates and groups scopes", async () => {
  const root = await configuration();
  const output: string[] = [];
  try {
    assertEquals(
      await main(
        ["template", "permissions", "first", "-p", root],
        { write: (text) => output.push(text) },
      ),
      0,
    );
    assertStringIncludes(output[0], "Repository permissions:");
    assertStringIncludes(output[0], "Organization permissions:");
    assertStringIncludes(output[0], "Members (members): read");
    assertEquals(output[0].includes("Dependabot secrets"), false);
    assertEquals(output[0].includes("Variables"), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("github-output fails for unsupported Actions variables permission", async () => {
  const root = await configuration();
  const output: string[] = [];
  const errors: string[] = [];
  try {
    assertEquals(
      await main(
        [
          "template",
          "permissions",
          "third",
          "--path",
          root,
          "--format",
          "github-output",
        ],
        {
          write: (text) => output.push(text),
          writeError: (text) => errors.push(text),
        },
      ),
      1,
    );
    assertEquals(output, []);
    assertStringIncludes(
      errors.join("\n"),
      "actions_variables permission is not supported",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("strict empty collections can remove resources; explicit cannot", async () => {
  const explicit = await configuration();
  const strict = await configuration("strict");
  try {
    const sparse = requiredPermissionsForConfiguration(
      await loadConfigurationDirectory(explicit),
      "second",
    );
    assertEquals(sparse, [
      { scope: "repository", permission: "administration", access: "write" },
      { scope: "repository", permission: "contents", access: "write" },
      { scope: "repository", permission: "pull_requests", access: "write" },
    ]);
    const authoritative = requiredPermissionsForConfiguration(
      await loadConfigurationDirectory(strict),
      "second",
    );
    assertEquals(authoritative, [
      { scope: "repository", permission: "administration", access: "write" },
      { scope: "repository", permission: "contents", access: "write" },
      {
        scope: "repository",
        permission: "dependabot_secrets",
        access: "write",
      },
      { scope: "repository", permission: "pull_requests", access: "write" },
      { scope: "repository", permission: "secrets", access: "write" },
    ]);
  } finally {
    await Deno.remove(explicit, { recursive: true });
    await Deno.remove(strict, { recursive: true });
  }
});

Deno.test("bootstrap default-branch completion requires administration even for empty settings", async () => {
  const root = await configuration();
  try {
    assertEquals(
      requiredPermissionsForConfiguration(
        await loadConfigurationDirectory(root),
        "fourth",
      ),
      [
        { scope: "repository", permission: "administration", access: "write" },
        { scope: "repository", permission: "contents", access: "write" },
        { scope: "repository", permission: "pull_requests", access: "write" },
      ],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("configured repository settings imply administration access even for default-like values", async () => {
  const root = await configuration();
  try {
    for (
      const settings of [
        "visibility: private",
        "topics: []",
        "description: null",
        "merge:\n      squash: false",
      ]
    ) {
      await Deno.writeTextFile(
        root + "/templates/fourth.yml",
        `version: 1
kind: repository
match:
  include:
    names: [fourth]
repository:
  settings:
    ${settings}
`,
      );

      assertEquals(
        requiredPermissionsForConfiguration(
          await loadConfigurationDirectory(root),
          "fourth",
        ),
        [
          {
            scope: "repository",
            permission: "administration",
            access: "write",
          },
          { scope: "repository", permission: "contents", access: "write" },
          { scope: "repository", permission: "pull_requests", access: "write" },
        ],
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("managed workflow files require workflows permission", async () => {
  const root = await configuration();
  try {
    await Deno.writeTextFile(
      root + "/templates/first.yml",
      `version: 1
kind: repository
match:
  include:
    names: [first]
repository:
  files:
    .github/workflows/ci.yml:
      ensure: exact
      source: files/ci.yml
`,
    );
    await Deno.mkdir(root + "/files");
    await Deno.writeTextFile(root + "/files/ci.yml", "name: CI\n");

    const requirements = requiredPermissionsForConfiguration(
      await loadConfigurationDirectory(root),
      "first",
    );

    assertEquals(
      requirements.some((item) => item.permission === "workflows"),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("fallback templates contribute permissions independent of their match", async () => {
  const root = await configuration();
  try {
    await Deno.writeTextFile(
      root + "/octosmith.yml",
      `version: 1
organization: acme
repositories:
  scope:
    include:
      names: [app]
  settings:
    unmatched_repositories: fallback
    fallback_template: repository:baseline
  file_changes:
    mode: direct
`,
    );
    await Deno.writeTextFile(
      root + "/templates/baseline.yml",
      `version: 1
kind: repository
match:
  include:
    names: [legacy]
repository:
  teams:
    - name: developers
      permission: push
`,
    );

    const requirements = requiredPermissionsForConfiguration(
      await loadConfigurationDirectory(root),
      "repository:baseline",
    );
    assertEquals(
      requirements.some((item) =>
        item.scope === "organization" && item.permission === "members"
      ),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("direct file delivery excludes pull request permissions", async () => {
  const root = await configuration();
  try {
    await Deno.writeTextFile(
      root + "/octosmith.yml",
      `version: 1
organization: acme
repositories:
  scope:
    include: all
  file_changes:
    mode: direct
`,
    );
    const requirements = requiredPermissionsForConfiguration(
      await loadConfigurationDirectory(root),
      "first",
    );
    assertEquals(
      requirements.some((item) => item.permission === "contents"),
      true,
    );
    assertEquals(
      requirements.some((item) =>
        item.permission === "pull_requests" || item.permission === "issues"
      ),
      false,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("templates outside configuration scope contribute no permissions", async () => {
  const root = await configuration();
  try {
    await Deno.writeTextFile(
      root + "/octosmith.yml",
      `version: 1
organization: acme
repositories:
  scope:
    include:
      names: [second]
`,
    );
    assertEquals(
      requiredPermissionsForConfiguration(
        await loadConfigurationDirectory(root),
      ),
      [
        { scope: "repository", permission: "administration", access: "write" },
        { scope: "repository", permission: "contents", access: "write" },
        { scope: "repository", permission: "pull_requests", access: "write" },
      ],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("unknown template fails clearly", async () => {
  const root = await configuration();
  const errors: string[] = [];
  try {
    assertEquals(
      await main(
        ["template", "permissions", "missing", "--path", root],
        { writeError: (text) => errors.push(text) },
      ),
      1,
    );
    assertStringIncludes(errors.join("\n"), "Unknown template: missing");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("selected template ignores unrelated invalid and overlapping templates", async () => {
  const root = await configuration();
  const output: string[] = [];
  const errors: string[] = [];
  try {
    await Deno.writeTextFile(root + "/templates/second.yml", "not a template");
    await Deno.writeTextFile(
      root + "/templates/overlap.yml",
      `version: 1
kind: repository
match:
  include:
    names: [first]
repository:
  actions:
    variables: []
`,
    );

    assertEquals(
      await main(
        [
          "template",
          "permissions",
          "first",
          "--path",
          root,
          "--format",
          "json",
        ],
        {
          write: (text) => output.push(text),
          writeError: (text) => errors.push(text),
        },
      ),
      0,
    );
    assertEquals(errors, []);
    assertEquals(
      JSON.parse(output[0]).requirements.some(
        (item: { permission: string }) => item.permission === "members",
      ),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("selected unreachable template fails instead of reporting no permissions", async () => {
  const root = await configuration();
  const errors: string[] = [];
  const output: string[] = [];
  try {
    await Deno.writeTextFile(
      root + "/octosmith.yml",
      `version: 1
organization: acme
repositories:
  scope:
    include:
      names: [second]
`,
    );

    assertEquals(
      await main(
        ["template", "permissions", "first", "--path", root],
        {
          write: (text) => output.push(text),
          writeError: (text) => errors.push(text),
        },
      ),
      1,
    );
    assertEquals(output, []);
    assertStringIncludes(
      errors.join("\n"),
      "Template first cannot match any repository within configured scope",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("aggregation retains strongest access for a scoped permission", () => {
  assertEquals(
    aggregateGitHubPermissionRequirements([
      { scope: "repository", permission: "metadata", access: "read" },
      { scope: "repository", permission: "metadata", access: "write" },
      { scope: "repository", permission: "metadata", access: "read" },
      { scope: "organization", permission: "members", access: "read" },
    ]),
    [
      { scope: "organization", permission: "members", access: "read" },
      { scope: "repository", permission: "metadata", access: "write" },
    ],
  );
});

async function agentsConfiguration(mode: "explicit" | "strict") {
  const root = await configuration(mode);
  await Deno.writeTextFile(
    root + "/templates/agents.yml",
    `version: 1
kind: repository
match:
  include:
    names: [agents]
repository:
  agents:
    secrets: [FEED_CLIENT_ID]
    variables:
      - name: FEED_URI_PREFIX
        value: https://feed
`,
  );
  await Deno.writeTextFile(
    root + "/templates/agents-empty.yml",
    `version: 1
kind: repository
match:
  include:
    names: [agents-empty]
repository:
  agents:
    secrets: []
    variables: []
`,
  );
  return root;
}

Deno.test("Agents values require the Agent secrets and Agent variables permissions", async () => {
  const root = await agentsConfiguration("explicit");
  try {
    const requirements = requiredPermissionsForConfiguration(
      await loadConfigurationDirectory(root),
      "agents",
    );
    assertEquals(
      requirements.filter(({ permission }) => permission.startsWith("agent_")),
      [
        { scope: "repository", permission: "agent_secrets", access: "write" },
        {
          scope: "repository",
          permission: "agent_variables",
          access: "write",
        },
      ],
    );

    const output: string[] = [];
    assertEquals(
      await main(["template", "permissions", "agents", "--path", root], {
        write: (text) => output.push(text),
      }),
      0,
    );
    assertStringIncludes(
      output.join("\n"),
      "Agent secrets (agent_secrets): write",
    );
    assertStringIncludes(
      output.join("\n"),
      "Agent variables (agent_variables): write",
    );

    const errors: string[] = [];
    assertEquals(
      await main(
        [
          "template",
          "permissions",
          "agents",
          "--path",
          root,
          "--format",
          "github-output",
        ],
        { write: () => {}, writeError: (text) => errors.push(text) },
      ),
      1,
    );
    assertStringIncludes(errors.join("\n"), "permission is not supported");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("only strict empty Agents collections require removal permissions", async () => {
  const explicit = await agentsConfiguration("explicit");
  const strict = await agentsConfiguration("strict");
  try {
    const agentPermissions = async (root: string) =>
      requiredPermissionsForConfiguration(
        await loadConfigurationDirectory(root),
        "agents-empty",
      ).filter(({ permission }) => permission.startsWith("agent_"));

    assertEquals(await agentPermissions(explicit), []);
    assertEquals(await agentPermissions(strict), [
      { scope: "repository", permission: "agent_secrets", access: "write" },
      { scope: "repository", permission: "agent_variables", access: "write" },
    ]);
  } finally {
    await Deno.remove(explicit, { recursive: true });
    await Deno.remove(strict, { recursive: true });
  }
});
