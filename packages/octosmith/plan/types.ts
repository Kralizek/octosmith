import type {
  CollectionManagementMode,
  DesiredSecret,
  Label,
  SecretName,
  TeamPermission,
  Variable,
} from "../types.ts";
import type {
  CustomPropertyValue,
  DesiredActionsOidcSettings,
  DesiredActionsSettings,
} from "../state/resources.ts";
import type { DesiredRepositorySettings } from "../state/repository.ts";
import type { DesiredRuleset, RulesetDefinition } from "../state/rulesets.ts";
import type { DesiredEnvironment, DesiredFile } from "../state/types.ts";

/** GitHub-only reconciliation excludes content delivery and defers initialization. */
export type ReconciliationScope = "all" | "github-only";

/** Describes plan. */
export interface Plan {
  readonly repository: string;
  readonly operations: readonly Operation[];
  readonly managedFiles?: ManagedFileSnapshot;
}

/** Complete desired managed files and the immutable target they were planned against. */
export type ManagedFileSnapshot =
  & {
    readonly branch: string;
    readonly files: readonly DesiredFile[];
    readonly bootstrapCleanup?: { readonly sha: string } | {
      readonly afterInitialization: true;
    };
  }
  & (
    | { readonly baseSha: string; readonly uninitialized?: never }
    | { readonly uninitialized: true; readonly baseSha?: never }
  );

/** Describes apply item type. */
export type ApplyItemType =
  | "repository-initialization"
  | "bootstrap-cleanup"
  | "repository-settings"
  | "custom-property"
  | "actions-settings"
  | "actions-oidc"
  | "actions-variable"
  | "actions-secret"
  | "dependabot-secret"
  | "agents-variable"
  | "agents-secret"
  | "team-permission"
  | "label"
  | "ruleset"
  | "environment"
  | "file";

/** Describes apply evaluation. */
export interface ApplyEvaluation {
  readonly type: ApplyItemType;
  readonly details: Readonly<Record<string, unknown>>;
  readonly operation?: Operation;
}

/** Describes operation. */
export type Operation =
  | InitializeRepositoryOperation
  | CleanupRepositoryBootstrapOperation
  | UpdateRepositorySettingsOperation
  | SetCustomPropertyOperation
  | UpdateActionsSettingsOperation
  | UpdateActionsOidcSettingsOperation
  | SetTeamPermissionOperation
  | RemoveTeamPermissionOperation
  | CreateLabelOperation
  | UpdateLabelOperation
  | DeleteLabelOperation
  | SetActionsVariableOperation
  | RemoveActionsVariableOperation
  | SetActionsSecretOperation
  | RemoveActionsSecretOperation
  | SetDependabotSecretOperation
  | RemoveDependabotSecretOperation
  | SetAgentsVariableOperation
  | RemoveAgentsVariableOperation
  | SetAgentsSecretOperation
  | RemoveAgentsSecretOperation
  | CreateRulesetOperation
  | UpdateRulesetOperation
  | DeleteRulesetOperation
  | CreateEnvironmentOperation
  | UpdateEnvironmentOperation
  | DeleteEnvironmentOperation
  | CreateFileOperation
  | UpdateFileOperation
  | DeleteFileOperation;

/** Initialize a repository only while it has no Git history. */
export interface InitializeRepositoryOperation {
  readonly type: "initialize-repository";
  readonly branch: string;
  readonly expectedHead?: string;
}

/** Remove the recognized reserved file through the configured file delivery mode. */
export interface CleanupRepositoryBootstrapOperation {
  readonly type: "cleanup-repository-bootstrap";
  readonly sha?: string;
}

/** Describes update repository settings operation. */
export interface UpdateRepositorySettingsOperation {
  readonly type: "update-repository-settings";
  readonly settings: DesiredRepositorySettings;
}

/** Describes set custom property operation. */
export interface SetCustomPropertyOperation {
  readonly type: "set-custom-property";
  readonly name: string;
  readonly value: CustomPropertyValue;
}

/** Describes update actions settings operation. */
export interface UpdateActionsSettingsOperation {
  readonly type: "update-actions-settings";
  readonly settings: DesiredActionsSettings;
}

/** Describes update actions OIDC settings operation. */
export interface UpdateActionsOidcSettingsOperation {
  readonly type: "update-actions-oidc";
  readonly settings: DesiredActionsOidcSettings;
}

/** Describes set team permission operation. */
export interface SetTeamPermissionOperation {
  readonly type: "set-team-permission";
  readonly permission: TeamPermission;
}

/** Describes remove team permission operation. */
export interface RemoveTeamPermissionOperation {
  readonly type: "remove-team-permission";
  readonly team: string;
}

/** Create a repository label without replacing an existing label. */
export interface CreateLabelOperation {
  readonly type: "create-label";
  readonly label: Label;
}

/** Update the existing label identified by its original name. */
export interface UpdateLabelOperation {
  readonly type: "update-label";
  readonly name: string;
  readonly label: Label;
}

/** Remove an undeclared label only under strict collection management. */
export interface DeleteLabelOperation {
  readonly type: "delete-label";
  readonly name: string;
}

/** Describes set actions variable operation. */
export interface SetActionsVariableOperation {
  readonly type: "set-actions-variable";
  readonly variable: Variable;
}

/** Describes remove actions variable operation. */
export interface RemoveActionsVariableOperation {
  readonly type: "remove-actions-variable";
  readonly name: string;
}

/** Describes set actions secret operation. */
export interface SetActionsSecretOperation {
  readonly type: "set-actions-secret";
  readonly secret: DesiredSecret;
}

/** Describes remove actions secret operation. */
export interface RemoveActionsSecretOperation {
  readonly type: "remove-actions-secret";
  readonly secret: SecretName;
}

/** Describes set dependabot secret operation. */
export interface SetDependabotSecretOperation {
  readonly type: "set-dependabot-secret";
  readonly secret: DesiredSecret;
}

/** Describes remove dependabot secret operation. */
export interface RemoveDependabotSecretOperation {
  readonly type: "remove-dependabot-secret";
  readonly secret: SecretName;
}

/** Describes set Agents variable operation. */
export interface SetAgentsVariableOperation {
  readonly type: "set-agents-variable";
  readonly variable: Variable;
}

/** Describes remove Agents variable operation. */
export interface RemoveAgentsVariableOperation {
  readonly type: "remove-agents-variable";
  readonly name: string;
}

/** Describes set Agents secret operation. */
export interface SetAgentsSecretOperation {
  readonly type: "set-agents-secret";
  readonly secret: DesiredSecret;
}

/** Describes remove Agents secret operation. */
export interface RemoveAgentsSecretOperation {
  readonly type: "remove-agents-secret";
  readonly secret: SecretName;
}

/** Describes create ruleset operation. */
export interface CreateRulesetOperation {
  readonly type: "create-ruleset";
  readonly ruleset: RulesetDefinition;
}

/** Describes update ruleset operation. */
export interface UpdateRulesetOperation {
  readonly type: "update-ruleset";
  readonly id: number;
  readonly changes: DesiredRuleset;
}

/** Describes delete ruleset operation. */
export interface DeleteRulesetOperation {
  readonly type: "delete-ruleset";
  readonly id: number;
  readonly name: string;
}

/** Describes create environment operation. */
export interface CreateEnvironmentOperation {
  readonly type: "create-environment";
  readonly environment: DesiredEnvironment;
  readonly preserveSecrets?: readonly string[];
  readonly preserveVariables?: readonly string[];
}

/** Describes update environment operation. */
export interface UpdateEnvironmentOperation {
  readonly type: "update-environment";
  readonly environment: DesiredEnvironment;
  readonly collections: CollectionManagementMode;
  readonly preserveSecrets?: readonly string[];
  readonly preserveVariables?: readonly string[];
}

/** Describes delete environment operation. */
export interface DeleteEnvironmentOperation {
  readonly type: "delete-environment";
  readonly name: string;
}

/** Describes create file operation. */
export interface CreateFileOperation {
  readonly type: "create-file";
  readonly file: Extract<DesiredFile, { readonly ensure: "exact" | "exists" }>;
}

/** Describes update file operation. */
export interface UpdateFileOperation {
  readonly type: "update-file";
  readonly sha: string;
  readonly file: Extract<DesiredFile, { readonly ensure: "exact" }>;
}

/** Describes delete file operation. */
export interface DeleteFileOperation {
  readonly type: "delete-file";
  readonly path: string;
  readonly sha: string;
}
