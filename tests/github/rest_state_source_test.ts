import { assertEquals, assertRejects } from "@std/assert";
import { buildPlan } from "@octosmith/octosmith";
import {
  FetchGitHubClient,
  type GitHubClient,
  type GitHubQueryValue,
  GitHubRepositoryStateSource,
  GitHubRequestError,
} from "@octosmith/octosmith";
import { currentState } from "../plan/fixtures.ts";

Deno.test("personal state source blocks organization-only collection reads", async () => {
  const paths: string[] = [];
  const source = new GitHubRepositoryStateSource(
    new FetchGitHubClient({
      token: "test",
      fetch: (input) => {
        paths.push(new URL(String(input)).pathname);
        return Promise.resolve(Response.json([]));
      },
    }),
    "alice",
    "User",
  );
  await assertRejects(
    () => source.getTeams("sample"),
    Error,
    "do not support organization team permissions",
  );
  await assertRejects(
    () => source.getCustomProperties("sample"),
    Error,
    "do not support organization custom properties",
  );
  assertEquals(paths, []);
});

Deno.test("labels paginate and normalize null descriptions and color case", async () => {
  const pages: number[] = [];
  const source = new GitHubRepositoryStateSource(
    new FetchGitHubClient({
      token: "test",
      fetch: (input) => {
        const url = new URL(String(input));
        assertEquals(url.pathname, "/repos/acme/sample/labels");
        const page = Number(url.searchParams.get("page"));
        pages.push(page);
        return Promise.resolve(Response.json(
          page === 1
            ? Array.from(
              { length: 100 },
              (_, index) => ({
                name: "label-" + index,
                color: "B60205",
                description: null,
              }),
            )
            : [{ name: "last", color: "FBCA04", description: "last page" }],
        ));
      },
    }),
    "acme",
  );
  const labels = await source.getLabels("sample");
  assertEquals(pages, [1, 2]);
  assertEquals(labels.length, 101);
  assertEquals(labels[0], {
    name: "label-0",
    color: "b60205",
    description: "",
  });
  assertEquals(labels[100], {
    name: "last",
    color: "fbca04",
    description: "last page",
  });
});

Deno.test("label API failures are not treated as an empty collection", async () => {
  const source = new GitHubRepositoryStateSource(
    new FetchGitHubClient({
      token: "test",
      fetch: () =>
        Promise.resolve(
          Response.json({ message: "Forbidden" }, { status: 403 }),
        ),
    }),
    "acme",
  );
  await assertRejects(() => source.getLabels("sample"), GitHubRequestError);
});

Deno.test("repository history distinguishes empty repositories from API failures", async () => {
  for (
    const [status, message, empty] of [
      [409, "Git Repository is empty.", true],
      [409, "Git Repository is empty", true],
      [409, "Conflict", false],
      [404, "Not Found", false],
      [403, "Resource not accessible by integration", false],
    ] as const
  ) {
    const client = new FetchGitHubClient({
      token: "test",
      fetch: () =>
        Promise.resolve(new Response(JSON.stringify({ message }), { status })),
    });
    const source = new GitHubRepositoryStateSource(client, "acme");
    if (empty) {
      assertEquals(await source.getRepositoryHistory("sample", "main"), {
        initialized: false,
      });
    } else {
      await assertRejects(
        () => source.getRepositoryHistory("sample", "main"),
        GitHubRequestError,
        message,
      );
    }
  }
});

for (
  const branches of [[], ["main"], ["main", "develop"], ["develop", "main"]]
) {
  Deno.test(`missing default branch recovery requires a unique candidate (${branches.join(", ") || "none"})`, async () => {
    const requests: string[] = [];
    const source = new GitHubRepositoryStateSource(
      new FetchGitHubClient({
        token: "test",
        fetch: (input, options) => {
          const path = new URL(String(input)).pathname;
          requests.push((options?.method ?? "GET") + " " + path);
          return Promise.resolve(
            path.endsWith("/branches")
              ? Response.json(
                branches.map((name) => ({
                  name,
                  commit: { sha: name + "-head" },
                })),
              )
              : Response.json({ message: "Not Found" }, { status: 404 }),
          );
        },
      }),
      "acme",
    );
    if (branches.length === 1) {
      assertEquals(await source.getRepositoryHistory("sample", "master"), {
        initialized: true,
        branch: "main",
        head: "main-head",
      });
    } else if (branches.length > 1) {
      const error = await assertRejects(
        () => source.getRepositoryHistory("sample", "master"),
        Error,
        "Set the intended default branch in GitHub",
      );
      assertEquals(error.cause instanceof GitHubRequestError, true);
    } else {
      await assertRejects(
        () => source.getRepositoryHistory("sample", "master"),
        GitHubRequestError,
        "Not Found",
      );
    }
    assertEquals(requests, [
      "GET /repos/acme/sample/git/ref/heads/master",
      "GET /repos/acme/sample/branches",
    ]);
  });
}

class PagingClient implements GitHubClient {
  readonly requests: string[] = [];

  request<T>(
    method: string,
    path: string,
    options: import("@octosmith/octosmith").GitHubRequestOptions = {},
  ): Promise<T> {
    if (method !== "GET") {
      throw new Error("Unexpected method: " + method);
    }

    return this.get(path, options.query);
  }

  get<T>(
    path: string,
    query: Readonly<Record<string, GitHubQueryValue>> = {},
  ): Promise<T> {
    const page = Number(query.page ?? 1);
    this.requests.push(path + "?page=" + page);

    if (path === "/repos/acme/sample/teams") {
      const count = page === 1 ? 100 : 1;
      return Promise.resolve(
        Array.from({ length: count }, (_, index) => ({
          slug: "team-" + ((page - 1) * 100 + index),
          permission: "pull",
        })) as T,
      );
    }

    if (path === "/repos/acme/sample/actions/variables") {
      const count = page === 1 ? 100 : 1;
      return Promise.resolve({
        variables: Array.from({ length: count }, (_, index) => ({
          name: "VAR_" + ((page - 1) * 100 + index),
          value: String((page - 1) * 100 + index),
        })),
      } as T);
    }

    if (path === "/repos/acme/sample/dependabot/secrets") {
      const count = page === 1 ? 100 : 1;
      return Promise.resolve({
        secrets: Array.from({ length: count }, (_, index) => ({
          name: "SECRET_" + ((page - 1) * 100 + index),
        })),
      } as T);
    }

    throw new Error("Unexpected request: " + path);
  }
}

Deno.test("state source paginates array and wrapped collections", async () => {
  const client = new PagingClient();
  const source = new GitHubRepositoryStateSource(client, "acme");

  const [teams, variables, dependabotSecrets] = await Promise.all([
    source.getTeams("sample"),
    source.getActionsVariables("sample"),
    source.getDependabotSecrets("sample"),
  ]);

  assertEquals(teams.length, 101);
  assertEquals(teams[100].team, "team-100");
  assertEquals(variables.length, 101);
  assertEquals(variables[100], { name: "VAR_100", value: "100" });
  assertEquals(dependabotSecrets.length, 101);
  assertEquals(dependabotSecrets[100], "SECRET_100");
  assertEquals(client.requests.sort(), [
    "/repos/acme/sample/actions/variables?page=1",
    "/repos/acme/sample/actions/variables?page=2",
    "/repos/acme/sample/dependabot/secrets?page=1",
    "/repos/acme/sample/dependabot/secrets?page=2",
    "/repos/acme/sample/teams?page=1",
    "/repos/acme/sample/teams?page=2",
  ]);
});

Deno.test("Agents collections follow total_count when GitHub caps page size", async () => {
  const requests: string[] = [];
  const names = Array.from({ length: 65 }, (_, index) => "ITEM_" + index);
  const client: GitHubClient = {
    request<T>(method: string, path: string): Promise<T> {
      throw new Error("Unexpected request: " + method + " " + path);
    },
    get<T>(
      path: string,
      query: Readonly<Record<string, GitHubQueryValue>> = {},
    ): Promise<T> {
      const page = Number(query.page);
      requests.push(path + "?page=" + page);
      // GitHub caps Agents variables at 30 per page regardless of per_page.
      const items = names.slice((page - 1) * 30, page * 30);
      if (path === "/repos/acme/sample/agents/variables") {
        return Promise.resolve({
          total_count: names.length,
          variables: items.map((name) => ({ name, value: "v-" + name })),
        } as T);
      }
      if (path === "/repos/acme/sample/agents/secrets") {
        return Promise.resolve({
          total_count: names.length,
          secrets: items.map((name) => ({ name })),
        } as T);
      }
      throw new Error("Unexpected request: " + path);
    },
  };
  const source = new GitHubRepositoryStateSource(client, "acme");

  const [secrets, variables] = await Promise.all([
    source.getAgentsSecrets("sample"),
    source.getAgentsVariables("sample"),
  ]);

  assertEquals(secrets, names);
  assertEquals(variables[64], { name: "ITEM_64", value: "v-ITEM_64" });
  assertEquals(variables.length, 65);
  assertEquals(requests.sort(), [
    "/repos/acme/sample/agents/secrets?page=1",
    "/repos/acme/sample/agents/secrets?page=2",
    "/repos/acme/sample/agents/secrets?page=3",
    "/repos/acme/sample/agents/variables?page=1",
    "/repos/acme/sample/agents/variables?page=2",
    "/repos/acme/sample/agents/variables?page=3",
  ]);
});

Deno.test("Actions and environment variables are read past GitHub's 30-item page cap", async () => {
  const requests: string[] = [];
  const names = Array.from({ length: 31 }, (_, index) => "VAR_" + index);
  const client: GitHubClient = {
    request<T>(method: string, path: string): Promise<T> {
      throw new Error("Unexpected request: " + method + " " + path);
    },
    get<T>(
      path: string,
      query: Readonly<Record<string, GitHubQueryValue>> = {},
    ): Promise<T> {
      const page = Number(query.page);
      requests.push(path + "?page=" + page);
      // per_page=100 is requested, but GitHub returns at most 30 variables.
      const variables = names.slice((page - 1) * 30, page * 30).map((name) => ({
        name,
        value: name.toLowerCase(),
      }));
      if (path === "/repos/acme/sample/actions/variables") {
        return Promise.resolve({ total_count: names.length, variables } as T);
      }
      if (path === "/repos/acme/sample/environments") {
        return Promise.resolve({
          total_count: 1,
          environments: [{ name: "production" }],
        } as T);
      }
      if (path === "/repos/acme/sample/environments/production/secrets") {
        return Promise.resolve({ total_count: 0, secrets: [] } as T);
      }
      if (path === "/repos/acme/sample/environments/production/variables") {
        return Promise.resolve({ total_count: names.length, variables } as T);
      }
      throw new Error("Unexpected request: " + path);
    },
  };
  const source = new GitHubRepositoryStateSource(client, "acme");

  const variables = await source.getActionsVariables("sample");
  const environments = await source.getEnvironments("sample");

  assertEquals(variables.map(({ name }) => name), names);
  assertEquals(environments[0].variables.map(({ name }) => name), names);
  assertEquals(
    requests.filter((request) => request.includes("/actions/variables")),
    [
      "/repos/acme/sample/actions/variables?page=1",
      "/repos/acme/sample/actions/variables?page=2",
    ],
  );
});

type ScriptedPage = {
  readonly total?: number;
  readonly names: readonly string[];
};

/**
 * A client serving a wrapped variables listing. Each request for page 1 starts
 * the next scripted attempt; the last attempt repeats.
 */
function scriptedVariablesClient(
  attempts: readonly (readonly ScriptedPage[])[],
  requests: string[] = [],
): GitHubClient {
  let attempt = -1;
  return {
    request<T>(method: string, path: string): Promise<T> {
      throw new Error("Unexpected request: " + method + " " + path);
    },
    get<T>(
      _path: string,
      query: Readonly<Record<string, GitHubQueryValue>> = {},
    ): Promise<T> {
      const pageNumber = Number(query.page);
      if (pageNumber === 1) {
        attempt = Math.min(attempt + 1, attempts.length - 1);
      }
      requests.push(attempt + ":" + pageNumber);
      const page = attempts[attempt][pageNumber - 1] ?? { names: [] };
      return Promise.resolve({
        ...(page.total !== undefined && { total_count: page.total }),
        variables: page.names.map((name) => ({ name, value: "v" })),
      } as T);
    },
  };
}

const variableNames = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => "VAR_" + (from + index));
const firstThirty = variableNames(0, 30);

Deno.test("inconsistent wrapped listings under a stable count fail at once", async () => {
  const cases = {
    "an empty page before total_count is reached": [
      { total: 40, names: firstThirty },
      { total: 40, names: [] },
    ],
    "a repeated page": [
      { total: 60, names: firstThirty },
      { total: 60, names: firstThirty },
    ],
  };
  for (const [scenario, pages] of Object.entries(cases)) {
    const requests: string[] = [];
    const source = new GitHubRepositoryStateSource(
      scriptedVariablesClient([pages], requests),
      "acme",
    );
    await assertRejects(
      () => source.getActionsVariables("sample"),
      Error,
      "Incomplete listing of /repos/acme/sample/actions/variables",
      scenario,
    );
    assertEquals(requests, ["0:1", "0:2"], scenario);
  }
});

Deno.test("a listing that changes between pages restarts and skips no items", async () => {
  // VAR_0 is deleted after page 1. GitHub reports the smaller total and the
  // offsets shift, so VAR_30 moves onto page 1 and page 2 comes back empty.
  // Accepting that pass would keep the deleted VAR_0 and miss VAR_30.
  const requests: string[] = [];
  const source = new GitHubRepositoryStateSource(
    scriptedVariablesClient([
      [{ total: 31, names: firstThirty }, { total: 30, names: [] }],
      [{ total: 30, names: variableNames(1, 31) }],
    ], requests),
    "acme",
  );

  assertEquals(
    (await source.getActionsVariables("sample")).map(({ name }) => name),
    variableNames(1, 31),
  );
  assertEquals(requests, ["0:1", "0:2", "1:1"]);
});

Deno.test("a listing that keeps changing fails after bounded restarts", async () => {
  const requests: string[] = [];
  const source = new GitHubRepositoryStateSource(
    scriptedVariablesClient([
      [
        { total: 31, names: firstThirty },
        { total: 32, names: ["VAR_29", "VAR_30"] },
      ],
    ], requests),
    "acme",
  );

  await assertRejects(
    () => source.getActionsVariables("sample"),
    Error,
    "changed while it was read in each of 3 attempts",
  );
  assertEquals(requests, ["0:1", "0:2", "0:1", "0:2", "0:1", "0:2"]);
});

Deno.test("a count that disappears mid-read counts as a change", async () => {
  const restarted: string[] = [];
  const recovering = new GitHubRepositoryStateSource(
    scriptedVariablesClient([
      [{ total: 31, names: firstThirty }, { names: [] }],
      [{ total: 31, names: firstThirty }, { total: 31, names: ["VAR_30"] }],
    ], restarted),
    "acme",
  );

  assertEquals(
    (await recovering.getActionsVariables("sample")).map(({ name }) => name),
    variableNames(0, 31),
  );
  assertEquals(restarted, ["0:1", "0:2", "1:1", "1:2"]);

  const persistent: string[] = [];
  const failing = new GitHubRepositoryStateSource(
    scriptedVariablesClient([
      [{ total: 31, names: firstThirty }, { names: [] }],
    ], persistent),
    "acme",
  );
  await assertRejects(
    () => failing.getActionsVariables("sample"),
    Error,
    "changed while it was read in each of 3 attempts",
  );
  assertEquals(persistent, ["0:1", "0:2", "0:1", "0:2", "0:1", "0:2"]);
});

Deno.test("wrapped listings without total_count keep the page-size rule", async () => {
  const source = new GitHubRepositoryStateSource(
    scriptedVariablesClient([[{ names: firstThirty }]]),
    "acme",
  );

  assertEquals((await source.getActionsVariables("sample")).length, 30);
});

class MappingStateClient implements GitHubClient {
  request<T>(
    method: string,
    path: string,
    _options: import("@octosmith/octosmith").GitHubRequestOptions = {},
  ): Promise<T> {
    if (method !== "GET") {
      throw new Error("Unexpected method: " + method);
    }

    if (path.endsWith("/actions/oidc/customization/sub")) {
      return Promise.resolve({
        use_default: false,
        use_immutable_subject: true,
      } as T);
    }

    return this.get(path);
  }

  get<T>(
    path: string,
    _query: Readonly<Record<string, GitHubQueryValue>> = {},
  ): Promise<T> {
    if (path.endsWith("/actions/permissions")) {
      return Promise.resolve({
        enabled: true,
        allowed_actions: "all",
        sha_pinning_required: false,
      } as T);
    }

    if (path.endsWith("/rulesets")) {
      return Promise.resolve([
        { id: 1, source_type: "Repository" },
        { id: 2, source_type: "Repository" },
      ] as T);
    }

    if (path.endsWith("/rulesets/1")) {
      return Promise.resolve({
        id: 1,
        name: "protect",
        target: "branch",
        enforcement: "active",
        bypass_actors: [],
        conditions: {
          ref_name: {
            include: ["~DEFAULT_BRANCH"],
            exclude: [],
          },
        },
        rules: [
          {
            type: "branch_name_pattern",
            parameters: {
              operator: "starts_with",
              pattern: "pull-request",
            },
          },
          {
            type: "required_status_checks",
            parameters: {
              do_not_enforce_on_create: false,
              required_status_checks: [{
                context: "ci",
                integration_id: 123,
              }],
              strict_required_status_checks_policy: true,
            },
          },
          {
            type: "required_deployments",
            parameters: {
              required_deployment_environments: ["production"],
            },
          },
          {
            type: "code_scanning",
            parameters: {
              code_scanning_tools: [{
                tool: "CodeQL",
                alerts_threshold: "errors_and_warnings",
                security_alerts_threshold: "high_or_higher",
              }],
            },
          },
          {
            type: "merge_queue",
            parameters: {
              check_response_timeout_minutes: 60,
              grouping_strategy: "ALLGREEN",
              max_entries_to_build: 5,
              max_entries_to_merge: 5,
              merge_method: "SQUASH",
              min_entries_to_merge: 1,
              min_entries_to_merge_wait_minutes: 0,
            },
          },
          {
            type: "pull_request",
            parameters: {
              allowed_merge_methods: ["squash"],
              dismiss_stale_reviews_on_push: true,
              dismissal_restriction: {
                enabled: true,
                allowed_actors: [{
                  id: 42,
                  type: "IntegrationInstallation",
                }],
              },
              require_code_owner_review: true,
              require_last_push_approval: true,
              required_approving_review_count: 1,
              required_review_thread_resolution: true,
              required_reviewers: [{
                file_patterns: ["src/**"],
                minimum_approvals: 2,
                reviewer: {
                  id: 77,
                  type: "Team",
                },
              }],
            },
          },
        ],
      } as T);
    }

    if (path.endsWith("/rulesets/2")) {
      return Promise.resolve({
        id: 2,
        name: "push",
        target: "push",
        enforcement: "active",
        bypass_actors: [],
        rules: [{
          type: "max_file_size",
          parameters: {
            max_file_size: 25,
          },
        }],
      } as T);
    }

    throw new Error("Unexpected GET " + path);
  }
}

Deno.test("state source distinguishes organization OIDC templates", async () => {
  const source = new GitHubRepositoryStateSource(
    new MappingStateClient(),
    "acme",
  );

  const oidc = await source.getActionsOidcSettings("sample");

  assertEquals(oidc, {
    subjectClaimTemplate: { source: "organization" },
    immutableSubject: true,
  });
});

Deno.test("ruleset state mapping preserves literals and maps enum fields", async () => {
  const source = new GitHubRepositoryStateSource(
    new MappingStateClient(),
    "acme",
  );

  const rulesets = await source.getRulesets("sample");
  assertEquals(rulesets.length, 2);
  const rules = rulesets[0].rules;

  assertEquals(
    "conditions" in rulesets[0] ? rulesets[0].conditions : undefined,
    {
      refName: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
  );
  assertEquals(rules[0], {
    type: "branch-name-pattern",
    operator: "starts-with",
    pattern: "pull-request",
  });
  assertEquals(rules[1], {
    type: "required-status-checks",
    doNotEnforceOnCreate: false,
    checks: [{ context: "ci", integrationId: 123 }],
    strict: true,
  });
  assertEquals(rules[2], {
    type: "required-deployments",
    environments: ["production"],
  });
  assertEquals(rules[3], {
    type: "code-scanning",
    tools: [{
      tool: "CodeQL",
      alertsThreshold: "errors-and-warnings",
      securityAlertsThreshold: "high-or-higher",
    }],
  });
  assertEquals(rules[4], {
    type: "merge-queue",
    checkResponseTimeoutMinutes: 60,
    groupingStrategy: "all-green",
    maxEntriesToBuild: 5,
    maxEntriesToMerge: 5,
    mergeMethod: "squash",
    minEntriesToMerge: 1,
    minEntriesToMergeWaitMinutes: 0,
  });
  assertEquals(
    (rules[5] as Extract<
      typeof rules[number],
      { readonly type: "pull-request" }
    >).requiredReviewers,
    [{
      reviewerTeamId: 77,
      filePatterns: ["src/**"],
      minimumApprovals: 2,
    }],
  );
  assertEquals(
    (rules[5] as Extract<
      typeof rules[number],
      { readonly type: "pull-request" }
    >).dismissalRestriction,
    {
      enabled: true,
      allowedActors: [{
        id: 42,
        type: "integration-installation",
      }],
    },
  );

  assertEquals(rulesets[1].rules, [{
    type: "max-file-size",
    maxFileSizeMb: 25,
  }]);
});

Deno.test("documented ruleset state supports sparse planner updates", async () => {
  const source = new GitHubRepositoryStateSource(
    new MappingStateClient(),
    "acme",
  );
  const rulesets = await source.getRulesets("sample");

  const plan = buildPlan(
    currentState({ rulesets }),
    {
      repository: "sample",
      template: "code",
      rulesets: [{
        name: "protect",
        rules: [{
          type: "required-status-checks",
          strict: false,
        }],
      }],
    },
  );

  const update = plan.operations[0];
  assertEquals(update.type, "update-ruleset");
  if (update.type !== "update-ruleset") {
    throw new Error("Expected update-ruleset");
  }

  assertEquals(update.changes.rules?.[1], {
    type: "required-status-checks",
    doNotEnforceOnCreate: false,
    checks: [{ context: "ci", integrationId: 123 }],
    strict: false,
  });
  assertEquals(update.changes.rules?.[0], {
    type: "branch-name-pattern",
    operator: "starts-with",
    pattern: "pull-request",
  });
  assertEquals(update.changes.enforcement, undefined);
});

Deno.test("managed files preserve UTF-8 content and SHA", async () => {
  const source = fileSource(
    new Response(
      JSON.stringify({
        type: "file",
        content: encodeBase64("ciao 👋"),
        encoding: "base64",
        sha: "abc123",
      }),
      { status: 200 },
    ),
  );

  assertEquals(await source.getFile("sample", "README.md"), {
    path: "README.md",
    content: "ciao 👋",
    sha: "abc123",
  });
});

Deno.test("managed file 404 returns undefined", async () => {
  const source = fileSource(
    new Response(
      JSON.stringify({ message: "Not Found" }),
      { status: 404, statusText: "Not Found" },
    ),
  );

  assertEquals(await source.getFile("sample", "missing.txt"), undefined);
});

Deno.test("managed file directory responses are rejected", async () => {
  const source = fileSource(
    new Response(
      JSON.stringify({
        type: "dir",
        content: "",
        encoding: "base64",
        sha: "abc123",
      }),
      { status: 200 },
    ),
  );

  await assertRejects(
    () => source.getFile("sample", "docs"),
    Error,
    "Managed path is not a base64 file: docs",
  );
});

Deno.test("managed files reject unsupported encodings", async () => {
  const source = fileSource(
    new Response(
      JSON.stringify({
        type: "file",
        content: "hello",
        encoding: "utf-8",
        sha: "abc123",
      }),
      { status: 200 },
    ),
  );

  await assertRejects(
    () => source.getFile("sample", "README.md"),
    Error,
    "Managed path is not a base64 file: README.md",
  );
});

Deno.test("managed file permission failures propagate", async () => {
  const source = fileSource(
    new Response(
      JSON.stringify({ message: "Forbidden" }),
      { status: 403, statusText: "Forbidden" },
    ),
  );

  await assertRejects(
    () => source.getFile("sample", "README.md"),
    Error,
    "403 Forbidden",
  );
});

function fileSource(response: Response): GitHubRepositoryStateSource {
  const client = new FetchGitHubClient({
    token: "token",
    fetch: () => Promise.resolve(response.clone()),
  });

  return new GitHubRepositoryStateSource(client, "acme");
}

function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
}
