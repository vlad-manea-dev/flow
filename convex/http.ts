import { httpRouter } from "convex/server"
import { httpAction } from "./_generated/server"
import { api } from "./_generated/api"
import { buildCoordinatorSummary, buildProjectStatus } from "./coordinatorAgent"

const http = httpRouter()

http.route({
  path: "/api/teamflow/start-session",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as { displayName?: string; sessionName?: string }
      const displayName = body.displayName?.trim()
      if (!displayName) {
        return json(400, { ok: false, error: "displayName is required" })
      }

      const membership = await ctx.runMutation(api.teamflow.startSession, {
        displayName,
        sessionName: body.sessionName?.trim() || undefined
      })

      return json(200, { ok: true, data: serializeMembership(membership) })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/join-session",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as { displayName?: string; joinCode?: string }
      const displayName = body.displayName?.trim()
      const joinCode = body.joinCode?.trim().toUpperCase()
      if (!displayName || !joinCode) {
        return json(400, { ok: false, error: "displayName and joinCode are required" })
      }

      const membership = await ctx.runMutation(api.teamflow.joinSession, {
        displayName,
        joinCode
      })

      return json(200, { ok: true, data: serializeMembership(membership) })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/heartbeat",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as {
        sessionId?: string
        memberId?: string
        displayName?: string
        workspaceName?: string | null
        activeFile?: string | null
        gitBranch?: string | null
        taskNote?: string | null
        progressState?: "on_track" | "blocked" | "uncertain"
        diagnosticsCount?: number
        recentEdits?: string[]
        updatedAt?: number
      }

      if (
        !body.sessionId ||
        !body.memberId ||
        !body.displayName ||
        !body.progressState ||
        typeof body.diagnosticsCount !== "number" ||
        typeof body.updatedAt !== "number"
      ) {
        return json(400, { ok: false, error: "Invalid heartbeat payload" })
      }

      await ctx.runMutation(api.teamflow.upsertHeartbeat, {
        sessionId: body.sessionId as never,
        memberId: body.memberId,
        displayName: body.displayName,
        workspaceName: body.workspaceName ?? undefined,
        activeFile: body.activeFile ?? undefined,
        gitBranch: body.gitBranch ?? undefined,
        taskNote: body.taskNote ?? undefined,
        progressState: body.progressState,
        diagnosticsCount: body.diagnosticsCount,
        recentEdits: Array.isArray(body.recentEdits) ? body.recentEdits.slice(0, 20) : undefined,
        updatedAt: body.updatedAt
      })

      return json(200, { ok: true, data: null })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/session-status",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as { sessionId?: string }
      if (!body.sessionId) {
        return json(400, { ok: false, error: "sessionId is required" })
      }

      const status = await ctx.runQuery(api.teamflow.getSessionStatus, {
        sessionId: body.sessionId as never
      })

      return json(200, { ok: true, data: status })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/interventions/sync",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as {
        sessionId?: string
        interventions?: Array<{
          signature: string
          kind: "blocked_member" | "stale_member" | "high_error_member" | "duplicate_work"
          memberId: string
          displayName: string
          severity: "low" | "medium" | "high"
          confidence: number
          actionPolicy: "auto_suggest" | "manual_only"
          message: string
        }>
      }

      if (!body.sessionId || !Array.isArray(body.interventions)) {
        return json(400, { ok: false, error: "sessionId and interventions are required" })
      }

      const result = await ctx.runMutation(api.teamflow.syncHeuristicInterventions, {
        sessionId: body.sessionId as never,
        interventions: body.interventions
      })

      return json(200, { ok: true, data: result })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/interventions/decide",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as {
        sessionId?: string
        interventionId?: string
        decidedByMemberId?: string
        decision?: "approved" | "denied"
      }

      if (!body.sessionId || !body.interventionId || !body.decidedByMemberId || !body.decision) {
        return json(400, { ok: false, error: "sessionId, interventionId, decidedByMemberId, and decision are required" })
      }

      const result = await ctx.runMutation(api.teamflow.decideIntervention, {
        sessionId: body.sessionId as never,
        interventionId: body.interventionId as never,
        decidedByMemberId: body.decidedByMemberId,
        decision: body.decision
      })

      return json(200, { ok: true, data: result })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/coordinator-summary",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as {
        sessionId?: string
        question?: string
      }

      if (!body.sessionId) {
        return json(400, { ok: false, error: "sessionId is required" })
      }

      const snapshot = await ctx.runQuery(api.teamflow.getCoordinatorSnapshot, {
        sessionId: body.sessionId as never
      })

      const summary = await buildCoordinatorSummary({
        members: snapshot.members,
        pendingInterventions: snapshot.pendingInterventions,
        trends: snapshot.trends,
        taskHistory: snapshot.taskHistory,
        recentEditsByMember: snapshot.recentEditsByMember,
        projectDocs: snapshot.projectDocs,
        question: body.question?.trim() || "What should the team focus on next?"
      })

      return json(200, { ok: true, data: summary })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/project-status",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as { sessionId?: string }
      if (!body.sessionId) {
        return json(400, { ok: false, error: "sessionId is required" })
      }

      const snapshot = await ctx.runQuery(api.teamflow.getCoordinatorSnapshot, {
        sessionId: body.sessionId as never
      })

      const summary = await buildProjectStatus({
        members: snapshot.members,
        trends: snapshot.trends,
        taskHistory: snapshot.taskHistory,
        recentEditsByMember: snapshot.recentEditsByMember,
        projectDocs: snapshot.projectDocs
      })

      return json(200, { ok: true, data: summary })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/project-doc",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as {
        sessionId?: string
        source?: string
        content?: string
        contentHash?: string
        uploadedByMemberId?: string
      }

      if (
        !body.sessionId ||
        !body.source ||
        typeof body.content !== "string" ||
        !body.contentHash ||
        !body.uploadedByMemberId
      ) {
        return json(400, { ok: false, error: "sessionId, source, content, contentHash, uploadedByMemberId are required" })
      }

      const result = await ctx.runMutation(api.teamflow.upsertProjectDoc, {
        sessionId: body.sessionId as never,
        source: body.source,
        content: body.content.slice(0, 60000),
        contentHash: body.contentHash,
        uploadedByMemberId: body.uploadedByMemberId
      })

      return json(200, { ok: true, data: result })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/messages/send",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as {
        sessionId?: string
        fromMemberId?: string
        fromDisplayName?: string
        toMemberId?: string
        body?: string
      }

      if (!body.sessionId || !body.fromMemberId || !body.fromDisplayName || !body.toMemberId || !body.body) {
        return json(400, { ok: false, error: "sessionId, fromMemberId, fromDisplayName, toMemberId, and body are required" })
      }

      const result = await ctx.runMutation(api.teamflow.sendDirectMessage, {
        sessionId: body.sessionId as never,
        fromMemberId: body.fromMemberId,
        fromDisplayName: body.fromDisplayName,
        toMemberId: body.toMemberId,
        body: body.body
      })

      return json(200, { ok: true, data: result })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/messages/inbox",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as { sessionId?: string; memberId?: string }
      if (!body.sessionId || !body.memberId) {
        return json(400, { ok: false, error: "sessionId and memberId are required" })
      }

      const inbox = await ctx.runQuery(api.teamflow.getInbox, {
        sessionId: body.sessionId as never,
        memberId: body.memberId
      })

      return json(200, { ok: true, data: { messages: inbox } })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

http.route({
  path: "/api/teamflow/messages/read",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const body = (await request.json()) as {
        sessionId?: string
        memberId?: string
        messageIds?: string[]
      }

      if (!body.sessionId || !body.memberId || !Array.isArray(body.messageIds)) {
        return json(400, { ok: false, error: "sessionId, memberId, and messageIds are required" })
      }

      const result = await ctx.runMutation(api.teamflow.markMessagesRead, {
        sessionId: body.sessionId as never,
        memberId: body.memberId,
        messageIds: body.messageIds as never
      })

      return json(200, { ok: true, data: result })
    } catch (error) {
      return json(500, { ok: false, error: toErrorMessage(error) })
    }
  })
})

export default http

function serializeMembership(membership: {
  sessionId: string
  joinCode: string
  memberId: string
  displayName: string
}) {
  return {
    ...membership,
    sessionId: String(membership.sessionId)
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json"
    }
  })
}

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message
  }
  return "Unknown server error"
}
