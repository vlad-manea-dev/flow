import { ToolLoopAgent, tool } from "ai"
import { anthropic } from "@ai-sdk/anthropic"
import { z } from "zod"

export interface CoordinatorMemberSnapshot {
  memberId: string
  displayName: string
  taskNote: string | null
  progressState: "on_track" | "blocked" | "uncertain"
  activeFile: string | null
  diagnosticsCount: number
  lastHeartbeatAt: number | null
}

export interface CoordinatorInterventionSnapshot {
  id: string
  kind: "blocked_member" | "stale_member" | "high_error_member" | "duplicate_work"
  memberId: string
  displayName: string
  severity: "low" | "medium" | "high"
  message: string
  createdAt: number
}

export interface CoordinatorTrendSnapshot {
  memberId: string
  displayName: string
  latestDiagnostics: number
  diagnosticsDelta: number
  blockedCountInWindow: number
  uncertainCountInWindow: number
  windowSize: number
}

export interface CoordinatorTaskHistorySnapshot {
  memberId: string
  displayName: string
  recentTasks: Array<{
    taskNote: string
    activeFile: string | null
    updatedAt: number
  }>
}

export interface CoordinatorRecentEditsSnapshot {
  memberId: string
  displayName: string
  recentEdits: string[]
}

export interface CoordinatorProjectDocSnapshot {
  source: string
  content: string
  updatedAt: number
}

export interface CoordinatorSummary {
  insight: string
  teamHealth: "healthy" | "warning" | "critical"
  recommendations: string[]
  source: "llm" | "heuristic"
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

interface BuildCoordinatorSummaryInput {
  members: CoordinatorMemberSnapshot[]
  pendingInterventions: CoordinatorInterventionSnapshot[]
  trends: CoordinatorTrendSnapshot[]
  taskHistory: CoordinatorTaskHistorySnapshot[]
  recentEditsByMember: CoordinatorRecentEditsSnapshot[]
  projectDocs: CoordinatorProjectDocSnapshot[]
  question: string
}

interface BuildProjectStatusInput {
  members: CoordinatorMemberSnapshot[]
  trends: CoordinatorTrendSnapshot[]
  taskHistory: CoordinatorTaskHistorySnapshot[]
  recentEditsByMember: CoordinatorRecentEditsSnapshot[]
  projectDocs: CoordinatorProjectDocSnapshot[]
}

const COORDINATOR_INSTRUCTIONS = `You are TeamFlow Coordinator, a focused agent that helps a small developer team stay in sync during a hackathon.

Hard rules:
- ONLY answer questions about the current team, the project, who is working on what, what is blocking progress, what to do next, or what milestone the team is on.
- If the user asks anything off-topic (general trivia, jokes, world knowledge, opinions about other tools), you MUST refuse briefly and steer them back to a coordination question. Do NOT answer the off-topic part.
- Always reference real data from the snapshot: real member names, real files, real task notes, real recent edits, real PRD/CLAUDE excerpts.
- Never use empty filler like "team is stable", "keep shipping", or "team currently looks healthy" unless you have specific evidence and you cite it.
- If the team genuinely is fine, give one specific sentence that names what each member is doing right now and what milestone is next according to the project docs.
- Always call the getTeamSnapshot tool first before composing your answer.

Style:
- Be concise. Insight should be 1-3 sentences. Recommendations should be 1-3 actionable bullets, each naming a specific person or file.
- Prefer concrete coordination actions over generic advice.
- If the question names a person, lead with the answer about that person.

You MUST output a single JSON object with exactly these keys:
{
  "intervene": boolean,
  "team_health_score": number from 0 to 100,
  "insight": string,
  "team_health": "healthy" | "warning" | "critical",
  "recommendations": string[]
}
Output only the JSON, no prose.`

const PROJECT_STATUS_INSTRUCTIONS = `You are TeamFlow Project Tracker. You estimate how far a hackathon team is in their project.

Inputs you can call via the getProjectSnapshot tool:
- projectDocs: PRD.md / CLAUDE.md / README.md content (this is the source of truth for milestones)
- members: each teammate, current task, and active file
- taskHistory: recent distinct task notes per member (use this to infer what they have been doing)
- recentEditsByMember: recently saved files per teammate (use this to infer what part of the system is being built)
- trends: diagnostics deltas (errors going up means risk)

Your job:
- Identify the project's milestones from the docs (look for phases, tracks, MVP scope, build order, definition of done).
- Cross-check what the team has actually been working on.
- Estimate which milestone they are currently on and a percent complete from 0 to 100.
- Flag risks like duplicate work, missing features from the docs, rising error counts, blocked members.
- Cite specific evidence (member name + file or task note + matching milestone in the docs).

Always call the getProjectSnapshot tool first.

Output a single JSON object with exactly these keys:
{
  "summary": string,
  "current_phase": string,
  "percent_complete": number from 0 to 100,
  "next_milestone": string,
  "risks": string[],
  "evidence": string[]
}
Output only the JSON, no prose.`

export async function buildCoordinatorSummary(
  input: BuildCoordinatorSummaryInput
): Promise<CoordinatorSummary> {
  const anthropicApiKey = process.env.ANTHROPIC_API_KEY?.trim()
  const modelId = process.env.TEAMFLOW_AGENT_MODEL?.trim() || "claude-3-5-sonnet-latest"
  if (!anthropicApiKey) {
    return buildHeuristicCoordinatorSummary(input)
  }

  try {
    const snapshotTool = tool({
      description: "Get the latest TeamFlow team snapshot including project docs.",
      inputSchema: z.object({}),
      execute: async () => ({
        members: input.members,
        pendingInterventions: input.pendingInterventions,
        trends: input.trends,
        taskHistory: input.taskHistory,
        recentEditsByMember: input.recentEditsByMember,
        projectDocs: input.projectDocs.map((doc) => ({
          source: doc.source,
          excerpt: truncate(doc.content, 4000)
        }))
      })
    })

    const coordinatorAgent = new ToolLoopAgent({
      model: anthropic(modelId),
      instructions: COORDINATOR_INSTRUCTIONS,
      tools: {
        getTeamSnapshot: snapshotTool
      }
    })

    const result = await coordinatorAgent.generate({
      prompt: [
        {
          role: "user",
          content:
            `Question: ${input.question}\n` +
            "Call getTeamSnapshot first, then answer using the JSON shape from your instructions."
        }
      ]
    })

    const text = normalizeText(result.text)
    const parsed = tryParseCoordinatorSummary(text)
    if (!parsed) {
      return buildHeuristicCoordinatorSummary(input)
    }

    return {
      ...parsed,
      source: "llm"
    }
  } catch {
    return buildHeuristicCoordinatorSummary(input)
  }
}

export async function buildProjectStatus(
  input: BuildProjectStatusInput
): Promise<ProjectStatusSummary> {
  const anthropicApiKey = process.env.ANTHROPIC_API_KEY?.trim()
  const modelId = process.env.TEAMFLOW_AGENT_MODEL?.trim() || "claude-3-5-sonnet-latest"
  if (!anthropicApiKey || input.projectDocs.length === 0) {
    return buildHeuristicProjectStatus(input)
  }

  try {
    const snapshotTool = tool({
      description: "Get the project snapshot: PRD/CLAUDE docs, members, recent tasks, recent edits.",
      inputSchema: z.object({}),
      execute: async () => ({
        members: input.members,
        trends: input.trends,
        taskHistory: input.taskHistory,
        recentEditsByMember: input.recentEditsByMember,
        projectDocs: input.projectDocs.map((doc) => ({
          source: doc.source,
          content: truncate(doc.content, 6000)
        }))
      })
    })

    const projectAgent = new ToolLoopAgent({
      model: anthropic(modelId),
      instructions: PROJECT_STATUS_INSTRUCTIONS,
      tools: {
        getProjectSnapshot: snapshotTool
      }
    })

    const result = await projectAgent.generate({
      prompt: [
        {
          role: "user",
          content:
            "Call getProjectSnapshot, identify milestones in the docs, infer which phase the team is in from their task history and recent edits, and respond with the JSON shape from your instructions."
        }
      ]
    })

    const text = normalizeText(result.text)
    const parsed = tryParseProjectStatus(text)
    if (!parsed) {
      return buildHeuristicProjectStatus(input)
    }

    return { ...parsed, source: "llm" }
  } catch {
    return buildHeuristicProjectStatus(input)
  }
}

function buildHeuristicCoordinatorSummary(input: BuildCoordinatorSummaryInput): CoordinatorSummary {
  const blockedMembers = input.members.filter((member) => member.progressState === "blocked")
  const uncertainMembers = input.members.filter((member) => member.progressState === "uncertain")
  const severeInterventions = input.pendingInterventions.filter((item) => item.severity === "high")
  const risingDiagnostics = input.trends
    .filter((trend) => trend.diagnosticsDelta >= 5 && trend.windowSize >= 2)
    .sort((a, b) => b.diagnosticsDelta - a.diagnosticsDelta)
  const repeatedUncertain = input.trends.filter(
    (trend) => trend.uncertainCountInWindow >= 3 && trend.windowSize >= 4
  )
  const overlapInterventions = input.pendingInterventions.filter((item) => item.kind === "duplicate_work")

  const isOffTopic = isObviouslyOffTopic(input.question, input.members)
  if (isOffTopic) {
    return {
      insight:
        "I only answer questions about this team, the current project, blockers, or next steps. Try asking what someone is working on, where the team is in the PRD, or who needs help.",
      teamHealth: "healthy",
      recommendations: [
        "Ask: what is each person working on right now?",
        "Ask: where are we in the PRD/CLAUDE.md milestones?",
        "Ask: who is blocked and what would unblock them?"
      ],
      source: "heuristic"
    }
  }

  let teamHealth: CoordinatorSummary["teamHealth"] = "healthy"
  if (blockedMembers.length > 0 || severeInterventions.length > 0 || risingDiagnostics.length > 0) {
    teamHealth = "critical"
  } else if (
    uncertainMembers.length > 0 ||
    input.pendingInterventions.length > 0 ||
    repeatedUncertain.length > 0
  ) {
    teamHealth = "warning"
  }

  const recommendations: string[] = []
  if (blockedMembers.length > 0) {
    const firstBlocked = blockedMembers[0]
    recommendations.push(
      `Pair with ${firstBlocked.displayName} on "${firstBlocked.taskNote ?? firstBlocked.activeFile ?? "their current task"}" for 10 minutes`
    )
  }
  if (risingDiagnostics.length > 0) {
    const topRising = risingDiagnostics[0]
    recommendations.push(
      `${topRising.displayName} diagnostics increased by ${topRising.diagnosticsDelta}. Run a focused debug pass before new features.`
    )
  }
  if (repeatedUncertain.length > 0) {
    const topUncertain = repeatedUncertain[0]
    recommendations.push(
      `${topUncertain.displayName} has repeated uncertain states. Clarify ownership and expected output for the next 20 minutes.`
    )
  }
  if (overlapInterventions.length > 0) {
    recommendations.push("Two teammates appear to be overlapping on the same task. Split ownership now to avoid merge churn.")
  }
  if (recommendations.length === 0) {
    const memberSnippet = input.members
      .slice(0, 3)
      .map((m) => `${m.displayName} on ${m.taskNote ?? m.activeFile ?? "no task"}`)
      .join(", ")
    recommendations.push(
      memberSnippet
        ? `No blockers detected. Current focus: ${memberSnippet}.`
        : "No blockers detected. Add a task note so coordinator can be more specific."
    )
  }

  const memberAnswer = answerQuestionFromSnapshot(input.question, input.members, input.taskHistory, input.recentEditsByMember)
  const baseInsight =
    teamHealth === "critical"
      ? `${blockedMembers.length} member(s) blocked and ${risingDiagnostics.length} trend risk(s) detected.`
      : teamHealth === "warning"
        ? `${repeatedUncertain.length} repeated uncertain trend(s); review pending interventions.`
        : input.members.length > 0
          ? `${input.members.length} member(s) active, no blockers right now.`
          : "No active members yet."
  const insight = memberAnswer ? `${memberAnswer} ${baseInsight}` : baseInsight

  return {
    insight,
    teamHealth,
    recommendations,
    source: "heuristic"
  }
}

function buildHeuristicProjectStatus(input: BuildProjectStatusInput): ProjectStatusSummary {
  const docNames = input.projectDocs.map((doc) => doc.source).join(", ") || "no project docs uploaded"
  const totalRecentEdits = input.recentEditsByMember.reduce(
    (acc, entry) => acc + entry.recentEdits.length,
    0
  )
  const taskCount = input.taskHistory.reduce((acc, entry) => acc + entry.recentTasks.length, 0)
  const risingDiagnostics = input.trends.filter((trend) => trend.diagnosticsDelta >= 5)

  const evidence: string[] = []
  for (const member of input.members.slice(0, 4)) {
    if (member.taskNote) {
      evidence.push(`${member.displayName}: "${member.taskNote}"`)
    }
  }
  for (const member of input.recentEditsByMember.slice(0, 3)) {
    if (member.recentEdits.length > 0) {
      evidence.push(`${member.displayName} recent edits: ${member.recentEdits.slice(0, 4).join(", ")}`)
    }
  }

  const risks: string[] = []
  for (const trend of risingDiagnostics) {
    risks.push(`${trend.displayName} diagnostics +${trend.diagnosticsDelta}`)
  }
  if (input.projectDocs.length === 0) {
    risks.push("No PRD/CLAUDE.md uploaded yet — project status estimate is limited.")
  }

  const ratio = Math.min(1, (totalRecentEdits + taskCount) / 30)
  const percentComplete = Math.round(ratio * 60) + (input.projectDocs.length > 0 ? 5 : 0)

  return {
    summary:
      input.projectDocs.length === 0
        ? `No project docs uploaded. Tracking ${input.members.length} member(s) with ${taskCount} recent task(s).`
        : `Tracking ${input.members.length} member(s) against ${docNames}. ${taskCount} recent distinct task(s) and ${totalRecentEdits} recent edit(s).`,
    currentPhase: input.projectDocs.length === 0 ? "Unknown (upload PRD/CLAUDE.md)" : "In progress",
    percentComplete: Math.max(0, Math.min(100, percentComplete)),
    nextMilestone: input.projectDocs.length === 0
      ? "Upload PRD.md or CLAUDE.md so the agent can estimate milestones"
      : "Configure ANTHROPIC_API_KEY in Convex to get LLM milestone estimates",
    risks,
    evidence,
    source: "heuristic"
  }
}

function isObviouslyOffTopic(question: string, members: CoordinatorMemberSnapshot[]): boolean {
  const normalized = question.trim().toLowerCase()
  if (!normalized) return false
  if (normalized.length <= 6) {
    if (["hello", "hi", "hey", "yo", "sup", "ping", "test"].includes(normalized)) {
      return true
    }
  }
  const onTopicKeywords = [
    "team",
    "task",
    "block",
    "blocker",
    "blocked",
    "milestone",
    "phase",
    "project",
    "progress",
    "next",
    "what",
    "who",
    "where",
    "help",
    "stuck",
    "pending",
    "intervention",
    "branch",
    "file",
    "work",
    "doing",
    "status",
    "session",
    "prd",
    "claude",
    "spec",
    "feature",
    "fix",
    "bug",
    "review",
    "approve",
    "deny"
  ]
  if (onTopicKeywords.some((keyword) => normalized.includes(keyword))) {
    return false
  }
  if (members.some((member) => normalized.includes(member.displayName.toLowerCase()))) {
    return false
  }
  return true
}

function tryParseCoordinatorSummary(value: string): Omit<CoordinatorSummary, "source"> | null {
  try {
    const parsed = JSON.parse(value) as {
      insight?: unknown
      team_health?: unknown
      teamHealth?: unknown
      recommendations?: unknown
    }

    const teamHealthRaw = (parsed.team_health ?? parsed.teamHealth) as unknown
    if (
      typeof parsed.insight !== "string" ||
      (teamHealthRaw !== "healthy" && teamHealthRaw !== "warning" && teamHealthRaw !== "critical") ||
      !Array.isArray(parsed.recommendations)
    ) {
      return null
    }

    const recommendations = parsed.recommendations.filter((item): item is string => typeof item === "string")
    if (recommendations.length === 0) {
      return null
    }

    return {
      insight: parsed.insight,
      teamHealth: teamHealthRaw,
      recommendations
    }
  } catch {
    return null
  }
}

function tryParseProjectStatus(value: string): Omit<ProjectStatusSummary, "source"> | null {
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    const summary = parsed.summary
    const currentPhase = parsed.current_phase ?? parsed.currentPhase
    const percentCompleteRaw = parsed.percent_complete ?? parsed.percentComplete
    const nextMilestone = parsed.next_milestone ?? parsed.nextMilestone
    const risks = parsed.risks
    const evidence = parsed.evidence

    if (
      typeof summary !== "string" ||
      typeof currentPhase !== "string" ||
      typeof nextMilestone !== "string" ||
      typeof percentCompleteRaw !== "number" ||
      !Array.isArray(risks) ||
      !Array.isArray(evidence)
    ) {
      return null
    }

    return {
      summary,
      currentPhase,
      percentComplete: Math.max(0, Math.min(100, Math.round(percentCompleteRaw))),
      nextMilestone,
      risks: risks.filter((item): item is string => typeof item === "string"),
      evidence: evidence.filter((item): item is string => typeof item === "string")
    }
  } catch {
    return null
  }
}

function normalizeText(value: string): string {
  return value.trim().replace(/^```json/i, "").replace(/^```/, "").replace(/```$/, "").trim()
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}\n... [truncated ${value.length - maxChars} chars]`
}

function answerQuestionFromSnapshot(
  question: string,
  members: CoordinatorMemberSnapshot[],
  taskHistory: CoordinatorTaskHistorySnapshot[],
  recentEditsByMember: CoordinatorRecentEditsSnapshot[]
): string | null {
  const normalizedQuestion = question.toLowerCase()
  for (const member of members) {
    const name = member.displayName.toLowerCase()
    if (!name || !normalizedQuestion.includes(name)) {
      continue
    }

    const task = member.taskNote ?? "no explicit task note"
    const file = member.activeFile ?? "no active file detected"
    const history = taskHistory.find((entry) => entry.memberId === member.memberId)
    const edits = recentEditsByMember.find((entry) => entry.memberId === member.memberId)
    const recent = history && history.recentTasks.length > 1
      ? ` Recent tasks: ${history.recentTasks.slice(1, 3).map((task) => `"${task.taskNote}"`).join(", ")}.`
      : ""
    const editList = edits && edits.recentEdits.length > 0
      ? ` Recent edits: ${edits.recentEdits.slice(0, 3).join(", ")}.`
      : ""
    return `${member.displayName} is currently ${member.progressState.replace("_", " ")} on "${task}" in ${file}.${recent}${editList}`
  }

  return null
}
