import type { Operation, Plan } from "./types.ts";

/** Identifies the access level required for a GitHub permission. */
export type GitHubPermissionAccess = "read" | "write";

/** Identifies a repository-level GitHub permission by its API name. */
export type RepositoryGitHubPermission =
  | "actions"
  | "administration"
  | "contents"
  | "repository_custom_properties"
  | "dependabot_secrets"
  | "agent_secrets"
  | "agent_variables"
  | "environments"
  | "issues"
  | "metadata"
  | "pull_requests"
  | "secrets"
  | "actions_variables"
  | "workflows";

/** Identifies an organization-level GitHub permission by its API name. */
export type OrganizationGitHubPermission = "members";

/** Identifies a GitHub permission by its API name. */
export type GitHubPermission =
  | RepositoryGitHubPermission
  | OrganizationGitHubPermission;

/** Identifies the scope at which a GitHub permission applies. */
export type GitHubPermissionScope = GitHubPermissionRequirement["scope"];

/** Describes display metadata for a GitHub permission. */
export interface GitHubPermissionDescriptor<
  TPermission extends GitHubPermission = GitHubPermission,
> {
  readonly apiName: TPermission;
  readonly displayName: string;
}

/** Describes a normalized GitHub permission requirement. */
export type GitHubPermissionRequirement =
  | {
    readonly scope: "repository";
    readonly permission: RepositoryGitHubPermission;
    readonly access: GitHubPermissionAccess;
  }
  | {
    readonly scope: "organization";
    readonly permission: OrganizationGitHubPermission;
    readonly access: GitHubPermissionAccess;
  };

/** Identifies a planner operation type. */
export type OperationType = Operation["type"];

/** Identifies how managed file operations are delivered. */
export type FileDeliveryMode = "direct" | "pull_request";

const repositoryPermissionDescriptors = {
  actions: { apiName: "actions", displayName: "Actions" },
  administration: { apiName: "administration", displayName: "Administration" },
  contents: { apiName: "contents", displayName: "Contents" },
  repository_custom_properties: {
    apiName: "repository_custom_properties",
    displayName: "Custom properties",
  },
  dependabot_secrets: {
    apiName: "dependabot_secrets",
    displayName: "Dependabot secrets",
  },
  agent_secrets: {
    apiName: "agent_secrets",
    displayName: "Agent secrets",
  },
  agent_variables: {
    apiName: "agent_variables",
    displayName: "Agent variables",
  },
  environments: { apiName: "environments", displayName: "Environments" },
  issues: { apiName: "issues", displayName: "Issues" },
  metadata: { apiName: "metadata", displayName: "Metadata" },
  pull_requests: {
    apiName: "pull_requests",
    displayName: "Pull requests",
  },
  secrets: { apiName: "secrets", displayName: "Secrets" },
  actions_variables: {
    apiName: "actions_variables",
    displayName: "Actions variables",
  },
  workflows: { apiName: "workflows", displayName: "Workflows" },
} as const satisfies Record<
  RepositoryGitHubPermission,
  GitHubPermissionDescriptor<RepositoryGitHubPermission>
>;

const organizationPermissionDescriptors = {
  members: { apiName: "members", displayName: "Members" },
} as const satisfies Record<
  OrganizationGitHubPermission,
  GitHubPermissionDescriptor<OrganizationGitHubPermission>
>;

const repository = (
  permission: RepositoryGitHubPermission,
  access: GitHubPermissionAccess,
): GitHubPermissionRequirement => ({
  scope: "repository",
  permission,
  access,
});

const organization = (
  permission: OrganizationGitHubPermission,
  access: GitHubPermissionAccess,
): GitHubPermissionRequirement => ({
  scope: "organization",
  permission,
  access,
});

const operationPermissions = {
  "initialize-repository": [
    repository("contents", "write"),
    repository("administration", "write"),
  ],
  "cleanup-repository-bootstrap": [repository("contents", "write")],
  "update-repository-settings": [
    repository("administration", "write"),
  ],
  "set-custom-property": [
    repository("repository_custom_properties", "write"),
  ],
  "update-actions-settings": [
    repository("administration", "write"),
  ],
  "update-actions-oidc": [
    repository("actions", "write"),
  ],
  "set-team-permission": [
    repository("administration", "write"),
    organization("members", "read"),
    repository("metadata", "read"),
  ],
  "create-label": [repository("issues", "write")],
  "update-label": [repository("issues", "write")],
  "delete-label": [repository("issues", "write")],
  "remove-team-permission": [
    repository("administration", "write"),
    organization("members", "read"),
    repository("metadata", "read"),
  ],
  "set-actions-variable": [
    repository("actions_variables", "write"),
  ],
  "remove-actions-variable": [
    repository("actions_variables", "write"),
  ],
  "set-actions-secret": [
    repository("secrets", "write"),
  ],
  "remove-actions-secret": [
    repository("secrets", "write"),
  ],
  "set-dependabot-secret": [
    repository("dependabot_secrets", "write"),
  ],
  "remove-dependabot-secret": [
    repository("dependabot_secrets", "write"),
  ],
  "set-agents-variable": [
    repository("agent_variables", "write"),
  ],
  "remove-agents-variable": [
    repository("agent_variables", "write"),
  ],
  "set-agents-secret": [
    repository("agent_secrets", "write"),
  ],
  "remove-agents-secret": [
    repository("agent_secrets", "write"),
  ],
  "create-ruleset": [
    repository("administration", "write"),
  ],
  "update-ruleset": [
    repository("administration", "write"),
  ],
  "delete-ruleset": [
    repository("administration", "write"),
  ],
  "create-environment": [
    repository("administration", "write"),
    repository("environments", "write"),
  ],
  "update-environment": [
    repository("environments", "write"),
  ],
  "delete-environment": [
    repository("administration", "write"),
  ],
} as const satisfies Record<
  Exclude<OperationType, "create-file" | "update-file" | "delete-file">,
  readonly GitHubPermissionRequirement[]
>;

const directFileOperationPermissions = [
  repository("contents", "write"),
] as const satisfies readonly GitHubPermissionRequirement[];

const pullRequestFileOperationPermissions = [
  repository("contents", "write"),
  repository("issues", "write"),
  repository("pull_requests", "write"),
] as const satisfies readonly GitHubPermissionRequirement[];

/** Permissions for reconciling an existing PR even when no file operations remain. */
export function requiredPermissionsForFileReconciliation(): readonly GitHubPermissionRequirement[] {
  return [
    repository("contents", "write"),
    repository("pull_requests", "write"),
  ];
}

/** Returns display metadata for a normalized GitHub permission requirement. */
export function getGitHubPermissionDescriptor(
  requirement: GitHubPermissionRequirement,
): GitHubPermissionDescriptor;

/** Returns display metadata for a repository-level GitHub permission. */
export function getGitHubPermissionDescriptor(
  scope: "repository",
  permission: RepositoryGitHubPermission,
): GitHubPermissionDescriptor<RepositoryGitHubPermission>;

/** Returns display metadata for an organization-level GitHub permission. */
export function getGitHubPermissionDescriptor(
  scope: "organization",
  permission: OrganizationGitHubPermission,
): GitHubPermissionDescriptor<OrganizationGitHubPermission>;

/** Returns display metadata for a GitHub permission. */
export function getGitHubPermissionDescriptor(
  scopeOrRequirement: GitHubPermissionScope | GitHubPermissionRequirement,
  permission?: GitHubPermission,
): GitHubPermissionDescriptor {
  const scope = typeof scopeOrRequirement === "string"
    ? scopeOrRequirement
    : scopeOrRequirement.scope;
  const apiName = typeof scopeOrRequirement === "string"
    ? permission
    : scopeOrRequirement.permission;

  if (scope === "repository") {
    return repositoryPermissionDescriptors[
      apiName as RepositoryGitHubPermission
    ];
  }

  return organizationPermissionDescriptors[
    apiName as OrganizationGitHubPermission
  ];
}

/** Returns the GitHub permissions required by an operation type. */
export function requiredPermissionsForOperationType(
  type: OperationType,
  fileDelivery: FileDeliveryMode = "pull_request",
): readonly GitHubPermissionRequirement[] {
  if (
    type === "create-file" ||
    type === "update-file" ||
    type === "delete-file"
  ) {
    return fileDelivery === "pull_request"
      ? pullRequestFileOperationPermissions
      : directFileOperationPermissions;
  }

  return operationPermissions[type];
}

/** Returns the GitHub permissions required by a managed file path. */
export function requiredPermissionsForManagedFile(
  path: string,
  fileDelivery: FileDeliveryMode = "pull_request",
): readonly GitHubPermissionRequirement[] {
  const requirements = [
    ...(fileDelivery === "pull_request"
      ? pullRequestFileOperationPermissions
      : directFileOperationPermissions),
    ...(path.startsWith(".github/workflows/")
      ? [repository("workflows", "write")]
      : []),
  ];

  return aggregateGitHubPermissionRequirements(requirements);
}

/** Returns the GitHub permissions required by an operation. */
export function requiredPermissionsForOperation(
  operation: Operation,
  fileDelivery?: FileDeliveryMode,
): readonly GitHubPermissionRequirement[] {
  switch (operation.type) {
    case "create-file":
    case "update-file":
      return requiredPermissionsForManagedFile(
        operation.file.path,
        fileDelivery,
      );
    case "delete-file":
      return requiredPermissionsForManagedFile(operation.path, fileDelivery);
    default:
      return requiredPermissionsForOperationType(operation.type, fileDelivery);
  }
}

/**
 * Aggregates permission requirements, retaining the strongest access level for
 * duplicate scope/permission pairs and returning a deterministic order.
 */
export function aggregateGitHubPermissionRequirements(
  requirements: readonly GitHubPermissionRequirement[],
): readonly GitHubPermissionRequirement[] {
  const aggregated = new Map<string, GitHubPermissionRequirement>();

  for (const requirement of requirements) {
    const key = requirement.scope + ":" + requirement.permission;
    const current = aggregated.get(key);

    if (
      current === undefined ||
      (current.access === "read" && requirement.access === "write")
    ) {
      aggregated.set(key, requirement);
    }
  }

  return [...aggregated.values()].sort((left, right) =>
    compareStrings(left.scope, right.scope) ||
    compareStrings(left.permission, right.permission)
  );
}

/** Returns the aggregated GitHub permissions required by a plan. */
export function requiredPermissionsForPlan(
  plan: Plan,
  fileDelivery?: FileDeliveryMode,
): readonly GitHubPermissionRequirement[] {
  return aggregateGitHubPermissionRequirements(
    [
      ...(plan.managedFiles !== undefined && fileDelivery !== "direct"
        ? requiredPermissionsForFileReconciliation()
        : []),
      ...plan.operations.flatMap((operation) =>
        requiredPermissionsForOperation(operation, fileDelivery)
      ),
    ],
  );
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}
