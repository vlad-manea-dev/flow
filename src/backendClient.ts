export type ProgressState = "on_track" | "blocked" | "uncertain"

export interface SessionMembership {
  sessionId: string
  joinCode: string
  memberId: string
  displayName: string
}

export interface StartSessionInput {
  displayName: string
  sessionName?: string
}

export interface JoinSessionInput {
  displayName: string
  joinCode: string
}

export interface HeartbeatPayload {
  sessionId: string
  memberId: string
  displayName: string
  workspaceName: string | null
  activeFile: string | null
  gitBranch: string | null
  taskNote: string | null
  progressState: ProgressState
  diagnosticsCount: number
  recentEdits: string[]
  updatedAt: number
}

export interface DirectMessage {
  id: string
  fromMemberId: string
  fromDisplayName: string
  toMemberId: string
  body: string
  createdAt: number
  readAt: number | null
}

export interface ProjectStatusSummary {
  summary: string
  currentPhase: string
  percentComplete: number
  nextMilestone: string
  risks: string[]
  evidence: string[]
  source: "llm" | "heuristic"
}

export interface SessionMemberStatus {
  memberId: string
  displayName: string
  taskNote: string | null
  progressState: ProgressState
  activeFile: string | null
  diagnosticsCount: number
  lastHeartbeatAt: number | null
}

export type InterventionKind =
  | "blocked_member"
  | "stale_member"
  | "high_error_member"
  | "duplicate_work"
export type InterventionSeverity = "low" | "medium" | "high"

export interface HeuristicInterventionInput {
  signature: string
  kind: InterventionKind
  memberId: string
  displayName: string
  severity: InterventionSeverity
  confidence: number
  actionPolicy: "auto_suggest" | "manual_only"
  message: string
}

export interface PendingIntervention {
  id: string
  kind: InterventionKind
  memberId: string
  displayName: string
  severity: InterventionSeverity
  confidence: number
  actionPolicy: "auto_suggest" | "manual_only"
  message: string
  createdAt: number
}

export interface ResolvedIntervention extends PendingIntervention {
  status: "approved" | "denied"
  resolvedAt: number | null
}

export interface SessionStatusResponse {
  members: SessionMemberStatus[]
  pendingInterventions: PendingIntervention[]
  resolvedInterventions: ResolvedIntervention[]
}

export interface CoordinatorSummary {
  insight: string
  teamHealth: "healthy" | "warning" | "critical"
  recommendations: string[]
  source: "llm" | "heuristic"
}

interface ApiResponse<T> {
  ok: boolean
  data?: T
  error?: string
}

export class TeamFlowBackendClient {
  constructor(private readonly baseUrl: string) {}

  get isConfigured(): boolean {
    return this.baseUrl.length > 0
  }

  async startSession(input: StartSessionInput): Promise<SessionMembership> {
    return this.post<SessionMembership>("/api/teamflow/start-session", input)
  }

  async joinSession(input: JoinSessionInput): Promise<SessionMembership> {
    return this.post<SessionMembership>("/api/teamflow/join-session", input)
  }

  async sendHeartbeat(input: HeartbeatPayload): Promise<void> {
    await this.post<null>("/api/teamflow/heartbeat", input)
  }

  async getSessionStatus(sessionId: string): Promise<SessionStatusResponse> {
    return this.post<SessionStatusResponse>("/api/teamflow/session-status", { sessionId })
  }

  async syncInterventions(
    sessionId: string,
    interventions: HeuristicInterventionInput[]
  ): Promise<{ pendingInterventions: PendingIntervention[] }> {
    return this.post<{ pendingInterventions: PendingIntervention[] }>(
      "/api/teamflow/interventions/sync",
      { sessionId, interventions }
    )
  }

  async decideIntervention(input: {
    sessionId: string
    interventionId: string
    decidedByMemberId: string
    decision: "approved" | "denied"
  }): Promise<{ ok: boolean; alreadyResolved: boolean }> {
    return this.post<{ ok: boolean; alreadyResolved: boolean }>(
      "/api/teamflow/interventions/decide",
      input
    )
  }

  async getCoordinatorSummary(input: {
    sessionId: string
    question?: string
  }): Promise<CoordinatorSummary> {
    return this.post<CoordinatorSummary>("/api/teamflow/coordinator-summary", input)
  }

  async getProjectStatus(sessionId: string): Promise<ProjectStatusSummary> {
    return this.post<ProjectStatusSummary>("/api/teamflow/project-status", { sessionId })
  }

  async upsertProjectDoc(input: {
    sessionId: string
    source: string
    content: string
    contentHash: string
    uploadedByMemberId: string
  }): Promise<{ ok: boolean; changed: boolean }> {
    return this.post<{ ok: boolean; changed: boolean }>("/api/teamflow/project-doc", input)
  }

  async sendDirectMessage(input: {
    sessionId: string
    fromMemberId: string
    fromDisplayName: string
    toMemberId: string
    body: string
  }): Promise<{ id: string; createdAt: number }> {
    return this.post<{ id: string; createdAt: number }>("/api/teamflow/messages/send", input)
  }

  async getInbox(input: {
    sessionId: string
    memberId: string
  }): Promise<{ messages: DirectMessage[] }> {
    return this.post<{ messages: DirectMessage[] }>("/api/teamflow/messages/inbox", input)
  }

  async markMessagesRead(input: {
    sessionId: string
    memberId: string
    messageIds: string[]
  }): Promise<{ updated: number }> {
    return this.post<{ updated: number }>("/api/teamflow/messages/read", input)
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    })

    if (!response.ok) {
      throw new Error(`Backend request failed with status ${response.status}`)
    }

    const parsed = (await response.json()) as ApiResponse<T>
    if (!parsed.ok || parsed.data === undefined) {
      throw new Error(parsed.error ?? "Backend returned an invalid response")
    }

    return parsed.data
  }
}
