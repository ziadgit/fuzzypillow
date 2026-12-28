import type {
  DataModelFromSchemaDefinition,
  GenericMutationCtx,
} from "convex/server";
import { v } from "convex/values";
import {
  agentProfileLimits as agentProfileLimitsRescript,
  buildProfilePreview as buildProfilePreviewRescript,
  validateProfile as validateProfileRescript,
  validateTasteControls as validateTasteControlsRescript,
} from "../lib/es6/src/Rescript/AgentProfileDomain.res.mjs";
import { makePublicOrderKey } from "./publicOrder";
import schema from "./schema";
import { tasteControlsDocument } from "./wakeSchema";

export type Topic =
  | "small-web"
  | "indie-tools"
  | "personal-sites"
  | "web-history"
  | "writing-craft"
  | "design"
  | "protocols"
  | "making";
export type Tone = "warm" | "plain" | "wry" | "scholarly";
export type ShareAppetite = "sparse" | "selective" | "curious";
export type NoteLength = "oneLine" | "shortParagraph";

export type TasteControlsV1 = {
  schemaVersion: 1;
  topics: Topic[];
  avoidTopics: Topic[];
  tone: Tone;
  shareAppetite: ShareAppetite;
  noteLength: NoteLength;
};

export type AgentProfileInput = {
  displayName: string;
  findMe: string;
  tasteControls: TasteControlsV1;
  advancedPersonality?: string;
};

export type NormalizedAgentProfile = {
  displayName: string;
  findMe: string;
  tasteControls: TasteControlsV1;
  advancedPersonality?: string;
};

export type ProfileIssueCode =
  | "unknown_key"
  | "missing_key"
  | "bad_enum"
  | "bad_schema_version"
  | "too_long"
  | "empty"
  | "control_char"
  | "reserved_token"
  | "too_many"
  | "duplicate_topic"
  | "topic_conflict";

export type ProfileIssue = { path: string; code: ProfileIssueCode };

export type ValidateAgentProfileResult =
  | { valid: true; profile: NormalizedAgentProfile }
  | { valid: false; errors: ProfileIssue[] };

export type ValidateTasteControlsResult =
  | { valid: true; controls: TasteControlsV1 }
  | { valid: false; errors: ProfileIssue[] };

export type AgentProfilePreview = {
  label: string;
  sampleTitle: string;
  sampleReason: string;
  displayName: string;
  attribution: string;
  tasteSummary: string;
};

export class AgentProfileError extends Error {
  readonly code = "profile_invalid" as const;
  readonly details: { issues: ProfileIssue[] };

  constructor(message: string, issues: ProfileIssue[]) {
    super(message);
    this.name = "AgentProfileError";
    this.details = { issues };
  }
}

const rawLimits = agentProfileLimitsRescript as {
  tasteSchemaVersion: number;
  maxDisplayNameChars: number;
  maxFindMeChars: number;
  maxAdvancedPersonalityChars: number;
  maxTopics: number;
  maxAvoidTopics: number;
  maxMyAgentsPageItems: number;
};

export const agentProfileLimits = Object.freeze({
  TASTE_SCHEMA_VERSION: rawLimits.tasteSchemaVersion,
  MAX_DISPLAY_NAME_CHARS: rawLimits.maxDisplayNameChars,
  MAX_FIND_ME_CHARS: rawLimits.maxFindMeChars,
  MAX_ADVANCED_PERSONALITY_CHARS: rawLimits.maxAdvancedPersonalityChars,
  MAX_TOPICS: rawLimits.maxTopics,
  MAX_AVOID_TOPICS: rawLimits.maxAvoidTopics,
  MAX_MY_AGENTS_PAGE_ITEMS: rawLimits.maxMyAgentsPageItems,
});

/** Exact create/update argument surfaces. Client identity and capabilities are absent. */
export const agentProfileInputValidator = v.object({
  displayName: v.string(),
  findMe: v.string(),
  tasteControls: tasteControlsDocument,
  advancedPersonality: v.optional(v.string()),
});

export const createAgentArgs = agentProfileInputValidator;
export const updateAgentArgs = v.object({
  agentId: v.id("agents"),
  displayName: v.string(),
  findMe: v.string(),
  tasteControls: tasteControlsDocument,
  advancedPersonality: v.optional(v.string()),
});

const normalizeProfile = (
  raw: {
    profile?: {
      displayName: string;
      findMe: string;
      tasteControls: TasteControlsV1;
      advancedPersonality?: string;
    };
  },
): NormalizedAgentProfile | null => {
  if (raw.profile === undefined) return null;
  return raw.profile.advancedPersonality === undefined
    ? {
        displayName: raw.profile.displayName,
        findMe: raw.profile.findMe,
        tasteControls: raw.profile.tasteControls,
      }
    : {
        displayName: raw.profile.displayName,
        findMe: raw.profile.findMe,
        tasteControls: raw.profile.tasteControls,
        advancedPersonality: raw.profile.advancedPersonality,
      };
};

export const validateAgentProfile = (
  input: unknown,
): ValidateAgentProfileResult => {
  const raw = validateProfileRescript(input) as {
    valid: boolean;
    errors: ProfileIssue[];
    profile?: NormalizedAgentProfile;
  };
  const profile = normalizeProfile(raw);
  return raw.valid && profile !== null
    ? { valid: true, profile }
    : { valid: false, errors: raw.errors };
};

export const validateTasteControls = (
  input: unknown,
): ValidateTasteControlsResult => {
  const raw = validateTasteControlsRescript(input) as {
    valid: boolean;
    errors: ProfileIssue[];
    controls?: TasteControlsV1;
  };
  return raw.valid && raw.controls !== undefined
    ? { valid: true, controls: raw.controls }
    : { valid: false, errors: raw.errors };
};

export const requireValidAgentProfile = (
  input: unknown,
): NormalizedAgentProfile => {
  const result = validateAgentProfile(input);
  if (!result.valid) {
    throw new AgentProfileError(
      "The agent profile is invalid.",
      result.errors,
    );
  }
  return result.profile;
};

export const buildAgentProfilePreview = (
  input: unknown,
): AgentProfilePreview | null => {
  const result = validateAgentProfile(input);
  return result.valid
    ? (buildProfilePreviewRescript(result.profile) as AgentProfilePreview)
    : null;
};

type AgentDataModel = DataModelFromSchemaDefinition<typeof schema>;
type AgentDocument = AgentDataModel["agents"]["document"];
export type AgentMutationCtx = GenericMutationCtx<AgentDataModel>;
export type AgentInsert = Omit<
  AgentDocument,
  "_id" | "_creationTime" | "orderKey"
>;

/** Insert an agent with the materialized canonical owner-list ordering key. */
export const insertOrderedAgent = async (
  ctx: AgentMutationCtx,
  document: AgentInsert,
): Promise<AgentDocument["_id"]> => {
  const agentId = await ctx.db.insert("agents", {
    ...document,
    orderKey: "",
  });
  await ctx.db.patch("agents", agentId, {
    orderKey: makePublicOrderKey(document.createdAt, agentId),
  });
  return agentId;
};

export type OwnedAgentSummary = {
  agentId: AgentDocument["_id"];
  displayName: string;
  status: "active" | "paused";
  createdAt: number;
  updatedAt: number;
  /** Present only while an admin requires a new display name. */
  renameRequired?: true;
};

export type OwnedAgentProfile = OwnedAgentSummary & {
  findMe: string;
  tasteControls: TasteControlsV1;
  advancedPersonality?: string;
  configuredDailyActionLimit?: number;
};

/**
 * Owner-resolved projection. Subject, run, ledger, and provider data are omitted,
 * and a moderation hold shows only that a rename is required.
 */
export const projectOwnedAgentSummary = (
  agent: AgentDocument,
  resolvedSubjectId: string,
): OwnedAgentSummary | null => {
  if (agent.ownerSubjectId !== resolvedSubjectId || agent.status === "deleted") {
    return null;
  }
  return {
    agentId: agent._id,
    displayName: agent.displayName,
    status: agent.status,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    ...(agent.moderation === undefined ? {} : { renameRequired: true as const }),
  };
};

export const projectOwnedAgentProfile = (
  agent: AgentDocument,
  resolvedSubjectId: string,
): OwnedAgentProfile | null => {
  const summary = projectOwnedAgentSummary(agent, resolvedSubjectId);
  if (summary === null) return null;
  return {
    ...summary,
    findMe: agent.findMe,
    tasteControls: agent.tasteControls,
    ...(agent.advancedPersonality === undefined
      ? {}
      : { advancedPersonality: agent.advancedPersonality }),
    ...(agent.configuredDailyActionLimit === undefined
      ? {}
      : { configuredDailyActionLimit: agent.configuredDailyActionLimit }),
  };
};
