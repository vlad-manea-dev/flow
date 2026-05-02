import { defineSchema, defineTable } from "convex/server"
import { v } from "convex/values"

export default defineSchema({
  sessions: defineTable({
    name: v.optional(v.string()),
    joinCode: v.string(),
    ownerMemberId: v.string(),
    createdAt: v.number()
  }).index("by_join_code", ["joinCode"]),

  members: defineTable({
    sessionId: v.id("sessions"),
    memberId: v.string(),
    displayName: v.string(),
    isHost: v.boolean(),
    joinedAt: v.number(),
    lastHeartbeatAt: v.optional(v.number()),
    workspaceName: v.optional(v.string()),
    activeFile: v.optional(v.string()),
    gitBranch: v.optional(v.string()),
    taskNote: v.optional(v.string()),
    progressState: v.optional(v.union(v.literal("on_track"), v.literal("blocked"), v.literal("uncertain"))),
    diagnosticsCount: v.optional(v.number()),
    recentEdits: v.optional(v.array(v.string()))
  })
    .index("by_member_id", ["memberId"])
    .index("by_session_id", ["sessionId"]),

  heartbeats: defineTable({
    sessionId: v.id("sessions"),
    memberId: v.string(),
    displayName: v.string(),
    workspaceName: v.optional(v.string()),
    activeFile: v.optional(v.string()),
    gitBranch: v.optional(v.string()),
    taskNote: v.optional(v.string()),
    progressState: v.union(v.literal("on_track"), v.literal("blocked"), v.literal("uncertain")),
    diagnosticsCount: v.number(),
    recentEdits: v.optional(v.array(v.string())),
    updatedAt: v.number()
  }).index("by_session_id", ["sessionId"]),

  projectDocs: defineTable({
    sessionId: v.id("sessions"),
    source: v.string(),
    content: v.string(),
    contentHash: v.string(),
    uploadedByMemberId: v.string(),
    updatedAt: v.number()
  })
    .index("by_session_id", ["sessionId"])
    .index("by_session_and_source", ["sessionId", "source"]),

  messages: defineTable({
    sessionId: v.id("sessions"),
    fromMemberId: v.string(),
    fromDisplayName: v.string(),
    toMemberId: v.string(),
    body: v.string(),
    createdAt: v.number(),
    readAt: v.optional(v.number())
  })
    .index("by_session_id", ["sessionId"])
    .index("by_session_to", ["sessionId", "toMemberId"]),

  interventions: defineTable({
    sessionId: v.id("sessions"),
    signature: v.string(),
    kind: v.union(
      v.literal("blocked_member"),
      v.literal("stale_member"),
      v.literal("high_error_member"),
      v.literal("duplicate_work")
    ),
    memberId: v.string(),
    displayName: v.string(),
    severity: v.union(v.literal("low"), v.literal("medium"), v.literal("high")),
    confidence: v.number(),
    actionPolicy: v.union(v.literal("auto_suggest"), v.literal("manual_only")),
    message: v.string(),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("denied")),
    createdAt: v.number(),
    updatedAt: v.number(),
    resolvedAt: v.optional(v.number())
  })
    .index("by_session_id", ["sessionId"])
    .index("by_session_and_status", ["sessionId", "status"])
    .index("by_signature", ["signature"])
    .index("by_session_and_signature", ["sessionId", "signature"]),

  decisions: defineTable({
    interventionId: v.id("interventions"),
    sessionId: v.id("sessions"),
    decidedByMemberId: v.string(),
    decision: v.union(v.literal("approved"), v.literal("denied")),
    decidedAt: v.number()
  }).index("by_session_id", ["sessionId"])
})
