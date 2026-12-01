import sodium from "libsodium-wrappers";
import { buildPlan } from "@octosmith/octosmith";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  FetchGitHubClient,
  type GitHubClient,
  type GitHubQueryValue,
  GitHubRepositoryMutationSink,
  GitHubRepositoryStateSource,
  GitHubRequestError,
} from "@octosmith/octosmith";
import { currentState } from "../plan/fixtures.ts";

Deno.test("labels use POST, PATCH and DELETE with encoded existing names", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "create-label",
    label: {
      name: "security",
      color: "b60205",
      description: "Security findings",
    },
  });
  await sink.apply("sample", {
    type: "update-label",
    name: "severity:medium / review",
    label: { name: "severity:medium / review", color: "fbca04" },
  });
  await sink.apply("sample", {
    type: "update-label",
    name: "security",
    label: { name: "Security", color: "b60205", description: "" },
  });
  await sink.apply("sample", {
    type: "delete-label",
    name: "severity:low / old",
  });
  assertEquals(client.requests, [
    {
      method: "POST",
      path: "/repos/acme/sample/labels",
      body: {
        name: "security",
        color: "b60205",
        description: "Security findings",
      },
    },
    {
      method: "PATCH",
      path: "/repos/acme/sample/labels/severity%3Amedium%20%2F%20review",
      body: { new_name: "severity:medium / review", color: "fbca04" },
    },
    {
      method: "PATCH",
      path: "/repos/acme/sample/labels/security",
      body: { new_name: "Security", color: "b60205", description: "" },
    },
    {
      method: "DELETE",
      path: "/repos/acme/sample/labels/severity%3Alow%20%2F%20old",
      body: undefined,
    },
  ]);
});

Deno.test("squash title and message changes are sent in the same repository PATCH", async () => {
  const current = currentState();
  const plan = buildPlan({
    ...current,
    settings: {
      ...current.settings,
      merge: {
        ...current.settings.merge,
        squashMergeCommitTitle: "commit-or-pull-request-title",
        squashMergeCommitMessage: "commit-messages",
      },
    },
  }, {
    repository: current.repository,
    template: "repository:code",
    settings: {
      merge: {
        squashMergeCommitTitle: "pull-request-title",
        squashMergeCommitMessage: "blank",
      },
    },
  });
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });
  assertEquals(plan.operations.length, 1);
  await sink.apply(plan.repository, plan.operations[0]);
  assertEquals(client.requests, [{
    method: "PATCH",
    path: "/repos/acme/" + current.repository,
    body: {
      squash_merge_commit_title: "PR_TITLE",
      squash_merge_commit_message: "BLANK",
    },
  }]);
});

interface Call {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, GitHubQueryValue>>;
}

class EnvironmentClient implements GitHubClient {
  readonly calls: Call[] = [];

  request<T>(
    method: string,
    path: string,
    options: import("@octosmith/octosmith").GitHubRequestOptions = {},
  ): Promise<T> {
    this.calls.push({ method, path, query: options.query });

    if (method === "GET") {
      return this.get(path, options.query);
    }

    if (method === "POST" && path.endsWith("/git/blobs")) {
      return Promise.resolve({ sha: "blob-sha" } as T);
    }
    if (method === "POST" && path.endsWith("/git/trees")) {
      return Promise.resolve({ sha: "tree-sha" } as T);
    }
    if (method === "POST" && path.endsWith("/git/commits")) {
      return Promise.resolve({ sha: "commit-sha" } as T);
    }

    return Promise.resolve(undefined as T);
  }

  get<T>(
    path: string,
    query: Readonly<Record<string, GitHubQueryValue>> = {},
  ): Promise<T> {
    this.calls.push({ method: "GET", path, query });

    if (path.endsWith("/variables")) {
      const page = Number(query.page ?? 1);
      const variables = page === 1
        ? [
          { name: "KEEP", value: "old" },
          ...Array.from({ length: 99 }, (_, index) => ({
            name: "EXTRA_" + index,
            value: "x",
          })),
        ]
        : [{ name: "LATE", value: "x" }];

      return Promise.resolve({ variables } as T);
    }
    if (path.endsWith("/secrets")) {
      return Promise.resolve({
        secrets: [{ name: "KEEP_SECRET" }, { name: "REMOVE_SECRET" }],
      } as T);
    }

    throw new Error("Unexpected GET " + path);
  }
}

Deno.test("environment sync preserves sparse siblings and paginates strict cleanup", async () => {
  const sparseClient = new EnvironmentClient();
  const sparseSink = new GitHubRepositoryMutationSink({
    client: sparseClient,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sparseSink.apply("sample", {
    type: "update-environment",
    collections: "explicit",
    environment: {
      name: "production",
      variables: [{ name: "KEEP", value: "new" }],
    },
  });

  assertEquals(
    sparseClient.calls.filter((call) => call.method === "DELETE"),
    [],
  );

  const strictClient = new EnvironmentClient();
  const strictSink = new GitHubRepositoryMutationSink({
    client: strictClient,
    owner: "acme",
    secretValue: () => "unused",
  });

  await strictSink.apply("sample", {
    type: "update-environment",
    collections: "strict",
    preserveSecrets: ["KEEP_SECRET"],
    preserveVariables: ["LATE"],
    environment: {
      name: "production",
      secrets: [],
      variables: [{ name: "KEEP", value: "new" }],
    },
  });

  assert(
    strictClient.calls.some((call) =>
      call.method === "GET" &&
      call.path.endsWith("/variables") &&
      call.query?.page === 2
    ),
  );
  assert(
    strictClient.calls.some((call) =>
      call.method === "DELETE" &&
      call.path.endsWith("/variables/EXTRA_0")
    ),
  );
  assertEquals(
    strictClient.calls.some((call) =>
      call.method === "DELETE" && call.path.endsWith("/variables/LATE")
    ),
    false,
  );
  assert(
    strictClient.calls.some((call) =>
      call.method === "DELETE" &&
      call.path.endsWith("/secrets/REMOVE_SECRET")
    ),
  );
  assertEquals(
    strictClient.calls.some((call) =>
      call.method === "DELETE" &&
      call.path.endsWith("/secrets/KEEP_SECRET")
    ),
    false,
  );
});

Deno.test("environment sync reads variables past GitHub's 30-item page cap", async () => {
  // GitHub returns at most 30 variables per page even when per_page=100.
  const names = Array.from({ length: 31 }, (_, index) => "VAR_" + index);
  const calls: string[] = [];
  const client: GitHubClient = {
    request<T>(method: string, path: string): Promise<T> {
      calls.push(method + " " + path);
      return Promise.resolve(undefined as T);
    },
    get<T>(
      path: string,
      query: Readonly<Record<string, GitHubQueryValue>> = {},
    ): Promise<T> {
      const page = Number(query.page);
      calls.push("GET " + path + "?page=" + page);
      if (path.endsWith("/variables")) {
        return Promise.resolve({
          total_count: names.length,
          variables: names.slice((page - 1) * 30, page * 30).map((name) => ({
            name,
            value: "old",
          })),
        } as T);
      }
      return Promise.resolve({ total_count: 0, secrets: [] } as T);
    },
  };
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-environment",
    collections: "strict",
    environment: {
      name: "production",
      variables: [{ name: "VAR_30", value: "new" }],
    },
  });

  const base = "/repos/acme/sample/environments/production/variables";
  // VAR_30 is only on page 2: it must be updated, not created, and kept.
  assertEquals(
    calls.filter((call) =>
      call.includes("/variables") && !call.startsWith("DELETE")
    ),
    [base + "?page=1", base + "?page=2", "PATCH " + base + "/VAR_30"]
      .map((call) => call.startsWith("PATCH") ? call : "GET " + call),
  );
  assertEquals(
    calls.filter((call) => call.startsWith("DELETE")).length,
    30,
  );
  assertEquals(calls.includes("DELETE " + base + "/VAR_30"), false);
});

Deno.test("manual secret policy never reaches secret transport on environment create or update", async () => {
  const client = new EnvironmentClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => {
      throw new Error("Excluded secrets must not be resolved");
    },
  });
  const plan = buildPlan(
    currentState({
      environments: [{
        name: "production",
        secrets: ["KEEP_SECRET"],
        variables: [],
      }],
    }),
    {
      repository: "sample",
      template: "repository:code",
      secretsExcluded: true,
      collections: "strict",
      environments: [
        { name: "production", variables: [{ name: "KEEP", value: "new" }] },
        { name: "staging", variables: [{ name: "KEEP", value: "new" }] },
      ],
    },
  );
  assertEquals(plan.operations.map((operation) => operation.type), [
    "update-environment",
    "create-environment",
  ]);
  for (const operation of plan.operations) {
    await sink.apply("sample", operation);
  }
  assertEquals(
    client.calls.some((call) => call.path.includes("/secrets")),
    false,
  );
  assert(
    client.calls.some((call) =>
      call.method === "DELETE" && call.path.includes("/variables/EXTRA_0")
    ),
  );
});

Deno.test("environment create preserves skipped values that appear concurrently", async () => {
  const client = new EnvironmentClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "create-environment",
    preserveSecrets: ["KEEP_SECRET"],
    preserveVariables: ["LATE"],
    environment: {
      name: "staging",
      secrets: [],
      variables: [],
    },
  });

  assertEquals(
    client.calls.some((call) =>
      call.method === "DELETE" && call.path.endsWith("/secrets/KEEP_SECRET")
    ),
    false,
  );
  assertEquals(
    client.calls.some((call) =>
      call.method === "DELETE" && call.path.endsWith("/variables/LATE")
    ),
    false,
  );
  assert(
    client.calls.some((call) =>
      call.method === "DELETE" && call.path.endsWith("/secrets/REMOVE_SECRET")
    ),
  );
  assert(
    client.calls.some((call) =>
      call.method === "DELETE" && call.path.endsWith("/variables/EXTRA_0")
    ),
  );
});

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

class MappingClient implements GitHubClient {
  readonly requests: RecordedRequest[] = [];
  readonly gets: string[] = [];

  constructor(
    readonly actionsPermissions: {
      enabled: boolean;
      allowed_actions: "all" | "local_only" | "selected";
      sha_pinning_required?: boolean;
    } = {
      enabled: true,
      allowed_actions: "all",
      sha_pinning_required: false,
    },
  ) {}

  request<T>(
    method: string,
    path: string,
    options: import("@octosmith/octosmith").GitHubRequestOptions = {},
  ): Promise<T> {
    this.requests.push({ method, path, body: options.body });

    if (
      method === "GET" &&
      path.endsWith("/contents/README.md") &&
      options.allowNotFound
    ) {
      return Promise.resolve(undefined as T);
    }

    if (method === "GET") {
      return this.get(path, options.query);
    }

    if (method === "POST" && path.endsWith("/git/blobs")) {
      return Promise.resolve({ sha: "blob-sha" } as T);
    }
    if (method === "POST" && path.endsWith("/git/trees")) {
      return Promise.resolve({ sha: "tree-sha" } as T);
    }
    if (method === "POST" && path.endsWith("/git/commits")) {
      return Promise.resolve({ sha: "commit-sha" } as T);
    }

    return Promise.resolve(undefined as T);
  }

  get<T>(
    path: string,
    _query: Readonly<Record<string, GitHubQueryValue>> = {},
  ): Promise<T> {
    this.gets.push(path);
    if (path.endsWith("/rulesets/1")) {
      return Promise.resolve({
        id: 1,
        name: "protect",
        target: "branch",
        enforcement: "active",
        bypass_actors: [{
          actor_id: 7,
          actor_type: "Team",
          bypass_mode: "always",
        }],
        conditions: {
          ref_name: {
            include: ["~DEFAULT_BRANCH"],
            exclude: [],
          },
        },
        rules: [],
      } as T);
    }

    if (path.endsWith("/actions/permissions")) {
      return Promise.resolve(this.actionsPermissions as T);
    }

    if (path.endsWith("/actions/permissions/selected-actions")) {
      return Promise.resolve({
        github_owned_allowed: false,
        verified_allowed: false,
        patterns_allowed: [],
      } as T);
    }

    if (path.endsWith("/actions/oidc/customization/sub")) {
      return Promise.resolve({
        use_default: true,
        use_immutable_subject: false,
      } as T);
    }

    if (path === "/repos/acme/sample") {
      return Promise.resolve({ default_branch: "main" } as T);
    }
    if (path.endsWith("/git/ref/heads/main")) {
      return Promise.resolve({ object: { sha: "base-sha" } } as T);
    }
    if (path.endsWith("/git/commits/base-sha")) {
      return Promise.resolve({ tree: { sha: "base-tree-sha" } } as T);
    }

    throw new Error("Unexpected GET " + path);
  }
}

Deno.test("ruleset updates materialize a complete GitHub document", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-ruleset",
    id: 1,
    changes: {
      name: "protect",
      enforcement: "evaluate",
    },
  });

  const update = client.requests.find((request) =>
    request.method === "PUT" && request.path.endsWith("/rulesets/1")
  );

  assertEquals(update?.body, {
    name: "protect",
    target: "branch",
    enforcement: "evaluate",
    bypass_actors: [{
      actor_id: 7,
      actor_type: "Team",
      bypass_mode: "always",
    }],
    conditions: {
      ref_name: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
    rules: [],
  });
});

Deno.test("ruleset transition to push drops ref conditions", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-ruleset",
    id: 1,
    changes: {
      name: "protect",
      target: "push",
    },
  });

  const update = client.requests.find((request) =>
    request.method === "PUT" && request.path.endsWith("/rulesets/1")
  )?.body as Record<string, unknown>;

  assertEquals(update.target, "push");
  assertEquals("conditions" in update, false);
});

Deno.test("ruleset mapping preserves literals and maps only enum fields", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "create-ruleset",
    ruleset: {
      name: "protect",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: {
        refName: {
          include: ["~DEFAULT_BRANCH"],
          exclude: [],
        },
      },
      rules: [
        {
          type: "branch-name-pattern",
          operator: "starts-with",
          pattern: "pull-request",
        },
        {
          type: "required-status-checks",
          doNotEnforceOnCreate: false,
          checks: [{ context: "ci", integrationId: 123 }],
          strict: true,
        },
        {
          type: "required-deployments",
          environments: ["production"],
        },
        {
          type: "code-scanning",
          tools: [{
            tool: "CodeQL",
            alertsThreshold: "errors-and-warnings",
            securityAlertsThreshold: "high-or-higher",
          }],
        },
        {
          type: "merge-queue",
          checkResponseTimeoutMinutes: 60,
          groupingStrategy: "all-green",
          maxEntriesToBuild: 5,
          maxEntriesToMerge: 5,
          mergeMethod: "squash",
          minEntriesToMerge: 1,
          minEntriesToMergeWaitMinutes: 0,
        },
        {
          type: "pull-request",
          allowedMergeMethods: ["squash"],
          dismissStaleReviewsOnPush: true,
          dismissalRestriction: {
            enabled: true,
            allowedActors: [{
              id: 42,
              type: "integration-installation",
            }],
          },
          requireCodeOwnerReview: true,
          requireLastPushApproval: true,
          requiredApprovingReviewCount: 1,
          requiredReviewThreadResolution: true,
          requiredReviewers: [{
            reviewerTeamId: 77,
            filePatterns: ["src/**"],
            minimumApprovals: 2,
          }],
        },
      ],
    },
  });

  const body = client.requests.find((request) =>
    request.method === "POST" && request.path.endsWith("/rulesets")
  )?.body as {
    rules: readonly {
      type: string;
      parameters?: Record<string, unknown>;
    }[];
  };

  assertEquals(body.rules[0].parameters, {
    operator: "starts_with",
    pattern: "pull-request",
  });
  assertEquals(body.rules[1].parameters, {
    do_not_enforce_on_create: false,
    required_status_checks: [{ context: "ci", integration_id: 123 }],
    strict_required_status_checks_policy: true,
  });
  assertEquals(body.rules[2].parameters, {
    required_deployment_environments: ["production"],
  });
  assertEquals(body.rules[3].parameters, {
    code_scanning_tools: [{
      tool: "CodeQL",
      alerts_threshold: "errors_and_warnings",
      security_alerts_threshold: "high_or_higher",
    }],
  });
  assertEquals(body.rules[4].parameters, {
    check_response_timeout_minutes: 60,
    grouping_strategy: "ALLGREEN",
    max_entries_to_build: 5,
    max_entries_to_merge: 5,
    merge_method: "SQUASH",
    min_entries_to_merge: 1,
    min_entries_to_merge_wait_minutes: 0,
  });
  assertEquals(body.rules[5].parameters?.required_reviewers, [{
    file_patterns: ["src/**"],
    minimum_approvals: 2,
    reviewer: {
      id: 77,
      type: "Team",
    },
  }]);
  assertEquals(body.rules[5].parameters?.dismissal_restriction, {
    enabled: true,
    allowed_actors: [{
      id: 42,
      type: "IntegrationInstallation",
    }],
  });
});

Deno.test("push rules map max file size to GitHub's parameter name", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "create-ruleset",
    ruleset: {
      name: "push",
      target: "push",
      enforcement: "active",
      bypassActors: [],
      rules: [{
        type: "max-file-size",
        maxFileSizeMb: 25,
      }],
    },
  });

  const body = client.requests.find((request) =>
    request.method === "POST" && request.path.endsWith("/rulesets")
  )?.body as {
    rules: readonly {
      type: string;
      parameters?: Record<string, unknown>;
    }[];
  };

  assertEquals(body.rules[0], {
    type: "max_file_size",
    parameters: {
      max_file_size: 25,
    },
  });
});

Deno.test("disabling Actions sends only enabled false and never accesses selected actions", async () => {
  for (const selectedActions of [undefined, { githubOwnedAllowed: true }]) {
    const client = new MappingClient({
      enabled: true,
      allowed_actions: "selected",
      sha_pinning_required: true,
    });
    const sink = new GitHubRepositoryMutationSink({
      client,
      owner: "acme",
      secretValue: () => "unused",
    });

    await sink.apply("sample", {
      type: "update-actions-settings",
      settings: { enabled: false, selectedActions },
    });

    assertEquals(client.requests, [{
      method: "PUT",
      path: "/repos/acme/sample/actions/permissions",
      body: { enabled: false },
    }]);
    assertEquals(
      client.gets.includes(
        "/repos/acme/sample/actions/permissions/selected-actions",
      ),
      false,
    );
  }
});

Deno.test("enabling Actions preserves current permissions and SHA pinning", async () => {
  const client = new MappingClient({
    enabled: false,
    allowed_actions: "local_only",
    sha_pinning_required: true,
  });
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-actions-settings",
    settings: { enabled: true },
  });

  assertEquals(client.requests, [{
    method: "PUT",
    path: "/repos/acme/sample/actions/permissions",
    body: {
      enabled: true,
      allowed_actions: "local_only",
      sha_pinning_required: true,
    },
  }]);
});

Deno.test("Actions permission updates preserve enabled state and map local-only", async () => {
  const client = new MappingClient({
    enabled: true,
    allowed_actions: "all",
    sha_pinning_required: true,
  });
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-actions-settings",
    settings: { allowedActions: "local-only", shaPinningRequired: false },
  });

  assertEquals(client.requests, [{
    method: "PUT",
    path: "/repos/acme/sample/actions/permissions",
    body: {
      enabled: true,
      allowed_actions: "local_only",
      sha_pinning_required: false,
    },
  }]);
});

Deno.test("selected Actions settings switch the repository to selected mode", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-actions-settings",
    settings: {
      selectedActions: {
        githubOwnedAllowed: true,
      },
    },
  });

  assertEquals(client.requests, [{
    method: "PUT",
    path: "/repos/acme/sample/actions/permissions",
    body: {
      enabled: true,
      allowed_actions: "selected",
      sha_pinning_required: false,
    },
  }, {
    method: "PUT",
    path: "/repos/acme/sample/actions/permissions/selected-actions",
    body: {
      github_owned_allowed: true,
      verified_allowed: false,
      patterns_allowed: [],
    },
  }]);
});

Deno.test("selected Actions settings apply after enabling Actions", async () => {
  const client = new MappingClient({
    enabled: false,
    allowed_actions: "all",
  });
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-actions-settings",
    settings: {
      enabled: true,
      selectedActions: {
        verifiedAllowed: true,
        patternsAllowed: ["acme/*"],
      },
    },
  });

  assertEquals(client.requests, [{
    method: "PUT",
    path: "/repos/acme/sample/actions/permissions",
    body: {
      enabled: true,
      allowed_actions: "selected",
      sha_pinning_required: false,
    },
  }, {
    method: "PUT",
    path: "/repos/acme/sample/actions/permissions/selected-actions",
    body: {
      github_owned_allowed: false,
      verified_allowed: true,
      patterns_allowed: ["acme/*"],
    },
  }]);
});

Deno.test("selected Actions requests require an effectively enabled repository", async () => {
  const client = new MappingClient({
    enabled: false,
    allowed_actions: "selected",
  });
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-actions-settings",
    settings: { selectedActions: { githubOwnedAllowed: true } },
  });

  assertEquals(client.requests, [{
    method: "PUT",
    path: "/repos/acme/sample/actions/permissions",
    body: { enabled: false },
  }]);
  assertEquals(
    client.gets.includes(
      "/repos/acme/sample/actions/permissions/selected-actions",
    ),
    false,
  );
});

Deno.test("organization OIDC templates do not collapse to GitHub defaults", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "update-actions-oidc",
    settings: {
      subjectClaimTemplate: { source: "organization" },
    },
  });

  const update = client.requests.find((request) =>
    request.method === "PUT" &&
    request.path.endsWith("/actions/oidc/customization/sub")
  );

  assertEquals(update?.body, {
    use_default: false,
    use_immutable_subject: false,
  });
});

Deno.test("managed file uploads use one Git commit with UTF-8 blobs", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  const prepared = sink.prepare("sample", [{
    type: "create-file",
    file: {
      path: "README.md",
      ensure: "exact",
      content: "ciao 👋",
    },
  }]);

  await prepared.apply("sample", {
    type: "create-file",
    file: {
      path: "README.md",
      ensure: "exact",
      content: "ciao 👋",
    },
  });

  const blob = client.requests.find((item) =>
    item.method === "POST" && item.path.endsWith("/git/blobs")
  );
  assertEquals(blob?.body, {
    content: "ciao 👋",
    encoding: "utf-8",
  });

  const commit = client.requests.find((item) =>
    item.method === "POST" && item.path.endsWith("/git/commits")
  );
  assertEquals(commit?.body, {
    message: "Octosmith: reconcile managed files",
    tree: "tree-sha",
    parents: ["base-sha"],
  });

  assert(
    client.requests.some((item) =>
      item.method === "PATCH" &&
      item.path.endsWith("/git/refs/heads/main")
    ),
  );
});

class ConcurrentFileClient extends MappingClient {
  constructor(
    readonly current: Readonly<Record<string, { readonly sha: string }>>,
  ) {
    super();
  }

  override request<T>(
    method: string,
    path: string,
    options: import("@octosmith/octosmith").GitHubRequestOptions = {},
  ): Promise<T> {
    if (method === "GET" && path.includes("/contents/")) {
      this.requests.push({ method, path, body: options.body });
      const filePath = decodeURIComponent(path.split("/contents/")[1]);
      return Promise.resolve(this.current[filePath] as T);
    }

    return super.request(method, path, options);
  }
}

Deno.test("managed file delivery rejects concurrent creates", async () => {
  const client = new ConcurrentFileClient({
    "README.md": { sha: "concurrent-sha" },
  });
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await assertRejects(
    () =>
      sink.apply("sample", {
        type: "create-file",
        file: {
          path: "README.md",
          ensure: "exact",
          content: "managed",
        },
      }),
    Error,
    "was created concurrently",
  );

  assertEquals(
    client.requests.some((item) =>
      item.method === "POST" && item.path.endsWith("/git/trees")
    ),
    false,
  );
});

Deno.test("managed file delivery rejects stale update and delete SHAs", async () => {
  for (
    const operation of [
      {
        type: "update-file" as const,
        sha: "planned-sha",
        file: {
          path: "README.md",
          ensure: "exact" as const,
          content: "managed",
        },
      },
      {
        type: "delete-file" as const,
        path: "README.md",
        sha: "planned-sha",
      },
    ]
  ) {
    const client = new ConcurrentFileClient({
      "README.md": { sha: "concurrent-sha" },
    });
    const sink = new GitHubRepositoryMutationSink({
      client,
      owner: "acme",
      secretValue: () => "unused",
    });

    await assertRejects(
      () => sink.apply("sample", operation),
      Error,
      "Managed file changed since planning: README.md",
    );

    assertEquals(
      client.requests.some((item) =>
        item.method === "POST" && item.path.endsWith("/git/trees")
      ),
      false,
    );
  }
});

class SecretClient implements GitHubClient {
  readonly requests: RecordedRequest[] = [];

  constructor(readonly publicKey: string) {}

  request<T>(
    method: string,
    path: string,
    options: import("@octosmith/octosmith").GitHubRequestOptions = {},
  ): Promise<T> {
    this.requests.push({ method, path, body: options.body });

    if (method === "GET") {
      return this.get(path);
    }

    return Promise.resolve(undefined as T);
  }

  get<T>(
    path: string,
    _query: Readonly<Record<string, GitHubQueryValue>> = {},
  ): Promise<T> {
    if (path.endsWith("/secrets/public-key")) {
      return Promise.resolve({
        key_id: "key-1",
        key: this.publicKey,
      } as T);
    }

    throw new Error("Unexpected GET " + path);
  }
}

Deno.test("personal mutation sink rejects unsupported organization operations before requests", async () => {
  const client = new MappingClient();
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "alice",
    ownerType: "User",
    secretValue: () => "unused",
  });
  await assertRejects(
    () =>
      sink.apply("sample", {
        type: "set-team-permission",
        permission: {
          team: "platform",
          permission: { kind: "built-in", name: "pull" },
        },
      }),
    Error,
    "do not support team permissions",
  );
  await assertRejects(
    () =>
      sink.apply("sample", {
        type: "set-custom-property",
        name: "tier",
        value: "service",
      }),
    Error,
    "do not support organization custom properties",
  );
  assertEquals(client.requests, []);
});

Deno.test("personal mutation sink verifies the token before apply or implicit file reconciliation", async () => {
  for (const method of ["apply", "finish"] as const) {
    const calls: string[] = [];
    const client = new FetchGitHubClient({
      token: "test",
      fetch: (input, init) => {
        calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
        return Promise.resolve(Response.json({ login: "Mallory" }));
      },
    });
    const sink = new GitHubRepositoryMutationSink({
      client,
      owner: "alice",
      ownerType: "User",
      secretValue: () => "unused",
      fileChanges: { mode: "pull_request" },
    });
    await assertRejects(
      () =>
        method === "finish" ? sink.finish("sample") : sink.apply("sample", {
          type: "update-repository-settings",
          settings: { hasIssues: false },
        }),
      Error,
      "does not match configured personal owner",
    );
    assertEquals(calls, ["GET /user"]);
  }
});

Deno.test("public sink methods enforce personal capabilities, endpoint ownership, and authentication", async () => {
  const calls: string[] = [];
  const client = new FetchGitHubClient({
    token: "test",
    fetch: (input, init) => {
      calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return Promise.resolve(Response.json({ login: "Mallory" }));
    },
  });
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "alice",
    ownerType: "User",
    secretValue: () => "unused",
  });
  await assertRejects(
    () => sink.updateRepositorySettings("sample", { visibility: "internal" }),
    Error,
    "do not support internal visibility",
  );
  await assertRejects(
    () => sink.setSecret("/repos/bob/sample/actions/secrets", "TOKEN", "VALUE"),
    Error,
    "endpoint for the configured personal owner",
  );
  assertEquals(calls, []);
  await assertRejects(
    () => sink.updateRepositorySettings("sample", { hasIssues: false }),
    Error,
    "does not match configured personal owner",
  );
  assertEquals(calls, ["GET /user"]);
});

Deno.test("apply still dispatches through public sink overrides", async () => {
  class CustomSink extends GitHubRepositoryMutationSink {
    readonly calls: string[] = [];

    override updateRepositorySettings(repository: string): Promise<void> {
      this.calls.push(repository);
      return Promise.resolve();
    }
  }
  const client = new MappingClient();
  const sink = new CustomSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });
  await sink.apply("sample", {
    type: "update-repository-settings",
    settings: { hasIssues: false },
  });
  assertEquals(sink.calls, ["sample"]);
  assertEquals(client.requests, []);
});

Deno.test("Actions secrets are sealed with GitHub's public key", async () => {
  await sodium.ready;
  const keyPair = sodium.crypto_box_keypair();
  const publicKey = sodium.to_base64(
    keyPair.publicKey,
    sodium.base64_variants.ORIGINAL,
  );
  const client = new SecretClient(publicKey);
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "super-secret",
  });

  await sink.apply("sample", {
    type: "set-actions-secret",
    secret: { name: "TOKEN", source: "SOURCE_TOKEN" },
  });

  const request = client.requests.find((item) =>
    item.method === "PUT" && item.path.endsWith("/actions/secrets/TOKEN")
  );
  const body = request?.body as {
    encrypted_value: string;
    key_id: string;
  };
  const encrypted = sodium.from_base64(
    body.encrypted_value,
    sodium.base64_variants.ORIGINAL,
  );
  const decrypted = sodium.crypto_box_seal_open(
    encrypted,
    keyPair.publicKey,
    keyPair.privateKey,
  );

  assertEquals(body.key_id, "key-1");
  assertEquals(sodium.to_string(decrypted), "super-secret");
});

Deno.test("Dependabot secrets are sealed with GitHub's public key", async () => {
  await sodium.ready;
  const keyPair = sodium.crypto_box_keypair();
  const publicKey = sodium.to_base64(
    keyPair.publicKey,
    sodium.base64_variants.ORIGINAL,
  );
  const client = new SecretClient(publicKey);
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "super-secret",
  });

  await sink.apply("sample", {
    type: "set-dependabot-secret",
    secret: { name: "TOKEN", source: "SOURCE_TOKEN" },
  });

  const request = client.requests.find((item) =>
    item.method === "PUT" && item.path.endsWith("/dependabot/secrets/TOKEN")
  );
  const body = request?.body as {
    encrypted_value: string;
    key_id: string;
  };
  const encrypted = sodium.from_base64(
    body.encrypted_value,
    sodium.base64_variants.ORIGINAL,
  );
  const decrypted = sodium.crypto_box_seal_open(
    encrypted,
    keyPair.publicKey,
    keyPair.privateKey,
  );

  assertEquals(body.key_id, "key-1");
  assertEquals(sodium.to_string(decrypted), "super-secret");
});

Deno.test("Agents secrets are sealed with the Agents public key and removed by name", async () => {
  await sodium.ready;
  const keyPair = sodium.crypto_box_keypair();
  const keyReads: string[] = [];
  class KeyRecordingClient extends SecretClient {
    override get<T>(path: string): Promise<T> {
      keyReads.push(path);
      return super.get(path);
    }
  }
  const client = new KeyRecordingClient(
    sodium.to_base64(keyPair.publicKey, sodium.base64_variants.ORIGINAL),
  );
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: (source) => source === "FEED_SOURCE" ? "super-secret" : "",
  });

  await sink.apply("sample", {
    type: "set-agents-secret",
    secret: { name: "FEED_CLIENT_ID", source: "FEED_SOURCE" },
  });
  await sink.apply("sample", {
    type: "remove-agents-secret",
    secret: "OLD SECRET",
  });

  assertEquals(
    client.requests.map(({ method, path }) => method + " " + path),
    [
      "PUT /repos/acme/sample/agents/secrets/FEED_CLIENT_ID",
      "DELETE /repos/acme/sample/agents/secrets/OLD%20SECRET",
    ],
  );
  assertEquals(keyReads, ["/repos/acme/sample/agents/secrets/public-key"]);
  const body = client.requests[0].body as {
    encrypted_value: string;
    key_id: string;
  };
  const decrypted = sodium.crypto_box_seal_open(
    sodium.from_base64(body.encrypted_value, sodium.base64_variants.ORIGINAL),
    keyPair.publicKey,
    keyPair.privateKey,
  );
  assertEquals(body.key_id, "key-1");
  assertEquals(sodium.to_string(decrypted), "super-secret");
});

Deno.test("Agents variables are created, updated and removed through the Agents endpoints", async () => {
  const requests: RecordedRequest[] = [];
  const client: GitHubClient = {
    request<T>(
      method: string,
      path: string,
      options: import("@octosmith/octosmith").GitHubRequestOptions = {},
    ): Promise<T> {
      requests.push({ method, path, body: options.body });
      if (method === "GET") {
        assert(options.allowNotFound);
        return Promise.resolve(
          (path.endsWith("/EXISTING")
            ? { name: "EXISTING", value: "old" }
            : undefined) as T,
        );
      }
      return Promise.resolve(undefined as T);
    },
    get<T>(path: string): Promise<T> {
      throw new Error("Unexpected GET " + path);
    },
  };
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });

  await sink.apply("sample", {
    type: "set-agents-variable",
    variable: { name: "MISSING", value: "new" },
  });
  await sink.apply("sample", {
    type: "set-agents-variable",
    variable: { name: "EXISTING", value: "changed" },
  });
  await sink.apply("sample", { type: "remove-agents-variable", name: "OLD" });

  assertEquals(requests, [
    {
      method: "GET",
      path: "/repos/acme/sample/agents/variables/MISSING",
      body: undefined,
    },
    {
      method: "POST",
      path: "/repos/acme/sample/agents/variables",
      body: { name: "MISSING", value: "new" },
    },
    {
      method: "GET",
      path: "/repos/acme/sample/agents/variables/EXISTING",
      body: undefined,
    },
    {
      method: "PATCH",
      path: "/repos/acme/sample/agents/variables/EXISTING",
      body: { name: "EXISTING", value: "changed" },
    },
    {
      method: "DELETE",
      path: "/repos/acme/sample/agents/variables/OLD",
      body: undefined,
    },
  ]);
});

Deno.test("the raw-endpoint variable writer is not reachable at runtime", () => {
  const sink = new GitHubRepositoryMutationSink({
    client: new MappingClient(),
    owner: "alice",
    ownerType: "User",
    secretValue: () => "unused",
  });

  assertEquals("setVariable" in sink, false);
  assertEquals(Reflect.get(sink, "setVariable"), undefined);
});

Deno.test("personal owners may write Agents secrets on their own repositories", async () => {
  const calls: string[] = [];
  const client = new FetchGitHubClient({
    token: "test",
    fetch: (input, init) => {
      calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return Promise.resolve(Response.json({ login: "Mallory" }));
    },
  });
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "alice",
    ownerType: "User",
    secretValue: () => "unused",
  });

  await assertRejects(
    () => sink.setSecret("/repos/bob/sample/agents/secrets", "TOKEN", "VALUE"),
    Error,
    "endpoint for the configured personal owner",
  );
  assertEquals(calls, []);
  // The owner's own Agents endpoint passes the endpoint check and reaches
  // token verification, which this client fails on purpose.
  await assertRejects(
    () =>
      sink.setSecret("/repos/alice/sample/agents/secrets", "TOKEN", "VALUE"),
    Error,
    "does not match configured personal owner",
  );
  assertEquals(calls, ["GET /user"]);
});

Deno.test("Agents mutations explain 403 and 404 without exposing secret values", async () => {
  const failing = (
    status: number,
    message: string,
    on: (method: string, path: string) => boolean,
  ): GitHubClient => ({
    request<T>(
      method: string,
      path: string,
    ): Promise<T> {
      if (on(method, path)) {
        return Promise.reject(
          new GitHubRequestError(status, "Error", JSON.stringify({ message })),
        );
      }
      // Variable lookups report "missing", so a set uses POST.
      return Promise.resolve(undefined as T);
    },
    get<T>(path: string): Promise<T> {
      if (on("GET", path)) {
        return Promise.reject(
          new GitHubRequestError(status, "Error", JSON.stringify({ message })),
        );
      }
      return Promise.resolve({ key_id: "key-1", key: "unused" } as T);
    },
  });
  const sink = (client: GitHubClient) =>
    new GitHubRepositoryMutationSink({
      client,
      owner: "acme",
      secretValue: () => "super-secret-value",
    });

  const cases = [
    {
      name: "public-key read",
      client: failing(
        403,
        "Resource not accessible by integration",
        (method, path) =>
          method === "GET" && path.endsWith("/agents/secrets/public-key"),
      ),
      operation: {
        type: "set-agents-secret",
        secret: { name: "FEED_CLIENT_ID", source: "FEED_SOURCE" },
      },
      expected: "Cannot set Agents secret FEED_CLIENT_ID for repository sample",
      permission: "write access to the Agent secrets repository permission",
    },
    {
      name: "variable write",
      client: failing(
        403,
        "Resource not accessible by integration",
        (method) => method === "POST",
      ),
      operation: {
        type: "set-agents-variable",
        variable: { name: "REGION", value: "eu-north-1" },
      },
      expected: "Cannot set Agents variable REGION for repository sample",
      permission: "write access to the Agent variables repository permission",
    },
    {
      name: "variable removal",
      client: failing(404, "Not Found", (method) => method === "DELETE"),
      operation: { type: "remove-agents-variable", name: "OLD" },
      expected: "may also have been removed already",
      permission: "write access to the Agent variables repository permission",
    },
  ] as const;

  for (const item of cases) {
    const error = await assertRejects(
      () => sink(item.client).apply("sample", item.operation),
      Error,
      item.expected,
      item.name,
    );
    assertStringIncludes(error.message, item.permission);
    assertStringIncludes(error.message, "GitHub returned");
    assertEquals(error.cause instanceof GitHubRequestError, true);
    assertEquals(error.message.includes("super-secret-value"), false);
  }

  await assertRejects(
    () =>
      sink(failing(500, "boom", (method) => method === "DELETE")).apply(
        "sample",
        { type: "remove-agents-secret", secret: "OLD" },
      ),
    GitHubRequestError,
  );
});

class StatefulRulesetClient implements GitHubClient {
  readonly requests: RecordedRequest[] = [];
  ruleset: Record<string, unknown>;

  constructor(ruleset: Record<string, unknown>) {
    this.ruleset = structuredClone(ruleset);
  }

  request<T>(
    method: string,
    path: string,
    options: import("@octosmith/octosmith").GitHubRequestOptions = {},
  ): Promise<T> {
    this.requests.push({ method, path, body: options.body });

    if (method === "GET") {
      return this.get(path, options.query);
    }

    if (method === "PUT" && path.endsWith("/rulesets/1")) {
      this.ruleset = {
        id: 1,
        source_type: "Repository",
        ...(options.body as Record<string, unknown>),
      };
      return Promise.resolve(this.ruleset as T);
    }

    if (method === "POST" && path.endsWith("/rulesets")) {
      this.ruleset = {
        id: 1,
        source_type: "Repository",
        ...(options.body as Record<string, unknown>),
      };
      return Promise.resolve(this.ruleset as T);
    }

    return Promise.resolve(undefined as T);
  }

  get<T>(
    path: string,
    _query: Readonly<Record<string, GitHubQueryValue>> = {},
  ): Promise<T> {
    if (path.endsWith("/rulesets")) {
      return Promise.resolve([{
        id: 1,
        source_type: "Repository",
      }] as T);
    }

    if (path.endsWith("/rulesets/1")) {
      return Promise.resolve(structuredClone(this.ruleset) as T);
    }

    throw new Error("Unexpected GET " + path);
  }
}

Deno.test("ruleset update preserves unknown dismissal restriction fields", async () => {
  const client = new StatefulRulesetClient({
    id: 1,
    source_type: "Repository",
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
    rules: [{
      type: "pull_request",
      parameters: {
        allowed_merge_methods: ["squash"],
        dismiss_stale_reviews_on_push: false,
        dismissal_restriction: {
          enabled: false,
          allowed_actors: [],
          future_nested_field: "keep",
        },
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_approving_review_count: 0,
        required_review_thread_resolution: false,
        required_reviewers: [],
      },
    }],
  });
  const source = new GitHubRepositoryStateSource(client, "acme");
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });
  const desired = {
    repository: "sample",
    template: "code",
    rulesets: [{
      name: "protect",
      rules: [{
        type: "pull-request",
        requiredReviewThreadResolution: true,
      }],
    }],
  } as const;

  const before = await source.getRulesets("sample");
  const plan = buildPlan(currentState({ rulesets: before }), desired);
  assertEquals(plan.operations.length, 1);

  await sink.apply("sample", plan.operations[0]);

  const restRule = (client.ruleset.rules as readonly {
    parameters: Record<string, unknown>;
  }[])[0];
  assertEquals(restRule.parameters.dismissal_restriction, {
    enabled: false,
    allowed_actors: [],
    future_nested_field: "keep",
  });

  const after = await source.getRulesets("sample");
  assertEquals(buildPlan(currentState({ rulesets: after }), desired), {
    repository: "sample",
    operations: [],
  });
});

Deno.test("ruleset sparse update converges through GitHub round trip", async () => {
  const client = new StatefulRulesetClient({
    id: 1,
    source_type: "Repository",
    name: "protect",
    target: "branch",
    enforcement: "active",
    bypass_actors: [{
      actor_id: 7,
      actor_type: "Team",
      bypass_mode: "always",
    }],
    conditions: {
      ref_name: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
    rules: [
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
      { type: "deletion" },
    ],
  });
  const source = new GitHubRepositoryStateSource(client, "acme");
  const sink = new GitHubRepositoryMutationSink({
    client,
    owner: "acme",
    secretValue: () => "unused",
  });
  const desired = {
    repository: "sample",
    template: "code",
    rulesets: [{
      name: "protect",
      rules: [{
        type: "required-status-checks",
        strict: false,
      }],
    }],
  } as const;

  const before = await source.getRulesets("sample");
  const plan = buildPlan(currentState({ rulesets: before }), desired);
  assertEquals(plan.operations.length, 1);

  await sink.apply("sample", plan.operations[0]);

  const after = await source.getRulesets("sample");
  assertEquals(buildPlan(currentState({ rulesets: after }), desired), {
    repository: "sample",
    operations: [],
  });
  assertEquals(after[0].enforcement, "active");
  assertEquals(after[0].bypassActors, [{
    actorType: "team",
    actorId: 7,
    bypassMode: "always",
  }]);
  assertEquals(
    "conditions" in after[0] ? after[0].conditions : undefined,
    {
      refName: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
  );
  assertEquals(after[0].rules, [
    {
      type: "required-status-checks",
      doNotEnforceOnCreate: false,
      checks: [{ context: "ci", integrationId: 123 }],
      strict: false,
    },
    { type: "deletion" },
  ]);
});

for (
  const [groupingStrategy, restGrouping] of [
    ["all-green", "ALLGREEN"],
    ["head-green", "HEADGREEN"],
  ] as const
) {
  for (
    const [mergeMethod, restMethod] of [
      ["merge", "MERGE"],
      ["squash", "SQUASH"],
      ["rebase", "REBASE"],
    ] as const
  ) {
    Deno.test(
      `merge queue maps ${groupingStrategy} and ${mergeMethod} round trip`,
      async () => {
        const client = new StatefulRulesetClient({
          id: 1,
          source_type: "Repository",
          name: "queue",
          target: "branch",
          enforcement: "active",
          bypass_actors: [],
          conditions: {
            ref_name: {
              include: ["~DEFAULT_BRANCH"],
              exclude: [],
            },
          },
          rules: [],
        });
        const sink = new GitHubRepositoryMutationSink({
          client,
          owner: "acme",
          secretValue: () => "unused",
        });
        const source = new GitHubRepositoryStateSource(client, "acme");

        await sink.apply("sample", {
          type: "create-ruleset",
          ruleset: {
            name: "queue",
            target: "branch",
            enforcement: "active",
            bypassActors: [],
            conditions: {
              refName: {
                include: ["~DEFAULT_BRANCH"],
                exclude: [],
              },
            },
            rules: [{
              type: "merge-queue",
              checkResponseTimeoutMinutes: 60,
              groupingStrategy,
              maxEntriesToBuild: 5,
              maxEntriesToMerge: 5,
              mergeMethod,
              minEntriesToMerge: 1,
              minEntriesToMergeWaitMinutes: 0,
            }],
          },
        });

        const restRule = (client.ruleset.rules as readonly {
          parameters: Record<string, unknown>;
        }[])[0];
        assertEquals(restRule.parameters.grouping_strategy, restGrouping);
        assertEquals(restRule.parameters.merge_method, restMethod);

        const readBack = await source.getRulesets("sample");
        const rule = readBack[0].rules[0];
        assertEquals(
          rule.type === "merge-queue" ? rule.groupingStrategy : undefined,
          groupingStrategy,
        );
        assertEquals(
          rule.type === "merge-queue" ? rule.mergeMethod : undefined,
          mergeMethod,
        );
      },
    );
  }
}
