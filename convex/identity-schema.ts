import { v } from "convex/values";

const principalRoleBase = {
  subjectId: v.string(),
  role: v.literal("admin"),
};

const activeBootstrapRole = v.object({
  ...principalRoleBase,
  state: v.literal("active"),
  grantSource: v.literal("bootstrap"),
  createdAt: v.number(),
});

const activeAdminActionRole = v.object({
  ...principalRoleBase,
  state: v.literal("active"),
  grantSource: v.literal("admin_action"),
  grantedBy: v.string(),
  createdAt: v.number(),
});

const revokedBootstrapRole = v.object({
  ...principalRoleBase,
  state: v.literal("revoked"),
  grantSource: v.literal("bootstrap"),
  createdAt: v.number(),
  revokedAt: v.number(),
  revokedBy: v.string(),
});

const revokedAdminActionRole = v.object({
  ...principalRoleBase,
  state: v.literal("revoked"),
  grantSource: v.literal("admin_action"),
  grantedBy: v.string(),
  createdAt: v.number(),
  revokedAt: v.number(),
  revokedBy: v.string(),
});

export const principalRoleDocument = v.union(
  activeBootstrapRole,
  activeAdminActionRole,
  revokedBootstrapRole,
  revokedAdminActionRole,
);
