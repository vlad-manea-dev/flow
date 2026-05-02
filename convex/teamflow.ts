import { v } from "convex/values"
import { mutation, query } from "./_generated/server"

const PROGRESS_STATES = v.union(v.literal("on_track"), v.literal("blocked"), v.literal("uncertain"))
const INTERVENTION_KINDS = v.union(
  v.literal("blocked_member"),
  v.literal("stale_member"),
  v.literal("high_error_member"),
  v.literal("duplicate_work")
)
const INTERVENTION_SEVERITY = v.union(v.literal("low"), v.literal("medium"), v.literal("high"))

const INTERVENTION_INPUT = v.object({
  signature: v.string(),
  kind: INTERVENTION_KINDS,
  memberId: v.string(),
  displayName: v.string(),
  severity: INTERVENTION_SEVERITY,
  confidence: v.number(),
  actionPolicy: v.union(v.literal("auto_suggest"), v.literal("manual_only")),
  message: v.string()
})

const REPEAT_COOLDOWN_MS = 10 * 60 * 1000

export const startSession = mutation({
  args: {
    displayName: v.string(),
    sessionName: v.optional(v.string())
  },
  handler: async (ctx, args) => {
    const memberId = crypto.randomUUID()
    const joinCode = await generateJoinCode(ctx)
    const now = Date.now()

    const sessionId = await ctx.db.insert("sessions", {
      name: args.sessionName,
      joinCode,
      ownerMemberId: memberId,
      createdAt: now
    })

    await ctx.db.insert("members", {
      sessionId,
      memberId,
      displayName: args.displayName,
      isHost: true,
      joinedAt: now
    })

    return {
      sessionId,
      joinCode,
      memberId,
      displayName: args.displayName
    }
  }
})

export const joinSession = mutation({
  args: {
    displayName: v.string(),
    joinCode: v.string()
  },
  handler: async (ctx, args) => {
    const normalizedCode = normalizeJoinCode(args.joinCode)
    const session = await ctx.db
      .query("sessions")
      .withIndex("by_join_code", (q) => q.eq("joinCode", normalizedCode))
      .unique()

    if (!session) {
      throw new Error("Session not found")
    }

    const memberId = crypto.randomUUID()
    await ctx.db.insert("members", {
      sessionId: session._id,
      memberId,
      displayName: args.displayName,
      isHost: false,
      joinedAt: Date.now()
    })

    return {
      sessionId: session._id,
      joinCode: session.joinCode,
      memberId,
      displayName: args.displayName
    }
  }
})

export const upsertHeartbeat = mutation({
  args: {
    sessionId: v.id("sessions"),
    memberId: v.string(),
    displayName: v.string(),
    workspaceName: v.optional(v.string()),
    activeFile: v.optional(v.string()),
    gitBranch: v.optional(v.string()),
    taskNote: v.optional(v.string()),
    progressState: PROGRESS_STATES,
    diagnosticsCount: v.number(),
    recentEdits: v.optional(v.array(v.string())),
    updatedAt: v.number()
  },
  handler: async (ctx, args) => {
    const member = await ctx.db
      .query("members")
      .withIndex("by_member_id", (q) => q.eq("memberId", args.memberId))
      .unique()

    if (!member || member.sessionId !== args.sessionId) {
      throw new Error("Member does not belong to this session")
    }

    await ctx.db.patch(member._id, {
      displayName: args.displayName,
      workspaceName: args.workspaceName,
      activeFile: args.activeFile,
      gitBranch: args.gitBranch,
      taskNote: args.taskNote,
      progressState: args.progressState,
      diagnosticsCount: args.diagnosticsCount,
      recentEdits: args.recentEdits,
      lastHeartbeatAt: args.updatedAt
    })

    await ctx.db.insert("heartbeats", {
      sessionId: args.sessionId,
      memberId: args.memberId,
      displayName: args.displayName,
      workspaceName: args.workspaceName,
      activeFile: args.activeFile,
      gitBranch: args.gitBranch,
      taskNote: args.taskNote,
      progressState: args.progressState,
      diagnosticsCount: args.diagnosticsCount,
      recentEdits: args.recentEdits,
      updatedAt: args.updatedAt
    })

    return { ok: true }
  }
})

export const upsertProjectDoc = mutation({
  args: {
    sessionId: v.id("sessions"),
    source: v.string(),
    content: v.string(),
    contentHash: v.string(),
    uploadedByMemberId: v.string()
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("projectDocs")
      .withIndex("by_session_and_source", (q) =>
        q.eq("sessionId", args.sessionId).eq("source", args.source)
      )
      .unique()

    const now = Date.now()
    if (existing) {
      if (existing.contentHash === args.contentHash) {
        return { ok: true, changed: false }
      }
      await ctx.db.patch(existing._id, {
        content: args.content,
        contentHash: args.contentHash,
        uploadedByMemberId: args.uploadedByMemberId,
        updatedAt: now
      })
      return { ok: true, changed: true }
    }

    await ctx.db.insert("projectDocs", {
      sessionId: args.sessionId,
      source: args.source,
      content: args.content,
      contentHash: args.contentHash,
      uploadedByMemberId: args.uploadedByMemberId,
      updatedAt: now
    })
    return { ok: true, changed: true }
  }
})

export const sendDirectMessage = mutation({
  args: {
    sessionId: v.id("sessions"),
    fromMemberId: v.string(),
    fromDisplayName: v.string(),
    toMemberId: v.string(),
    body: v.string()
  },
  handler: async (ctx, args) => {
    const trimmed = args.body.trim()
    if (!trimmed) {
      throw new Error("Message body cannot be empty")
    }
    if (trimmed.length > 1000) {
      throw new Error("Message body must be 1000 characters or fewer")
    }

    const fromMember = await ctx.db
      .query("members")
      .withIndex("by_member_id", (q) => q.eq("memberId", args.fromMemberId))
      .unique()
    if (!fromMember || fromMember.sessionId !== args.sessionId) {
      throw new Error("Sender is not in this session")
    }

    const toMember = await ctx.db
      .query("members")
      .withIndex("by_member_id", (q) => q.eq("memberId", args.toMemberId))
      .unique()
    if (!toMember || toMember.sessionId !== args.sessionId) {
      throw new Error("Recipient is not in this session")
    }

    const now = Date.now()
    const id = await ctx.db.insert("messages", {
      sessionId: args.sessionId,
      fromMemberId: args.fromMemberId,
      fromDisplayName: args.fromDisplayName,
      toMemberId: args.toMemberId,
      body: trimmed,
      createdAt: now
    })

    return { id, createdAt: now }
  }
})

export const markMessagesRead = mutation({
  args: {
    sessionId: v.id("sessions"),
    memberId: v.string(),
    messageIds: v.array(v.id("messages"))
  },
  handler: async (ctx, args) => {
    const now = Date.now()
    let updated = 0
    for (const messageId of args.messageIds) {
      const message = await ctx.db.get(messageId)
      if (!message) continue
      if (message.sessionId !== args.sessionId) continue
      if (message.toMemberId !== args.memberId) continue
      if (message.readAt) continue
      await ctx.db.patch(messageId, { readAt: now })
      updated += 1
    }
    return { updated }
  }
})

export const getInbox = query({
  args: {
    sessionId: v.id("sessions"),
    memberId: v.string()
  },
  handler: async (ctx, args) => {
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_session_to", (q) =>
        q.eq("sessionId", args.sessionId).eq("toMemberId", args.memberId)
      )
      .collect()

    const sorted = messages.sort((a, b) => b.createdAt - a.createdAt).slice(0, 30)

    return sorted.map((message) => ({
      id: message._id,
      fromMemberId: message.fromMemberId,
      fromDisplayName: message.fromDisplayName,
      toMemberId: message.toMemberId,
      body: message.body,
      createdAt: message.createdAt,
      readAt: message.readAt ?? null
    }))
  }
})

export const getSessionStatus = query({
  args: {
    sessionId: v.id("sessions")
  },
  handler: async (ctx, args) => {
    const members = await ctx.db
      .query("members")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .collect()

    const pendingInterventions = await ctx.db
      .query("interventions")
      .withIndex("by_session_and_status", (q) => q.eq("sessionId", args.sessionId).eq("status", "pending"))
      .collect()
    const allInterventions = await ctx.db
      .query("interventions")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .collect()
    const resolvedInterventions = allInterventions
      .filter((item) => item.status === "approved" || item.status === "denied")
      .sort((a, b) => (b.resolvedAt ?? b.updatedAt) - (a.resolvedAt ?? a.updatedAt))
      .slice(0, 20)

    return {
      members: members.map((member) => ({
        memberId: member.memberId,
        displayName: member.displayName,
        taskNote: member.taskNote ?? null,
        progressState: member.progressState ?? "on_track",
        activeFile: member.activeFile ?? null,
        diagnosticsCount: member.diagnosticsCount ?? 0,
        lastHeartbeatAt: member.lastHeartbeatAt ?? null
      })),
      pendingInterventions: pendingInterventions.map((item) => ({
        id: item._id,
        kind: item.kind,
        memberId: item.memberId,
        displayName: item.displayName,
        severity: item.severity,
        confidence: item.confidence,
        actionPolicy: item.actionPolicy,
        message: item.message,
        createdAt: item.createdAt
      })),
      resolvedInterventions: resolvedInterventions.map((item) => ({
        id: item._id,
        kind: item.kind,
        memberId: item.memberId,
        displayName: item.displayName,
        severity: item.severity,
        confidence: item.confidence,
        actionPolicy: item.actionPolicy,
        message: item.message,
        createdAt: item.createdAt,
        status: item.status as "approved" | "denied",
        resolvedAt: item.resolvedAt ?? null
      }))
    }
  }
})

export const getCoordinatorSnapshot = query({
  args: {
    sessionId: v.id("sessions")
  },
  handler: async (ctx, args) => {
    const members = await ctx.db
      .query("members")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .collect()

    const pendingInterventions = await ctx.db
      .query("interventions")
      .withIndex("by_session_and_status", (q) => q.eq("sessionId", args.sessionId).eq("status", "pending"))
      .collect()

    const memberStatus = members.map((member) => ({
      memberId: member.memberId,
      displayName: member.displayName,
      taskNote: member.taskNote ?? null,
      progressState: member.progressState ?? "on_track",
      activeFile: member.activeFile ?? null,
      diagnosticsCount: member.diagnosticsCount ?? 0,
      lastHeartbeatAt: member.lastHeartbeatAt ?? null
    }))

    const allHeartbeats = await ctx.db
      .query("heartbeats")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .collect()

    const heartbeatsByMember = new Map<
      string,
      Array<{
        diagnosticsCount: number
        progressState: "on_track" | "blocked" | "uncertain"
        updatedAt: number
      }>
    >()

    for (const heartbeat of allHeartbeats) {
      const existing = heartbeatsByMember.get(heartbeat.memberId) ?? []
      existing.push({
        diagnosticsCount: heartbeat.diagnosticsCount,
        progressState: heartbeat.progressState,
        updatedAt: heartbeat.updatedAt
      })
      heartbeatsByMember.set(heartbeat.memberId, existing)
    }

    const trends = memberStatus.map((member) => {
      const timeline = (heartbeatsByMember.get(member.memberId) ?? [])
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 6)
        .sort((a, b) => a.updatedAt - b.updatedAt)

      const latest = timeline[timeline.length - 1]
      const previous = timeline.length >= 2 ? timeline[timeline.length - 2] : undefined
      const diagnosticsDelta = latest && previous ? latest.diagnosticsCount - previous.diagnosticsCount : 0
      const blockedCount = timeline.filter((item) => item.progressState === "blocked").length
      const uncertainCount = timeline.filter((item) => item.progressState === "uncertain").length

      return {
        memberId: member.memberId,
        displayName: member.displayName,
        latestDiagnostics: latest?.diagnosticsCount ?? member.diagnosticsCount ?? 0,
        diagnosticsDelta,
        blockedCountInWindow: blockedCount,
        uncertainCountInWindow: uncertainCount,
        windowSize: timeline.length
      }
    })

    const projectDocs = await ctx.db
      .query("projectDocs")
      .withIndex("by_session_id", (q) => q.eq("sessionId", args.sessionId))
      .collect()

    const recentTaskHistoryByMember = new Map<
      string,
      Array<{ taskNote: string; activeFile: string | null; updatedAt: number }>
    >()

    for (const heartbeat of allHeartbeats) {
      if (!heartbeat.taskNote || !heartbeat.taskNote.trim()) continue
      const list = recentTaskHistoryByMember.get(heartbeat.memberId) ?? []
      list.push({
        taskNote: heartbeat.taskNote,
        activeFile: heartbeat.activeFile ?? null,
        updatedAt: heartbeat.updatedAt
      })
      recentTaskHistoryByMember.set(heartbeat.memberId, list)
    }

    const taskHistory = memberStatus.map((member) => {
      const entries = (recentTaskHistoryByMember.get(member.memberId) ?? [])
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 10)

      const seen = new Set<string>()
      const distinct: Array<{ taskNote: string; activeFile: string | null; updatedAt: number }> = []
      for (const entry of entries) {
        const key = entry.taskNote.trim().toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        distinct.push(entry)
      }

      return {
        memberId: member.memberId,
        displayName: member.displayName,
        recentTasks: distinct
      }
    })

    const recentEditsByMember = members.map((member) => ({
      memberId: member.memberId,
      displayName: member.displayName,
      recentEdits: member.recentEdits ?? []
    }))

    return {
      members: memberStatus,
      pendingInterventions: pendingInterventions.map((item) => ({
        id: item._id,
        kind: item.kind,
        memberId: item.memberId,
        displayName: item.displayName,
        severity: item.severity,
        confidence: item.confidence,
        actionPolicy: item.actionPolicy,
        message: item.message,
        createdAt: item.createdAt
      })),
      trends,
      taskHistory,
      recentEditsByMember,
      projectDocs: projectDocs.map((doc) => ({
        source: doc.source,
        content: doc.content,
        updatedAt: doc.updatedAt
      }))
    }
  }
})

export const syncHeuristicInterventions = mutation({
  args: {
    sessionId: v.id("sessions"),
    interventions: v.array(INTERVENTION_INPUT)
  },
  handler: async (ctx, args) => {
    const now = Date.now()
    const pendingExisting = await ctx.db
      .query("interventions")
      .withIndex("by_session_and_status", (q) => q.eq("sessionId", args.sessionId).eq("status", "pending"))
      .collect()

    const seenSignatures = new Set(args.interventions.map((item) => item.signature))

    for (const existing of pendingExisting) {
      if (!seenSignatures.has(existing.signature)) {
        await ctx.db.patch(existing._id, {
          status: "denied",
          resolvedAt: now,
          updatedAt: now
        })
      }
    }

    for (const incoming of args.interventions) {
      const existing = pendingExisting.find((item) => item.signature === incoming.signature)
      if (existing) {
        await ctx.db.patch(existing._id, {
          message: incoming.message,
          severity: incoming.severity,
          confidence: incoming.confidence,
          actionPolicy: incoming.actionPolicy,
          updatedAt: now
        })
        continue
      }

      const historical = await ctx.db
        .query("interventions")
        .withIndex("by_session_and_signature", (q) =>
          q.eq("sessionId", args.sessionId).eq("signature", incoming.signature)
        )
        .collect()

      const recentlyResolved = historical
        .filter((item) => item.status !== "pending" && item.resolvedAt != null)
        .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0))[0]

      if (
        recentlyResolved &&
        recentlyResolved.resolvedAt != null &&
        now - recentlyResolved.resolvedAt < REPEAT_COOLDOWN_MS &&
        recentlyResolved.message === incoming.message
      ) {
        continue
      }

      await ctx.db.insert("interventions", {
        sessionId: args.sessionId,
        signature: incoming.signature,
        kind: incoming.kind,
        memberId: incoming.memberId,
        displayName: incoming.displayName,
        severity: incoming.severity,
        confidence: incoming.confidence,
        actionPolicy: incoming.actionPolicy,
        message: incoming.message,
        status: "pending",
        createdAt: now,
        updatedAt: now
      })
    }

    const pendingAfterSync = await ctx.db
      .query("interventions")
      .withIndex("by_session_and_status", (q) => q.eq("sessionId", args.sessionId).eq("status", "pending"))
      .collect()

    return {
      pendingInterventions: pendingAfterSync.map((item) => ({
        id: item._id,
        kind: item.kind,
        memberId: item.memberId,
        displayName: item.displayName,
        severity: item.severity,
        confidence: item.confidence,
        actionPolicy: item.actionPolicy,
        message: item.message,
        createdAt: item.createdAt
      }))
    }
  }
})

export const decideIntervention = mutation({
  args: {
    sessionId: v.id("sessions"),
    interventionId: v.id("interventions"),
    decidedByMemberId: v.string(),
    decision: v.union(v.literal("approved"), v.literal("denied"))
  },
  handler: async (ctx, args) => {
    const intervention = await ctx.db.get(args.interventionId)
    if (!intervention || intervention.sessionId !== args.sessionId) {
      throw new Error("Intervention not found in this session")
    }

    if (intervention.status !== "pending") {
      return { ok: true, alreadyResolved: true }
    }

    const now = Date.now()
    await ctx.db.patch(args.interventionId, {
      status: args.decision,
      updatedAt: now,
      resolvedAt: now
    })

    await ctx.db.insert("decisions", {
      interventionId: args.interventionId,
      sessionId: args.sessionId,
      decidedByMemberId: args.decidedByMemberId,
      decision: args.decision,
      decidedAt: now
    })

    return { ok: true, alreadyResolved: false }
  }
})

async function generateJoinCode(ctx: Parameters<typeof startSession.handler>[0]): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = randomJoinCode()
    const existing = await ctx.db
      .query("sessions")
      .withIndex("by_join_code", (q) => q.eq("joinCode", candidate))
      .unique()

    if (!existing) {
      return candidate
    }
  }

  throw new Error("Unable to generate a unique join code")
}

function randomJoinCode(): string {
  const blockA = Math.random().toString(36).slice(2, 6).toUpperCase()
  const blockB = Math.random().toString(36).slice(2, 6).toUpperCase()
  return `${blockA}-${blockB}`
}

function normalizeJoinCode(value: string): string {
  return value.trim().toUpperCase()
}
