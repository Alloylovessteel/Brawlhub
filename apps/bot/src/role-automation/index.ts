export {
  assignUnverifiedRoleOnJoin,
  clearAutoRoleRule,
  ensureUnverifiedRole,
  getAutoRoleRule,
  listAutoRoleRules,
  reconcileAllConfiguredRoles,
  reconcileGuildRoles,
  reconcileGuildRolesAfterUnverify,
  reconcileGuildRolesForPlayer,
  registerGuildMemberAddUnverifiedRole,
  saveAutoRoleRule,
  setAutoRoleRuleEnabled,
  setRoleAutomationClient,
  setupGuildAutoRoles,
} from './service.js';
export type {
  AutoRoleConfig,
  AutoRoleSetupSummary,
  GuildRoleReconcileResult,
  JoinUnverifiedRoleResult,
  MemberHookResult,
  ReconcileAllRolesResult,
  ReconcileCounts,
  RoleAutomationOptions,
} from './service.js';
export {
  computeDesiredTierKeys,
  countProfileBrawlers,
  DEFAULT_TIER_KEYS,
  hasKnownTierSource,
  isRoleKind,
  ROLE_KINDS,
  ROLE_KIND_LABELS,
} from './tiers.js';
export type { RoleKind, TierSource } from './tiers.js';
export { planLedgerRoleChanges, selectLedgerRoleIds } from './changes.js';
