import type {
  ActionsAllowedActions,
  BuiltInRepositoryPermission,
  CurrentActionsOidcSettings,
  CurrentActionsSettings,
  CurrentFile,
  CurrentRepositorySettings,
  CurrentRuleset,
  CustomPropertyValue,
  Environment,
  Label,
  RepositoryPermission,
  RepositoryVisibility,
  SecretName,
  TeamPermission,
  Variable,
} from "../mod.ts";
import { type GitHubClient, GitHubRequestError } from "./client.ts";
import type {
  RepositoryHistory,
  RepositoryStateSource,
} from "./state_source.ts";

interface RepositoryResponse {
  readonly name: string;
  readonly description: string | null;
  readonly homepage: string | null;
  readonly topics?: readonly string[];
  readonly visibility: RepositoryVisibility;
  readonly has_issues: boolean;
  readonly has_projects: boolean;
  readonly has_wiki: boolean;
  readonly has_discussions: boolean;
  readonly has_pull_requests: boolean;
  readonly pull_request_creation_policy?: "all" | "collaborators_only";
  readonly is_template: boolean;
  readonly default_branch: string;
  readonly allow_squash_merge: boolean;
  readonly allow_merge_commit: boolean;
  readonly allow_rebase_merge: boolean;
  readonly allow_auto_merge: boolean;
  readonly allow_update_branch?: boolean;
  readonly delete_branch_on_merge: boolean;
  readonly squash_merge_commit_title: string;
  readonly squash_merge_commit_message: string;
  readonly merge_commit_title: string;
  readonly merge_commit_message: string;
  readonly archived: boolean;
  readonly allow_forking?: boolean;
  readonly web_commit_signoff_required?: boolean;
  readonly security_and_analysis?: Record<
    string,
    { readonly status: "enabled" | "disabled" }
  >;
}

/** Describes GitHub repository state source. */
export class GitHubRepositoryStateSource implements RepositoryStateSource {
  constructor(
    readonly client: GitHubClient,
    readonly owner: string,
    readonly ownerType: "Organization" | "User" = "Organization",
  ) {}

  async getRepositorySettings(
    repository: string,
  ): Promise<CurrentRepositorySettings> {
    const response = await this.client.get<RepositoryResponse>(
      this.repo(repository),
    );

    return {
      name: response.name,
      description: response.description,
      website: response.homepage,
      topics: response.topics ?? [],
      visibility: response.visibility,
      hasIssues: response.has_issues,
      hasProjects: response.has_projects,
      hasWiki: response.has_wiki,
      hasDiscussions: response.has_discussions,
      hasPullRequests: response.has_pull_requests,
      pullRequestCreationPolicy:
        response.pull_request_creation_policy === "collaborators_only"
          ? "collaborators-only"
          : "all",
      isTemplate: response.is_template,
      defaultBranch: response.default_branch,
      merge: {
        allowSquashMerge: response.allow_squash_merge,
        allowMergeCommit: response.allow_merge_commit,
        allowRebaseMerge: response.allow_rebase_merge,
        allowAutoMerge: response.allow_auto_merge,
        allowUpdateBranch: response.allow_update_branch ?? false,
        deleteBranchOnMerge: response.delete_branch_on_merge,
        squashMergeCommitTitle: mapSquashTitle(
          response.squash_merge_commit_title,
        ),
        squashMergeCommitMessage: mapSquashMessage(
          response.squash_merge_commit_message,
        ),
        mergeCommitTitle: mapMergeTitle(response.merge_commit_title),
        mergeCommitMessage: mapMergeMessage(response.merge_commit_message),
      },
      archived: response.archived,
      allowForking: response.allow_forking ?? false,
      webCommitSignoffRequired: response.web_commit_signoff_required ?? false,
      securityAndAnalysis: mapSecurity(response.security_and_analysis),
    };
  }

  async getCustomProperties(
    repository: string,
  ): Promise<Readonly<Record<string, CustomPropertyValue>>> {
    this.assertOrganizationFeature("custom properties");
    const values = await getAllPages<
      {
        readonly property_name: string;
        readonly value: CustomPropertyValue;
      }
    >(this.client, this.repo(repository) + "/properties/values");

    return Object.fromEntries(
      values.map((value) => [value.property_name, value.value]),
    );
  }

  async getActionsSettings(
    repository: string,
  ): Promise<Omit<CurrentActionsSettings, "oidc">> {
    const base = this.repo(repository) + "/actions";
    const permissions = await this.client.get<{
      readonly enabled: boolean;
      readonly allowed_actions: "all" | "local_only" | "selected";
      readonly sha_pinning_required?: boolean;
    }>(base + "/permissions");

    const selected = permissions.allowed_actions === "selected"
      ? await this.client.get<{
        readonly github_owned_allowed: boolean;
        readonly verified_allowed: boolean;
        readonly patterns_allowed: readonly string[];
      }>(base + "/permissions/selected-actions")
      : undefined;

    return {
      enabled: permissions.enabled,
      allowedActions: mapAllowedActions(permissions.allowed_actions),
      shaPinningRequired: permissions.sha_pinning_required ?? false,
      ...(selected && {
        selectedActions: {
          githubOwnedAllowed: selected.github_owned_allowed,
          verifiedAllowed: selected.verified_allowed,
          patternsAllowed: selected.patterns_allowed,
        },
      }),
    };
  }

  async getActionsOidcSettings(
    repository: string,
  ): Promise<CurrentActionsOidcSettings> {
    const oidc = await this.client.request<
      {
        readonly use_default: boolean;
        readonly include_claim_keys?: readonly string[];
        readonly use_immutable_subject?: boolean;
      } | undefined
    >(
      "GET",
      this.repo(repository) + "/actions/oidc/customization/sub",
      { allowNotFound: true },
    );

    return oidc
      ? {
        subjectClaimTemplate: oidc.use_default
          ? { source: "default" }
          : oidc.include_claim_keys === undefined
          ? { source: "organization" }
          : {
            source: "custom",
            claims: oidc.include_claim_keys,
          },
        immutableSubject: oidc.use_immutable_subject ?? false,
      }
      : {
        subjectClaimTemplate: { source: "default" },
        immutableSubject: false,
      };
  }

  /** Read every label page, retaining descriptions as ordinary metadata. */
  async getLabels(repository: string): Promise<readonly Label[]> {
    const labels = await getAllPages<{
      readonly name: string;
      readonly color: string;
      readonly description: string | null;
    }>(this.client, this.repo(repository) + "/labels");
    return labels.map((label) => ({
      name: label.name,
      color: label.color.toLowerCase(),
      description: label.description ?? "",
    }));
  }

  async getTeams(repository: string): Promise<readonly TeamPermission[]> {
    this.assertOrganizationFeature("team permissions");
    const teams = await getAllPages<
      {
        readonly slug: string;
        readonly permission: string;
      }
    >(this.client, this.repo(repository) + "/teams");

    return teams.map((team) => ({
      team: team.slug,
      permission: mapPermission(team.permission),
    }));
  }

  async getActionsSecrets(repository: string): Promise<readonly SecretName[]> {
    const secrets = await getAllWrappedPages<
      { readonly name: string }
    >(
      this.client,
      this.repo(repository) + "/actions/secrets",
      "secrets",
    );

    return secrets.map((secret) => secret.name);
  }

  async getActionsVariables(repository: string): Promise<readonly Variable[]> {
    const variables = await getAllWrappedPages<
      {
        readonly name: string;
        readonly value: string;
      }
    >(
      this.client,
      this.repo(repository) + "/actions/variables",
      "variables",
    );

    return variables.map((variable) => ({
      name: variable.name,
      value: variable.value,
    }));
  }

  async getDependabotSecrets(
    repository: string,
  ): Promise<readonly SecretName[]> {
    const secrets = await getAllWrappedPages<
      { readonly name: string }
    >(
      this.client,
      this.repo(repository) + "/dependabot/secrets",
      "secrets",
    );

    return secrets.map((secret) => secret.name);
  }

  async getAgentsSecrets(
    repository: string,
  ): Promise<readonly SecretName[]> {
    const secrets = await getAllWrappedPages<
      { readonly name: string }
    >(
      this.client,
      this.repo(repository) + "/agents/secrets",
      "secrets",
    );

    return secrets.map((secret) => secret.name);
  }

  async getAgentsVariables(repository: string): Promise<readonly Variable[]> {
    const variables = await getAllWrappedPages<
      {
        readonly name: string;
        readonly value: string;
      }
    >(
      this.client,
      this.repo(repository) + "/agents/variables",
      "variables",
    );

    return variables.map((variable) => ({
      name: variable.name,
      value: variable.value,
    }));
  }

  async getRulesets(repository: string): Promise<readonly CurrentRuleset[]> {
    const summaries = await getAllPages<
      {
        readonly id: number;
        readonly source_type?: string;
      }
    >(
      this.client,
      this.repo(repository) + "/rulesets",
      { includes_parents: false },
    );

    const repositoryRules = summaries.filter((summary) =>
      summary.source_type === undefined || summary.source_type === "Repository"
    );

    return await Promise.all(
      repositoryRules.map(async (summary) =>
        mapRuleset(
          await this.client.get<Record<string, unknown>>(
            this.repo(repository) + "/rulesets/" + summary.id,
            { includes_parents: false },
          ),
        )
      ),
    );
  }

  async getEnvironments(repository: string): Promise<readonly Environment[]> {
    const environments = await getAllWrappedPages<
      { readonly name: string }
    >(
      this.client,
      this.repo(repository) + "/environments",
      "environments",
    );

    return await Promise.all(
      environments.map(async (environment) => {
        const name = encodeURIComponent(environment.name);
        const base = this.repo(repository) + "/environments/" + name;
        const [secrets, variables] = await Promise.all([
          getAllWrappedPages<{ readonly name: string }>(
            this.client,
            base + "/secrets",
            "secrets",
          ),
          getAllWrappedPages<{
            readonly name: string;
            readonly value: string;
          }>(
            this.client,
            base + "/variables",
            "variables",
          ),
        ]);

        return {
          name: environment.name,
          secrets: secrets.map((secret) => secret.name),
          variables: variables.map((variable) => ({
            name: variable.name,
            value: variable.value,
          })),
        };
      }),
    );
  }

  async getRepositoryHistory(
    repository: string,
    defaultBranch: string,
    options: { readonly allowEmptyBranchList?: boolean } = {},
  ): Promise<RepositoryHistory> {
    try {
      const head = await this.getBranchHead(repository, defaultBranch);
      return { initialized: true, branch: defaultBranch, head };
    } catch (error) {
      if (
        error instanceof GitHubRequestError && error.status === 409 &&
        (error.details?.message === "Git Repository is empty." ||
          error.details?.message === "Git Repository is empty")
      ) {
        return { initialized: false };
      }
      if (error instanceof GitHubRequestError && error.status === 404) {
        const branches = await this.client.get<
          readonly {
            readonly name: string;
            readonly commit: { readonly sha: string };
          }[]
        >(this.repo(repository) + "/branches", { per_page: 100 });
        if (branches.length > 1) {
          throw new Error(
            "Cannot recover repository initialization: configured default branch " +
              defaultBranch + " is missing and multiple branches exist. " +
              "Set the intended default branch in GitHub, inspect the bootstrap state, and create a fresh plan.",
            { cause: error },
          );
        }
        if (branches.length === 1) {
          return {
            initialized: true,
            branch: branches[0].name,
            head: branches[0].commit.sha,
          };
        }
        if (options.allowEmptyBranchList) return { initialized: false };
      }
      throw error;
    }
  }

  async getBranchHead(repository: string, branch: string): Promise<string> {
    const result = await this.client.get<{
      readonly object: { readonly sha: string };
    }>(this.repo(repository) + "/git/ref/heads/" + encodePath(branch));
    return result.object.sha;
  }

  async getFile(
    repository: string,
    path: string,
    branch?: string,
  ): Promise<CurrentFile | undefined> {
    const result = await this.client.request<
      {
        readonly type: "file";
        readonly content: string;
        readonly encoding: "base64";
        readonly sha: string;
      } | undefined
    >(
      "GET",
      this.repo(repository) + "/contents/" + encodePath(path),
      {
        allowNotFound: true,
        ...(branch !== undefined && { query: { ref: branch } }),
      },
    );

    if (!result) {
      return undefined;
    }

    if (result.type !== "file" || result.encoding !== "base64") {
      throw new Error("Managed path is not a base64 file: " + path);
    }

    return {
      path,
      content: decodeBase64(result.content),
      sha: result.sha,
    };
  }

  private repo(repository: string): string {
    return "/repos/" + encodeURIComponent(this.owner) + "/" +
      encodeURIComponent(repository);
  }

  private assertOrganizationFeature(feature: string): void {
    if (this.ownerType === "User") {
      throw new Error(
        `Personal GitHub accounts do not support organization ${feature}`,
      );
    }
  }
}

const PAGE_SIZE = 100;

async function getAllPages<T>(
  client: GitHubClient,
  path: string,
  query: Readonly<Record<string, string | number | boolean | undefined>> = {},
): Promise<readonly T[]> {
  const result: T[] = [];

  for (let page = 1;; page++) {
    const items = await client.get<readonly T[]>(path, {
      ...query,
      per_page: PAGE_SIZE,
      page,
    });
    result.push(...items);

    if (items.length < PAGE_SIZE) {
      return result;
    }
  }
}

/** Listings restarted after a concurrent change before giving up. */
const MAX_LISTING_ATTEMPTS = 3;

/**
 * Read every page of a wrapped, named collection.
 *
 * When GitHub reports `total_count`, every page must report the same count and
 * the listing must end with exactly that many distinct names. A changed count
 * means the collection was modified between pages, which shifts offsets and
 * can skip existing items, so the listing restarts, up to
 * {@link MAX_LISTING_ATTEMPTS} times. A premature empty page or a repeated page
 * under a stable count fails at once. Either way, no partial snapshot reaches
 * strict reconciliation. Responses without `total_count` keep the page-size
 * rule.
 */
async function getAllWrappedPages<T extends { readonly name: string }>(
  client: GitHubClient,
  path: string,
  field: string,
): Promise<readonly T[]> {
  for (let attempt = 1;; attempt++) {
    const listing = await readWrappedListing<T>(client, path, field);

    if (listing.total === undefined) {
      return listing.items;
    }

    if (!listing.changed) {
      const distinct = [
        ...new Map(listing.items.map((item) => [item.name, item])).values(),
      ];
      if (distinct.length !== listing.total) {
        throw new Error(
          "Incomplete listing of " + path + ": GitHub reported " +
            listing.total + " items but returned " + distinct.length +
            " distinct items. Run again to plan against a consistent snapshot.",
        );
      }
      return distinct;
    }

    if (attempt >= MAX_LISTING_ATTEMPTS) {
      throw new Error(
        "Incomplete listing of " + path + ": the collection changed while it " +
          "was read in each of " + MAX_LISTING_ATTEMPTS + " attempts. Run " +
          "again once it is stable.",
      );
    }
  }
}

/** Read one pass over a wrapped listing, stopping early if its count changes. */
async function readWrappedListing<T>(
  client: GitHubClient,
  path: string,
  field: string,
): Promise<{
  readonly items: readonly T[];
  readonly total: number | undefined;
  readonly changed: boolean;
}> {
  const items: T[] = [];
  let firstTotal: number | undefined;

  for (let page = 1;; page++) {
    const response = await client.get<Record<string, unknown>>(path, {
      per_page: PAGE_SIZE,
      page,
    });
    const pageItems = Reflect.get(response, field) as readonly T[];
    const reported = Reflect.get(response, "total_count");
    const total = typeof reported === "number" ? reported : undefined;
    items.push(...pageItems);

    if (page === 1) {
      firstTotal = total;
    } else if (total !== firstTotal) {
      return { items, total, changed: true };
    }

    // Some endpoints cap per_page below PAGE_SIZE (variables allow 30), so a
    // short page only ends the listing when no total says otherwise. Each
    // non-empty page adds items, so this ends after at most `total` pages.
    if (
      pageItems.length === 0 ||
      (total !== undefined
        ? items.length >= total
        : pageItems.length < PAGE_SIZE)
    ) {
      return { items, total, changed: false };
    }
  }
}

function mapAllowedActions(
  value: "all" | "local_only" | "selected",
): ActionsAllowedActions {
  return value === "local_only" ? "local-only" : value;
}

function mapPermission(value: string): RepositoryPermission {
  const builtIns = new Set<BuiltInRepositoryPermission>([
    "pull",
    "triage",
    "push",
    "maintain",
    "admin",
  ]);

  return builtIns.has(value as BuiltInRepositoryPermission)
    ? { kind: "built-in", name: value as BuiltInRepositoryPermission }
    : { kind: "custom", name: value };
}

function mapSecurity(
  value: RepositoryResponse["security_and_analysis"],
): CurrentRepositorySettings["securityAndAnalysis"] {
  if (!value) {
    return {};
  }

  return {
    ...(value.advanced_security && {
      advancedSecurity: value.advanced_security.status,
    }),
    ...(value.code_security && {
      codeSecurity: value.code_security.status,
    }),
    ...(value.secret_scanning && {
      secretScanning: value.secret_scanning.status,
    }),
    ...(value.secret_scanning_push_protection && {
      secretScanningPushProtection:
        value.secret_scanning_push_protection.status,
    }),
    ...(value.secret_scanning_ai_detection && {
      secretScanningAiDetection: value.secret_scanning_ai_detection.status,
    }),
  };
}

function mapRuleset(value: Record<string, unknown>): CurrentRuleset {
  const target = value.target as "branch" | "tag" | "push";
  const rules = (value.rules as readonly Record<string, unknown>[] ?? []).map(
    mapRule,
  );
  const bypassActors = (
    value.bypass_actors as readonly Record<string, unknown>[] ?? []
  ).map((actor) => ({
    actorType: kebab(
      String(actor.actor_type),
    ) as import("../mod.ts").RulesetBypassActor["actorType"],
    ...(actor.actor_id !== null && actor.actor_id !== undefined && {
      actorId: Number(actor.actor_id),
    }),
    bypassMode: kebab(
      String(actor.bypass_mode),
    ) as import("../mod.ts").RulesetBypassActor["bypassMode"],
  }));

  const common = {
    id: Number(value.id),
    name: String(value.name),
    target,
    enforcement: value.enforcement as "disabled" | "evaluate" | "active",
    bypassActors,
    rules,
  };

  if (target === "push") {
    return common as CurrentRuleset;
  }

  const conditions = value.conditions as {
    readonly ref_name?: {
      readonly include?: readonly string[];
      readonly exclude?: readonly string[];
    };
  } | undefined;

  return {
    ...common,
    conditions: {
      refName: {
        include: conditions?.ref_name?.include ?? [],
        exclude: conditions?.ref_name?.exclude ?? [],
      },
    },
  } as CurrentRuleset;
}

function mapRule(value: Record<string, unknown>):
  | import("../mod.ts").CurrentRefRule
  | import("../mod.ts").CurrentPushRule {
  const type = kebab(String(value.type));
  const parameters = camelizeKeys(
    (value.parameters as Record<string, unknown> | undefined) ?? {},
  ) as Record<string, unknown>;

  switch (type) {
    case "commit-message-pattern":
    case "commit-author-email-pattern":
    case "committer-email-pattern":
    case "branch-name-pattern":
    case "tag-name-pattern":
      if (typeof parameters.operator === "string") {
        parameters.operator = kebab(parameters.operator);
      }
      break;

    case "merge-queue":
      if (typeof parameters.groupingStrategy === "string") {
        parameters.groupingStrategy = parameters.groupingStrategy === "ALLGREEN"
          ? "all-green"
          : parameters.groupingStrategy === "HEADGREEN"
          ? "head-green"
          : kebab(parameters.groupingStrategy);
      }
      if (typeof parameters.mergeMethod === "string") {
        parameters.mergeMethod = parameters.mergeMethod.toLowerCase();
      }
      break;

    case "required-deployments":
      parameters.environments = parameters.requiredDeploymentEnvironments ?? [];
      delete parameters.requiredDeploymentEnvironments;
      break;

    case "required-status-checks":
      parameters.checks = parameters.requiredStatusChecks ?? [];
      parameters.strict = parameters.strictRequiredStatusChecksPolicy;
      delete parameters.requiredStatusChecks;
      delete parameters.strictRequiredStatusChecksPolicy;
      break;

    case "pull-request": {
      const restriction = parameters.dismissalRestriction as
        | {
          enabled?: boolean;
          allowedActors?: readonly Record<string, unknown>[];
        }
        | undefined;

      if (restriction?.allowedActors !== undefined) {
        restriction.allowedActors = restriction.allowedActors.map((actor) => ({
          id: Number(actor.id),
          type: kebab(String(actor.type)),
        }));
      }

      const requiredReviewers = parameters.requiredReviewers as
        | readonly {
          readonly filePatterns?: readonly string[];
          readonly minimumApprovals?: number;
          readonly reviewer?: {
            readonly id?: number;
            readonly type?: string;
          };
        }[]
        | undefined;

      if (requiredReviewers !== undefined) {
        parameters.requiredReviewers = requiredReviewers.map((reviewer) => ({
          reviewerTeamId: Number(reviewer.reviewer?.id),
          filePatterns: reviewer.filePatterns ?? [],
          minimumApprovals: Number(reviewer.minimumApprovals),
        }));
      }
      break;
    }

    case "code-scanning": {
      const tools = parameters.codeScanningTools as
        | readonly Record<string, unknown>[]
        | undefined;

      parameters.tools = (tools ?? []).map((tool) => ({
        tool: String(tool.tool),
        alertsThreshold: kebab(String(tool.alertsThreshold)),
        securityAlertsThreshold: kebab(
          String(tool.securityAlertsThreshold),
        ),
      }));
      delete parameters.codeScanningTools;
      break;
    }

    case "max-file-size":
      parameters.maxFileSizeMb = parameters.maxFileSize;
      delete parameters.maxFileSize;
      break;
  }

  return {
    type,
    ...parameters,
  } as
    | import("../mod.ts").CurrentRefRule
    | import("../mod.ts").CurrentPushRule;
}

function camelizeKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(camelizeKeys);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
      camelizeKeys(child),
    ]),
  );
}

function kebab(value: string): string {
  return value
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replaceAll("_", "-")
    .toLowerCase();
}

function mapSquashTitle(value: string) {
  return value === "COMMIT_OR_PR_TITLE"
    ? "commit-or-pull-request-title" as const
    : "pull-request-title" as const;
}

function mapSquashMessage(value: string) {
  if (value === "COMMIT_MESSAGES") return "commit-messages" as const;
  if (value === "BLANK") return "blank" as const;
  return "pull-request-body" as const;
}

function mapMergeTitle(value: string) {
  return value === "MERGE_MESSAGE"
    ? "merge-message" as const
    : "pull-request-title" as const;
}

function mapMergeMessage(value: string) {
  if (value === "PR_TITLE") return "pull-request-title" as const;
  if (value === "BLANK") return "blank" as const;
  return "pull-request-body" as const;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function decodeBase64(value: string): string {
  const bytes = Uint8Array.from(
    atob(value.replaceAll("\n", "")),
    (character) => character.charCodeAt(0),
  );

  return new TextDecoder().decode(bytes);
}
