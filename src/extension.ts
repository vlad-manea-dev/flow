import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import * as vscode from "vscode"
import {
  type CoordinatorSummary,
  type DirectMessage,
  type HeuristicInterventionInput,
  type PendingIntervention,
  type ProjectStatusSummary,
  type ResolvedIntervention,
  TeamFlowBackendClient,
  type HeartbeatPayload,
  type ProgressState,
  type SessionMemberStatus,
  type SessionStatusResponse,
  type SessionMembership
} from "./backendClient"

const STATE_KEY = "teamflow.sessionMembership"
const TASK_NOTE_KEY = "teamflow.taskNote"
const MANUAL_STATE_KEY = "teamflow.manualState"
const PAUSED_KEY = "teamflow.paused"
const PANEL_VIEW_TYPE = "teamflow.teamPanel"
const STALE_HEARTBEAT_MS = 2 * 60 * 1000
const MAX_QA_HISTORY = 5

interface CoordinatorQAEntry {
  question: string
  summary: CoordinatorSummary
  askedAt: number
}

export function activate(context: vscode.ExtensionContext): void {
  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50)
  statusBarItem.command = "teamflow.startSession"
  statusBarItem.show()
  context.subscriptions.push(statusBarItem)

  let membership = context.globalState.get<SessionMembership>(STATE_KEY)
  let heartbeatTimer: NodeJS.Timeout | undefined
  let lastInterventionSignature = ""
  let lastInterventionNotificationAt = 0
  let lastHeartbeatSentAt = 0
  let lastSeenInboxId: string | undefined
  let lastInboxNotificationAt = 0
  const qaHistory: CoordinatorQAEntry[] = []
  const recentEdits: Array<{ name: string; at: number }> = []
  const uploadedDocHashes = new Map<string, string>()
  const detectedBackendUrl = detectBackendUrl()

  const clearLocalSessionState = async (): Promise<void> => {
    await context.globalState.update(TASK_NOTE_KEY, undefined)
    await context.globalState.update(MANUAL_STATE_KEY, undefined)
    await context.globalState.update(PAUSED_KEY, undefined)
    qaHistory.length = 0
    recentEdits.length = 0
    uploadedDocHashes.clear()
    lastHeartbeatSentAt = 0
    lastSeenInboxId = undefined
    lastInboxNotificationAt = 0
  }

  const onSaveListener = vscode.workspace.onDidSaveTextDocument((document) => {
    const fileName = path.basename(document.fileName)
    if (!fileName) return
    recentEdits.unshift({ name: fileName, at: Date.now() })
    while (recentEdits.length > 12) {
      recentEdits.pop()
    }
  })
  context.subscriptions.push(onSaveListener)

  const uploadProjectDocsIfNeeded = async (
    currentMembership: SessionMembership
  ): Promise<void> => {
    const client = getBackendClient()
    if (!client.isConfigured) return

    const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
    if (!workspaceFolder) return

    const candidates = ["CLAUDE.md", "PRD.md", "README.md"]
    for (const fileName of candidates) {
      const fullPath = path.join(workspaceFolder, fileName)
      try {
        if (!fs.existsSync(fullPath)) continue
        const content = fs.readFileSync(fullPath, "utf-8")
        if (!content.trim()) continue
        const trimmed = content.length > 60000 ? content.slice(0, 60000) : content
        const hash = crypto.createHash("sha1").update(trimmed).digest("hex")
        if (uploadedDocHashes.get(fileName) === hash) continue
        await client.upsertProjectDoc({
          sessionId: currentMembership.sessionId,
          source: fileName,
          content: trimmed,
          contentHash: hash,
          uploadedByMemberId: currentMembership.memberId
        })
        uploadedDocHashes.set(fileName, hash)
      } catch {
        // ignore individual file errors
      }
    }
  }

  const recentEditNames = (): string[] => {
    const cutoff = Date.now() - 10 * 60 * 1000
    const fresh = recentEdits.filter((entry) => entry.at >= cutoff).map((entry) => entry.name)
    const unique: string[] = []
    for (const name of fresh) {
      if (!unique.includes(name)) {
        unique.push(name)
      }
    }
    return unique.slice(0, 8)
  }

  if (detectedBackendUrl) {
    const config = vscode.workspace.getConfiguration("teamflow")
    const configuredUrl = String(config.get("backendUrl") ?? "").trim()
    if (!configuredUrl) {
      void config.update("backendUrl", detectedBackendUrl, vscode.ConfigurationTarget.Workspace)
    }
  }

  const updateStatusBar = (
    state: "idle" | "connected" | "error",
    options?: {
      message?: string
      blockedCount?: number
      uncertainCount?: number
      interventionCount?: number
    }
  ): void => {
    if (state === "connected" && membership) {
      const blockedCount = options?.blockedCount ?? 0
      const uncertainCount = options?.uncertainCount ?? 0
      const interventionCount = options?.interventionCount ?? 0
      const paused = context.globalState.get<boolean>(PAUSED_KEY) ?? false
      const icon = paused ? "$(debug-pause)" : "$(pulse)"
      const pausedSuffix = paused ? " • paused" : ""
      const blockedSuffix = blockedCount > 0 ? ` • ${blockedCount} blocked` : ""
      const uncertainSuffix = blockedCount === 0 && uncertainCount > 0 ? ` • ${uncertainCount} watch` : ""
      const interventionSuffix = interventionCount > 0 ? ` • ${interventionCount} nudge` : ""
      statusBarItem.text = `${icon} TeamFlow ${membership.joinCode}${pausedSuffix}${blockedSuffix}${uncertainSuffix}${interventionSuffix}`
      statusBarItem.tooltip = `Connected as ${membership.displayName}${paused ? " (sharing paused)" : ""}. Click to open team panel.`
      statusBarItem.command = "teamflow.showTeamPanel"
      return
    }

    if (state === "error") {
      statusBarItem.text = `$(warning) TeamFlow error`
      statusBarItem.tooltip = options?.message ?? "TeamFlow heartbeat failed"
      statusBarItem.command = "teamflow.startSession"
      return
    }

    statusBarItem.text = "$(circle-large-outline) TeamFlow: Not Connected"
    statusBarItem.tooltip = "Run TeamFlow: Start Session or TeamFlow: Join Session"
    statusBarItem.command = "teamflow.startSession"
  }

  const getBackendClient = (): TeamFlowBackendClient => {
    const config = vscode.workspace.getConfiguration("teamflow")
    const configured = String(config.get("backendUrl") ?? "").trim()
    const rawBaseUrl = (configured || detectedBackendUrl || "").replace(/\/$/, "")
    return new TeamFlowBackendClient(rawBaseUrl)
  }

  const getPolicySettings = (): {
    minInterventionConfidence: number
    notificationCooldownMs: number
  } => {
    const config = vscode.workspace.getConfiguration("teamflow")
    const minInterventionConfidence = clamp(Number(config.get("minInterventionConfidence") ?? 0.75), 0, 1)
    const notificationCooldownSeconds = Math.max(30, Number(config.get("notificationCooldownSeconds") ?? 120))
    return {
      minInterventionConfidence,
      notificationCooldownMs: notificationCooldownSeconds * 1000
    }
  }

  const stopHeartbeat = (): void => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const buildHeartbeatPayload = async (
    currentMembership: SessionMembership,
    taskNote: string | undefined
  ): Promise<HeartbeatPayload> => {
    const activeEditor = vscode.window.activeTextEditor
    const activeFile = activeEditor ? path.basename(activeEditor.document.fileName) : null
    const workspaceName = vscode.workspace.workspaceFolders?.[0]?.name ?? null
    const gitBranch = getCurrentGitBranch()
    const diagnosticsCount = countWorkspaceDiagnostics()
    const manualState = context.globalState.get<ProgressState>(MANUAL_STATE_KEY)
    const progressState: ProgressState = manualState ?? mapProgressState(diagnosticsCount)

    const mergedTaskNote = mergeTaskNote(taskNote, activeFile, gitBranch)

    return {
      sessionId: currentMembership.sessionId,
      memberId: currentMembership.memberId,
      displayName: currentMembership.displayName,
      workspaceName,
      activeFile,
      gitBranch,
      taskNote: mergedTaskNote,
      progressState,
      diagnosticsCount,
      recentEdits: recentEditNames(),
      updatedAt: Date.now()
    }
  }

  const runHeartbeat = async (): Promise<void> => {
    if (!membership) {
      return
    }

    const paused = context.globalState.get<boolean>(PAUSED_KEY) ?? false
    if (paused) {
      updateStatusBar("connected")
      return
    }

    try {
      const client = getBackendClient()
      if (!client.isConfigured) {
        updateStatusBar("error", { message: "Set teamflow.backendUrl in settings" })
        return
      }

      const taskNote = context.globalState.get<string>(TASK_NOTE_KEY)
      const payload = await buildHeartbeatPayload(membership, taskNote)
      await client.sendHeartbeat(payload)
      lastHeartbeatSentAt = payload.updatedAt
      void uploadProjectDocsIfNeeded(membership)
      const status = await client.getSessionStatus(membership.sessionId)
      const heuristics = deriveInterventions(status.members, payload.updatedAt)
      const settings = getPolicySettings()
      const filteredInterventions = heuristics.filter(
        (intervention) => intervention.confidence >= settings.minInterventionConfidence
      )
      const synced = await client.syncInterventions(membership.sessionId, filteredInterventions)
      const blockedCount = status.members.filter((member) => member.progressState === "blocked").length
      const uncertainCount = status.members.filter((member) => member.progressState === "uncertain").length
      updateStatusBar("connected", {
        blockedCount,
        uncertainCount,
        interventionCount: synced.pendingInterventions.length
      })
      maybeNotifyInterventions(synced.pendingInterventions, settings.notificationCooldownMs)
      void checkInboxForNotifications(membership, client)
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error"
      updateStatusBar("error", { message })
      void vscode.window.showWarningMessage(`TeamFlow heartbeat failed: ${message}`)
    }
  }

  const checkInboxForNotifications = async (
    currentMembership: SessionMembership,
    client: TeamFlowBackendClient
  ): Promise<void> => {
    try {
      const { messages } = await client.getInbox({
        sessionId: currentMembership.sessionId,
        memberId: currentMembership.memberId
      })
      if (messages.length === 0) return

      const newest = messages[0]
      if (lastSeenInboxId === newest.id) return

      const isFirstFetch = lastSeenInboxId === undefined
      lastSeenInboxId = newest.id
      if (isFirstFetch) return

      if (newest.readAt) return

      const cooldown = 30_000
      if (Date.now() - lastInboxNotificationAt < cooldown) return
      lastInboxNotificationAt = Date.now()

      const action = await vscode.window.showInformationMessage(
        `Message from ${newest.fromDisplayName}: ${newest.body}`,
        "Reply",
        "Open panel"
      )
      if (action === "Open panel") {
        void vscode.commands.executeCommand("teamflow.showTeamPanel")
      } else if (action === "Reply") {
        const reply = await vscode.window.showInputBox({
          prompt: `Reply to ${newest.fromDisplayName}`,
          placeHolder: "Type your reply..."
        })
        if (reply?.trim()) {
          await client.sendDirectMessage({
            sessionId: currentMembership.sessionId,
            fromMemberId: currentMembership.memberId,
            fromDisplayName: currentMembership.displayName,
            toMemberId: newest.fromMemberId,
            body: reply.trim()
          })
          void vscode.window.showInformationMessage(`Reply sent to ${newest.fromDisplayName}`)
        }
      }
    } catch {
      // ignore inbox errors so they don't disrupt heartbeats
    }
  }

  const startHeartbeatLoop = (): void => {
    stopHeartbeat()
    const config = vscode.workspace.getConfiguration("teamflow")
    const intervalSeconds = Number(config.get("heartbeatIntervalSeconds") ?? 45)
    const intervalMs = Math.max(15, intervalSeconds) * 1000

    void runHeartbeat()
    heartbeatTimer = setInterval(() => {
      void runHeartbeat()
    }, intervalMs)
  }

  const requireConfiguredBackend = (): TeamFlowBackendClient | undefined => {
    const client = getBackendClient()
    if (client.isConfigured) {
      return client
    }

    void vscode.window.showErrorMessage(
      "TeamFlow backend URL missing. Set teamflow.backendUrl in Settings."
    )
    return undefined
  }

  const startSessionCommand = vscode.commands.registerCommand("teamflow.startSession", async () => {
    const client = requireConfiguredBackend()
    if (!client) {
      return
    }

    const displayName = await vscode.window.showInputBox({
      prompt: "Enter your display name",
      placeHolder: "Aisling"
    })
    if (!displayName?.trim()) {
      return
    }

    const sessionName = await vscode.window.showInputBox({
      prompt: "Enter a session name (optional)",
      placeHolder: "TeamFlow Hackathon Session"
    })

    const created = await client.startSession({
      displayName: displayName.trim(),
      sessionName: sessionName?.trim() || undefined
    })

    await clearLocalSessionState()
    membership = created
    await context.globalState.update(STATE_KEY, created)
    startHeartbeatLoop()
    updateStatusBar("connected")
    void vscode.commands.executeCommand("teamflow.showTeamPanel")
    void vscode.window.showInformationMessage(
      `TeamFlow session started. Share join code: ${created.joinCode}`
    )
  })

  const joinSessionCommand = vscode.commands.registerCommand("teamflow.joinSession", async () => {
    const client = requireConfiguredBackend()
    if (!client) {
      return
    }

    const displayName = await vscode.window.showInputBox({
      prompt: "Enter your display name",
      placeHolder: "Aisling"
    })
    if (!displayName?.trim()) {
      return
    }

    const joinCode = await vscode.window.showInputBox({
      prompt: "Paste the TeamFlow join code",
      placeHolder: "DUBLIN-4821"
    })
    if (!joinCode?.trim()) {
      return
    }

    const joined = await client.joinSession({
      displayName: displayName.trim(),
      joinCode: joinCode.trim().toUpperCase()
    })

    await clearLocalSessionState()
    membership = joined
    await context.globalState.update(STATE_KEY, joined)
    startHeartbeatLoop()
    updateStatusBar("connected")
    void vscode.commands.executeCommand("teamflow.showTeamPanel")
    void vscode.window.showInformationMessage(`Joined TeamFlow session ${joined.joinCode}`)
  })

  const leaveSessionCommand = vscode.commands.registerCommand("teamflow.leaveSession", async () => {
    membership = undefined
    stopHeartbeat()
    await context.globalState.update(STATE_KEY, undefined)
    await clearLocalSessionState()
    updateStatusBar("idle")
    void vscode.window.showInformationMessage("Left TeamFlow session")
  })

  const markBlockedCommand = vscode.commands.registerCommand("teamflow.markBlocked", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }
    await context.globalState.update(MANUAL_STATE_KEY, "blocked")
    void vscode.window.showInformationMessage("TeamFlow: marked as blocked")
    await runHeartbeat()
  })

  const markUnblockedCommand = vscode.commands.registerCommand("teamflow.markUnblocked", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }
    await context.globalState.update(MANUAL_STATE_KEY, undefined)
    void vscode.window.showInformationMessage("TeamFlow: state override cleared (auto)")
    await runHeartbeat()
  })

  const pauseSharingCommand = vscode.commands.registerCommand("teamflow.pauseSharing", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }
    await context.globalState.update(PAUSED_KEY, true)
    updateStatusBar("connected")
    void vscode.window.showInformationMessage("TeamFlow: sharing paused")
  })

  const resumeSharingCommand = vscode.commands.registerCommand("teamflow.resumeSharing", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }
    await context.globalState.update(PAUSED_KEY, undefined)
    updateStatusBar("connected")
    void vscode.window.showInformationMessage("TeamFlow: sharing resumed")
    await runHeartbeat()
  })

  const copyJoinCodeCommand = vscode.commands.registerCommand("teamflow.copyJoinCode", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }
    await vscode.env.clipboard.writeText(membership.joinCode)
    void vscode.window.showInformationMessage(`Copied join code ${membership.joinCode}`)
  })

  const sendMessageCommand = vscode.commands.registerCommand("teamflow.sendMessage", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }

    const client = requireConfiguredBackend()
    if (!client) return

    try {
      const status = await client.getSessionStatus(membership.sessionId)
      const teammates = status.members.filter((member) => member.memberId !== membership!.memberId)
      if (teammates.length === 0) {
        void vscode.window.showInformationMessage("No teammates to message yet.")
        return
      }

      const picked = await vscode.window.showQuickPick(
        teammates.map((member) => ({
          label: member.displayName,
          description: `${member.progressState} • ${member.activeFile ?? "no active file"}`,
          memberId: member.memberId
        })),
        { placeHolder: "Pick a teammate to message" }
      )
      if (!picked) return

      const body = await vscode.window.showInputBox({
        prompt: `Message ${picked.label}`,
        placeHolder: "Quick check-in, helpful pointer, or status question"
      })
      if (!body?.trim()) return

      await client.sendDirectMessage({
        sessionId: membership.sessionId,
        fromMemberId: membership.memberId,
        fromDisplayName: membership.displayName,
        toMemberId: picked.memberId,
        body: body.trim()
      })
      void vscode.window.showInformationMessage(`Message sent to ${picked.label}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error"
      void vscode.window.showErrorMessage(`Unable to send message: ${message}`)
    }
  })

  const setTaskCommand = vscode.commands.registerCommand("teamflow.setTask", async () => {
    const currentTask = context.globalState.get<string>(TASK_NOTE_KEY) ?? ""
    const nextTask = await vscode.window.showInputBox({
      prompt: "Set your current task note",
      value: currentTask,
      placeHolder: "Implement session join flow"
    })

    if (nextTask === undefined) {
      return
    }

    await context.globalState.update(TASK_NOTE_KEY, nextTask.trim())
    void vscode.window.showInformationMessage("TeamFlow task note updated")
  })

  const showTeamPanelCommand = vscode.commands.registerCommand("teamflow.showTeamPanel", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }
    const currentMembership = membership

    const client = requireConfiguredBackend()
    if (!client) {
      return
    }

    try {
      const status = await client.getSessionStatus(currentMembership.sessionId)
      const heuristics = deriveInterventions(status.members, Date.now())
      const settings = getPolicySettings()
      const filteredInterventions = heuristics.filter(
        (intervention) => intervention.confidence >= settings.minInterventionConfidence
      )
      const synced = await client.syncInterventions(currentMembership.sessionId, filteredInterventions)
      const panel = vscode.window.createWebviewPanel(
        PANEL_VIEW_TYPE,
        `TeamFlow ${currentMembership.joinCode}`,
        vscode.ViewColumn.Beside,
        { enableScripts: true }
      )

      let latestCoordinatorSummary: CoordinatorSummary | undefined
      let latestProjectStatus: ProjectStatusSummary | undefined
      let latestInbox: DirectMessage[] = []
      let projectStatusLoading = false
      let projectStatusLastFetchedAt = 0

      const renderPanel = (
        members: SessionStatusResponse["members"],
        pending: PendingIntervention[],
        resolved: ResolvedIntervention[],
        coordinatorSummary?: CoordinatorSummary
      ) => {
        const taskNote = context.globalState.get<string>(TASK_NOTE_KEY) ?? ""
        const manualState = context.globalState.get<ProgressState>(MANUAL_STATE_KEY) ?? null
        const paused = context.globalState.get<boolean>(PAUSED_KEY) ?? false
        panel.webview.html = buildTeamPanelHtml({
          membership: currentMembership,
          members,
          interventions: pending,
          resolvedInterventions: resolved,
          coordinatorSummary,
          projectStatus: latestProjectStatus,
          projectStatusLoading,
          inbox: latestInbox,
          qaHistory: [...qaHistory].reverse(),
          taskNote,
          manualState,
          paused,
          lastHeartbeatSentAt,
          renderedAt: Date.now()
        })
      }

      const refreshInbox = async (): Promise<void> => {
        try {
          const result = await client.getInbox({
            sessionId: currentMembership.sessionId,
            memberId: currentMembership.memberId
          })
          latestInbox = result.messages
          const unreadIds = latestInbox.filter((message) => !message.readAt).map((message) => message.id)
          if (unreadIds.length > 0) {
            try {
              await client.markMessagesRead({
                sessionId: currentMembership.sessionId,
                memberId: currentMembership.memberId,
                messageIds: unreadIds
              })
              latestInbox = latestInbox.map((message) =>
                unreadIds.includes(message.id) && !message.readAt
                  ? { ...message, readAt: Date.now() }
                  : message
              )
              if (latestInbox[0]) {
                lastSeenInboxId = latestInbox[0].id
              }
            } catch {
              // ignore mark-read errors
            }
          }
        } catch {
          // ignore inbox fetch errors
        }
      }

      const refreshProjectStatus = async (force = false): Promise<void> => {
        const cacheMs = 60_000
        if (!force && Date.now() - projectStatusLastFetchedAt < cacheMs && latestProjectStatus) {
          return
        }
        projectStatusLoading = true
        try {
          await uploadProjectDocsIfNeeded(currentMembership)
          latestProjectStatus = await client.getProjectStatus(currentMembership.sessionId)
          projectStatusLastFetchedAt = Date.now()
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unknown error"
          void vscode.window.showWarningMessage(`Project status fetch failed: ${message}`)
        } finally {
          projectStatusLoading = false
        }
      }

      await refreshInbox()
      void refreshProjectStatus().then(() => {
        renderPanel(status.members, synced.pendingInterventions, status.resolvedInterventions, latestCoordinatorSummary)
      })

      renderPanel(status.members, synced.pendingInterventions, status.resolvedInterventions)

      panel.webview.onDidReceiveMessage(
        async (event: unknown) => {
          const payload = event as {
            type?: string
            interventionId?: string
            decision?: "approved" | "denied"
            question?: string
            toMemberId?: string
            body?: string
          }

          if (payload.type === "refreshPanel") {
            try {
              const latest = await client.getSessionStatus(currentMembership.sessionId)
              await refreshInbox()
              void refreshProjectStatus().then(() => {
                renderPanel(
                  latest.members,
                  latest.pendingInterventions,
                  latest.resolvedInterventions,
                  latestCoordinatorSummary
                )
              })
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown error"
              void vscode.window.showErrorMessage(`Unable to refresh TeamFlow panel: ${message}`)
            }
            return
          }

          if (payload.type === "refreshProjectStatus") {
            await refreshProjectStatus(true)
            try {
              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch {
              // ignore
            }
            return
          }

          if (payload.type === "sendMessage" && payload.toMemberId && payload.body?.trim()) {
            try {
              await client.sendDirectMessage({
                sessionId: currentMembership.sessionId,
                fromMemberId: currentMembership.memberId,
                fromDisplayName: currentMembership.displayName,
                toMemberId: payload.toMemberId,
                body: payload.body.trim()
              })
              void vscode.window.showInformationMessage("Message sent")
              await refreshInbox()
              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown error"
              void vscode.window.showErrorMessage(`Unable to send message: ${message}`)
            }
            return
          }

          if (payload.type === "copyJoinCode") {
            await vscode.env.clipboard.writeText(currentMembership.joinCode)
            void vscode.window.showInformationMessage(`Copied join code ${currentMembership.joinCode}`)
            return
          }

          if (payload.type === "leaveSession") {
            await vscode.commands.executeCommand("teamflow.leaveSession")
            panel.dispose()
            return
          }

          if (payload.type === "openSetTask") {
            await vscode.commands.executeCommand("teamflow.setTask")
            try {
              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch {
              // ignore, next refresh covers it
            }
            return
          }

          if (payload.type === "markBlocked") {
            await vscode.commands.executeCommand("teamflow.markBlocked")
            try {
              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch {
              // ignore
            }
            return
          }

          if (payload.type === "markUnblocked") {
            await vscode.commands.executeCommand("teamflow.markUnblocked")
            try {
              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch {
              // ignore
            }
            return
          }

          if (payload.type === "togglePause") {
            const paused = context.globalState.get<boolean>(PAUSED_KEY) ?? false
            const command = paused ? "teamflow.resumeSharing" : "teamflow.pauseSharing"
            await vscode.commands.executeCommand(command)
            try {
              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch {
              // ignore
            }
            return
          }

          if (payload.type === "askCoordinator") {
            const question = payload.question?.trim() || "Who needs help now and what should we do next?"
            try {
              latestCoordinatorSummary = await client.getCoordinatorSummary({
                sessionId: currentMembership.sessionId,
                question
              })

              qaHistory.push({
                question,
                summary: latestCoordinatorSummary,
                askedAt: Date.now()
              })
              while (qaHistory.length > MAX_QA_HISTORY) {
                qaHistory.shift()
              }

              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown error"
              void vscode.window.showErrorMessage(`Unable to run coordinator summary: ${message}`)
            }
            return
          }

          if (payload.type === "decideIntervention" && payload.interventionId && payload.decision) {
            try {
              await client.decideIntervention({
                sessionId: currentMembership.sessionId,
                interventionId: payload.interventionId,
                decidedByMemberId: currentMembership.memberId,
                decision: payload.decision
              })

              const latest = await client.getSessionStatus(currentMembership.sessionId)
              renderPanel(
                latest.members,
                latest.pendingInterventions,
                latest.resolvedInterventions,
                latestCoordinatorSummary
              )
              void vscode.window.showInformationMessage(
                `Intervention ${payload.decision === "approved" ? "approved" : "denied"}`
              )
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown error"
              void vscode.window.showErrorMessage(`Unable to record decision: ${message}`)
            }
          }
        },
        undefined,
        context.subscriptions
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error"
      void vscode.window.showErrorMessage(`Unable to load TeamFlow panel: ${message}`)
    }
  })

  const askCoordinatorCommand = vscode.commands.registerCommand("teamflow.askCoordinator", async () => {
    if (!membership) {
      void vscode.window.showInformationMessage("Join a TeamFlow session first")
      return
    }

    const client = requireConfiguredBackend()
    if (!client) {
      return
    }

    const question = await vscode.window.showInputBox({
      prompt: "Ask TeamFlow Coordinator",
      placeHolder: "Who needs help right now and what should we do next?"
    })

    if (question === undefined) {
      return
    }

    try {
      const summary = await client.getCoordinatorSummary({
        sessionId: membership.sessionId,
        question: question.trim() || undefined
      })

      const panel = vscode.window.createWebviewPanel(
        "teamflow.coordinator",
        "TeamFlow Coordinator",
        vscode.ViewColumn.Beside,
        { enableScripts: false }
      )

      panel.webview.html = buildCoordinatorSummaryHtml(summary)
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error"
      void vscode.window.showErrorMessage(`TeamFlow coordinator failed: ${message}`)
    }
  })

  context.subscriptions.push(
    startSessionCommand,
    joinSessionCommand,
    leaveSessionCommand,
    setTaskCommand,
    showTeamPanelCommand,
    askCoordinatorCommand,
    markBlockedCommand,
    markUnblockedCommand,
    pauseSharingCommand,
    resumeSharingCommand,
    copyJoinCodeCommand,
    sendMessageCommand
  )
  context.subscriptions.push({
    dispose: () => {
      stopHeartbeat()
    }
  })

  if (membership) {
    startHeartbeatLoop()
    updateStatusBar("connected")
  } else {
    updateStatusBar("idle")
  }

  function maybeNotifyInterventions(interventions: PendingIntervention[], cooldownMs: number): void {
    if (interventions.length === 0) {
      lastInterventionSignature = ""
      return
    }

    const signature = interventions
      .map((intervention) => `${intervention.kind}:${intervention.memberId}:${intervention.message}`)
      .join("|")

    if (signature === lastInterventionSignature) {
      if (Date.now() - lastInterventionNotificationAt < cooldownMs) {
        return
      }
    } else if (Date.now() - lastInterventionNotificationAt < Math.min(20_000, cooldownMs)) {
      return
    }

    lastInterventionSignature = signature
    lastInterventionNotificationAt = Date.now()
    const top = interventions[0]
    const policyLabel = top.actionPolicy === "manual_only" ? "manual-only" : "auto-suggest"
    void vscode.window.showWarningMessage(
      `TeamFlow (${policyLabel}, ${(top.confidence * 100).toFixed(0)}%): ${top.message}`
    )
  }
}

export function deactivate(): void {}

function countWorkspaceDiagnostics(): number {
  return vscode.languages.getDiagnostics().reduce((acc, [, diagnostics]) => {
    const errorsInDoc = diagnostics.filter((d) => d.severity === vscode.DiagnosticSeverity.Error).length
    return acc + errorsInDoc
  }, 0)
}

function mapProgressState(errorCount: number): ProgressState {
  if (errorCount >= 20) {
    return "blocked"
  }
  if (errorCount >= 8) {
    return "uncertain"
  }
  return "on_track"
}

function getCurrentGitBranch(): string | null {
  const gitExtension = vscode.extensions.getExtension("vscode.git")
  if (!gitExtension) {
    return null
  }

  const gitApi = (gitExtension.exports as {
    getAPI: (version: number) => {
      repositories: Array<{
        state: {
          HEAD?: {
            name?: string
          }
        }
      }>
    }
  }).getAPI(1)

  const currentRepository = gitApi.repositories[0]
  return currentRepository?.state.HEAD?.name ?? null
}

function deriveInterventions(members: SessionMemberStatus[], nowMs: number): HeuristicInterventionInput[] {
  const interventions: HeuristicInterventionInput[] = []

  for (const member of members) {
    if (member.progressState === "blocked") {
      interventions.push({
        kind: "blocked_member",
        signature: `blocked:${member.memberId}`,
        memberId: member.memberId,
        displayName: member.displayName,
        severity: "high",
        confidence: 0.95,
        actionPolicy: "manual_only",
        message: `${member.displayName} is marked blocked${member.taskNote ? ` on "${member.taskNote}"` : ""}`
      })
    }

    if (member.lastHeartbeatAt && nowMs - member.lastHeartbeatAt > STALE_HEARTBEAT_MS) {
      interventions.push({
        kind: "stale_member",
        signature: `stale:${member.memberId}`,
        memberId: member.memberId,
        displayName: member.displayName,
        severity: "medium",
        confidence: 0.78,
        actionPolicy: "auto_suggest",
        message: `${member.displayName} has not sent a heartbeat for more than 2 minutes`
      })
    }

    if (member.diagnosticsCount >= 20 && member.progressState !== "blocked") {
      interventions.push({
        kind: "high_error_member",
        signature: `high_error:${member.memberId}`,
        memberId: member.memberId,
        displayName: member.displayName,
        severity: "medium",
        confidence: 0.82,
        actionPolicy: "auto_suggest",
        message: `${member.displayName} has high diagnostics (${member.diagnosticsCount}) and may need support`
      })
    }
  }

  const overlapMessages = buildTaskOverlapMessages(members)
  for (const overlap of overlapMessages) {
    interventions.push({
      kind: "duplicate_work",
      signature: `duplicate:${overlap.members.join(":")}:${overlap.normalizedTask}`,
      memberId: overlap.members[0],
      displayName: overlap.memberNames.join(", "),
      severity: "medium",
      confidence: 0.8,
      actionPolicy: "manual_only",
      message: `${overlap.memberNames.join(" and ")} appear to be working on overlapping task "${overlap.originalTask}".`
    })
  }

  const severityRank: Record<HeuristicInterventionInput["severity"], number> = {
    high: 3,
    medium: 2,
    low: 1
  }

  interventions.sort((a, b) => severityRank[b.severity] - severityRank[a.severity])
  return interventions
}

interface TeamPanelViewModel {
  membership: SessionMembership
  members: SessionStatusResponse["members"]
  interventions: PendingIntervention[]
  resolvedInterventions: ResolvedIntervention[]
  coordinatorSummary?: CoordinatorSummary
  projectStatus?: ProjectStatusSummary
  projectStatusLoading: boolean
  inbox: DirectMessage[]
  qaHistory: CoordinatorQAEntry[]
  taskNote: string
  manualState: ProgressState | null
  paused: boolean
  lastHeartbeatSentAt: number
  renderedAt: number
}

function buildTeamPanelHtml(view: TeamPanelViewModel): string {
  const {
    membership,
    members,
    interventions,
    resolvedInterventions,
    coordinatorSummary,
    projectStatus,
    projectStatusLoading,
    inbox,
    qaHistory,
    taskNote,
    manualState,
    paused,
    lastHeartbeatSentAt,
    renderedAt
  } = view

  const me = members.find((member) => member.memberId === membership.memberId)
  const myState: ProgressState = manualState ?? me?.progressState ?? "on_track"
  const teammates = members.filter((member) => member.memberId !== membership.memberId)
  const blockedCount = members.filter((member) => member.progressState === "blocked").length
  const uncertainCount = members.filter((member) => member.progressState === "uncertain").length
  const onTrackCount = members.filter((member) => member.progressState === "on_track").length
  const teamHealthScore = computeTeamHealthScore(members, interventions)
  const teamHealthLabel = healthLabelFromScore(teamHealthScore)

  const memberCards = members.length === 0
    ? `<div class="empty">No members yet. Share the join code above.</div>`
    : members
        .map((member) => renderMemberCard(member, member.memberId === membership.memberId, renderedAt))
        .join("")

  const messagesCard = renderMessagesCard(membership, teammates, inbox, renderedAt)

  const interventionCards = interventions.length === 0
    ? `<div class="empty">No interventions. Team currently looks healthy.</div>`
    : interventions
        .map((item) => renderInterventionCard(item))
        .join("")

  const resolvedCards = resolvedInterventions.length === 0
    ? `<div class="empty">No intervention history yet.</div>`
    : resolvedInterventions
        .slice(0, 8)
        .map((item) => renderResolvedCard(item))
        .join("")

  const coordinatorBlock = renderCoordinatorBlock(coordinatorSummary)
  const qaHistoryBlock = renderQaHistoryBlock(qaHistory)

  const teammateLabel = teammates.length === 1 ? "teammate" : "teammates"
  const teamSummary = `${teammates.length} ${teammateLabel} • ${blockedCount} blocked • ${uncertainCount} watch • ${onTrackCount} on track`

  const pauseButtonLabel = paused ? "Resume sharing" : "Pause sharing"
  const pausedBadge = paused
    ? `<span class="badge badge-amber" title="Heartbeats are not being sent">Paused</span>`
    : ""

  const lastHeartbeatLine = lastHeartbeatSentAt
    ? `Last heartbeat sent ${timeAgo(lastHeartbeatSentAt, renderedAt)}`
    : "No heartbeat sent yet"

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>${PANEL_CSS}</style>
</head>
<body>
  <header class="header">
    <div class="header-row">
      <div class="header-left">
        <div class="title-row">
          <span class="title">TeamFlow</span>
          <button id="copy-join-code" class="join-code" title="Copy join code">
            ${escapeHtml(membership.joinCode)} <span class="copy-icon">⧉</span>
          </button>
          ${pausedBadge}
        </div>
        <div class="subtitle">
          Connected as <strong>${escapeHtml(membership.displayName)}</strong> • ${escapeHtml(teamSummary)}
        </div>
      </div>
      <div class="header-actions">
        <button id="refresh" class="ghost" title="Refresh now">Refresh</button>
        <button id="toggle-pause" class="ghost">${escapeHtml(pauseButtonLabel)}</button>
        <button id="leave-session" class="danger" title="Leave the session">Leave</button>
      </div>
    </div>
    <div class="health-bar" data-health="${escapeHtml(teamHealthLabel)}">
      <div class="health-fill" style="width: ${teamHealthScore}%"></div>
      <div class="health-meta">
        <span class="badge ${healthBadgeClass(teamHealthLabel)}">${escapeHtml(teamHealthLabel.toUpperCase())}</span>
        <span class="health-score">${teamHealthScore}/100</span>
        <span class="health-updated">Updated ${timeAgo(renderedAt, renderedAt)} • ${escapeHtml(lastHeartbeatLine)}</span>
      </div>
    </div>
  </header>

  ${renderProjectStatusCard(projectStatus, projectStatusLoading)}

  <section class="card you-card" aria-label="Your status">
    <div class="card-header">
      <h3>Your status</h3>
      <span class="pill ${pillClass(myState)}">${escapeHtml(progressLabel(myState))}</span>
      ${manualState ? `<span class="badge badge-info" title="Manual override active">override</span>` : ""}
    </div>
    <div class="task-line">
      <span class="task-label">Task:</span>
      <span class="task-value">${escapeHtml(taskNote || "No task set — auto context will be used")}</span>
    </div>
    <div class="quick-actions">
      <button id="set-task" class="primary">Set task</button>
      <button id="mark-blocked" class="warn">I'm blocked</button>
      <button id="mark-unblocked" class="ghost">I'm unblocked</button>
    </div>
  </section>

  <section class="card" aria-label="Team members">
    <div class="card-header">
      <h3>Team (${members.length})</h3>
      <div class="filter-group">
        <label for="member-filter">Filter:</label>
        <select id="member-filter">
          <option value="all">All</option>
          <option value="blocked">Blocked</option>
          <option value="uncertain">Uncertain</option>
          <option value="on_track">On track</option>
        </select>
      </div>
    </div>
    <div id="members-list" class="members-list">${memberCards}</div>
  </section>

  ${messagesCard}

  <section class="card" aria-label="Pending approvals">
    <div class="card-header">
      <h3>Pending approvals (${interventions.length})</h3>
      <div class="filter-group">
        <label for="intervention-filter">Filter:</label>
        <select id="intervention-filter">
          <option value="all">All</option>
          <option value="blocked_member">Blocked</option>
          <option value="stale_member">Stale</option>
          <option value="high_error_member">High error</option>
          <option value="duplicate_work">Overlap</option>
        </select>
      </div>
    </div>
    <div id="pending-interventions" class="cards-list">${interventionCards}</div>
  </section>

  <section class="card coordinator-card" aria-label="Coordinator">
    <div class="card-header">
      <h3>Coordinator</h3>
      ${coordinatorSummary ? `<span class="badge ${coordinatorSummary.source === "llm" ? "badge-info" : "badge-muted"}">${escapeHtml(coordinatorSummary.source.toUpperCase())}</span>` : ""}
    </div>
    ${coordinatorBlock}
    <div class="ask-row">
      <input id="coordinator-question" type="text" placeholder="Ask: what is ${escapeHtml(teammates[0]?.displayName ?? "your teammate")} working on right now?" />
      <button id="ask-coordinator" class="primary">Ask</button>
    </div>
    ${qaHistoryBlock}
  </section>

  <section class="card" aria-label="Intervention history">
    <div class="card-header">
      <h3>Recent decisions</h3>
    </div>
    <div class="cards-list">${resolvedCards}</div>
  </section>

  <script>${PANEL_JS}</script>
</body>
</html>`
}

function renderMemberCard(
  member: SessionMemberStatus,
  isSelf: boolean,
  nowMs: number
): string {
  const activeFile = member.activeFile ?? "—"
  const task = member.taskNote ?? "No task note"
  const heartbeat = member.lastHeartbeatAt ? timeAgo(member.lastHeartbeatAt, nowMs) : "never"
  const stale = member.lastHeartbeatAt && nowMs - member.lastHeartbeatAt > STALE_HEARTBEAT_MS
  const errorPill = member.diagnosticsCount > 0
    ? `<span class="meta-pill ${member.diagnosticsCount >= 8 ? "meta-pill-warn" : ""}">${member.diagnosticsCount} errors</span>`
    : ""
  const stalePill = stale ? `<span class="meta-pill meta-pill-warn">stale</span>` : ""
  const messageButton = isSelf
    ? ""
    : `<button class="ghost member-msg-btn" data-message-to="${escapeHtml(member.memberId)}" data-message-name="${escapeHtml(member.displayName)}">Message</button>`
  return `<div class="member-card" data-progress="${escapeHtml(member.progressState)}">
    <div class="member-top">
      <span class="pill ${pillClass(member.progressState)}">${escapeHtml(progressLabel(member.progressState))}</span>
      <span class="member-name">${escapeHtml(member.displayName)}${isSelf ? ' <span class="self-tag">(you)</span>' : ""}</span>
      <span class="heartbeat" title="Last heartbeat">${escapeHtml(heartbeat)}</span>
    </div>
    <div class="member-task">${escapeHtml(task)}</div>
    <div class="member-meta">
      <span class="meta-pill meta-pill-muted">${escapeHtml(activeFile)}</span>
      ${errorPill}
      ${stalePill}
    </div>
    ${messageButton ? `<div class="member-actions">${messageButton}</div>` : ""}
  </div>`
}

function renderProjectStatusCard(
  projectStatus: ProjectStatusSummary | undefined,
  loading: boolean
): string {
  if (!projectStatus) {
    return `<section class="card project-status-card" aria-label="Project status">
      <div class="card-header">
        <h3>Project status</h3>
        <button id="refresh-project-status" class="ghost" title="Re-run project status">${loading ? "Analyzing..." : "Refresh"}</button>
      </div>
      <div class="empty">${loading ? "Analyzing project against PRD/CLAUDE.md..." : "No project status yet. The agent reads CLAUDE.md / PRD.md / README.md from your workspace to estimate progress."}</div>
    </section>`
  }

  const sourceBadge = projectStatus.source === "llm"
    ? `<span class="badge badge-info">LLM</span>`
    : `<span class="badge badge-muted">HEURISTIC</span>`

  const risks = projectStatus.risks.length === 0
    ? ""
    : `<div class="ps-section"><div class="ps-label">Risks</div><ul class="rec-list small">${projectStatus.risks.map((risk) => `<li>${escapeHtml(risk)}</li>`).join("")}</ul></div>`

  const evidence = projectStatus.evidence.length === 0
    ? ""
    : `<div class="ps-section"><div class="ps-label">Evidence</div><ul class="rec-list small">${projectStatus.evidence.slice(0, 4).map((entry) => `<li>${escapeHtml(entry)}</li>`).join("")}</ul></div>`

  return `<section class="card project-status-card" aria-label="Project status">
    <div class="card-header">
      <h3>Project status</h3>
      <div class="ps-header-right">
        ${sourceBadge}
        <button id="refresh-project-status" class="ghost" title="Re-run project status">${loading ? "Analyzing..." : "Refresh"}</button>
      </div>
    </div>
    <div class="ps-progress">
      <div class="ps-progress-bar"><div class="ps-progress-fill" style="width: ${projectStatus.percentComplete}%"></div></div>
      <div class="ps-progress-meta">
        <span class="ps-percent">${projectStatus.percentComplete}%</span>
        <span class="ps-phase">Phase: <strong>${escapeHtml(projectStatus.currentPhase)}</strong></span>
      </div>
    </div>
    <p class="ps-summary">${escapeHtml(projectStatus.summary)}</p>
    <div class="ps-section"><div class="ps-label">Next milestone</div><div class="ps-next">${escapeHtml(projectStatus.nextMilestone)}</div></div>
    ${risks}
    ${evidence}
  </section>`
}

function renderMessagesCard(
  membership: SessionMembership,
  teammates: SessionMemberStatus[],
  inbox: DirectMessage[],
  nowMs: number
): string {
  const messageOptions = teammates.length === 0
    ? `<option value="">No teammates yet</option>`
    : teammates
        .map((member) => `<option value="${escapeHtml(member.memberId)}">${escapeHtml(member.displayName)}</option>`)
        .join("")

  const inboxList = inbox.length === 0
    ? `<div class="empty">No messages yet.</div>`
    : inbox
        .slice(0, 8)
        .map((message) => {
          const direction = message.fromMemberId === membership.memberId ? "outgoing" : "incoming"
          const label = direction === "incoming"
            ? `${message.fromDisplayName}`
            : `You → ${message.toMemberId === membership.memberId ? "you" : (teammates.find((t) => t.memberId === message.toMemberId)?.displayName ?? "teammate")}`
          return `<div class="message-row message-${direction}">
            <div class="message-meta">
              <span class="message-from">${escapeHtml(label)}</span>
              <span class="message-time">${escapeHtml(timeAgo(message.createdAt, nowMs))}</span>
            </div>
            <div class="message-body">${escapeHtml(message.body)}</div>
          </div>`
        })
        .join("")

  return `<section class="card messages-card" aria-label="Messages">
    <div class="card-header">
      <h3>Messages</h3>
    </div>
    <div class="message-compose">
      <select id="message-recipient" ${teammates.length === 0 ? "disabled" : ""}>${messageOptions}</select>
      <input id="message-body" type="text" placeholder="Quick check-in or status nudge" ${teammates.length === 0 ? "disabled" : ""} />
      <button id="message-send" class="primary" ${teammates.length === 0 ? "disabled" : ""}>Send</button>
    </div>
    <div class="messages-list">${inboxList}</div>
  </section>`
}

function renderInterventionCard(item: PendingIntervention): string {
  const confidencePct = Math.round(item.confidence * 100)
  return `<div class="intervention-card severity-${escapeHtml(item.severity)}" data-kind="${escapeHtml(item.kind)}">
    <div class="intervention-top">
      <span class="pill ${severityPillClass(item.severity)}">${escapeHtml(item.severity.toUpperCase())}</span>
      <span class="intervention-kind">${escapeHtml(formatKindLabel(item.kind))}</span>
      <span class="badge badge-muted" title="Action policy">${escapeHtml(item.actionPolicy.replace("_", " "))}</span>
    </div>
    <div class="intervention-message">${escapeHtml(item.message)}</div>
    <div class="confidence-row">
      <div class="confidence-bar"><div class="confidence-fill" style="width: ${confidencePct}%"></div></div>
      <span class="confidence-label">${confidencePct}% confident</span>
    </div>
    <div class="intervention-actions">
      <button class="primary" data-id="${escapeHtml(item.id)}" data-decision="approved">Approve</button>
      <button class="ghost" data-id="${escapeHtml(item.id)}" data-decision="denied">Deny</button>
    </div>
  </div>`
}

function renderResolvedCard(item: ResolvedIntervention): string {
  const confidencePct = Math.round(item.confidence * 100)
  return `<div class="resolved-card resolved-${escapeHtml(item.status)}">
    <div class="resolved-top">
      <span class="badge ${item.status === "approved" ? "badge-good" : "badge-muted"}">${escapeHtml(item.status.toUpperCase())}</span>
      <span class="resolved-kind">${escapeHtml(formatKindLabel(item.kind))}</span>
      <span class="resolved-confidence">${confidencePct}%</span>
    </div>
    <div class="resolved-message">${escapeHtml(item.message)}</div>
  </div>`
}

function renderCoordinatorBlock(summary: CoordinatorSummary | undefined): string {
  if (!summary) {
    return `<div class="empty">No coordinator answer yet. Ask a question below to get a team-aware response.</div>`
  }

  const recs = summary.recommendations.length === 0
    ? ""
    : `<ul class="rec-list">${summary.recommendations.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>`

  return `<div class="coordinator-body">
    <div class="coordinator-meta">
      <span class="badge ${healthBadgeClass(summary.teamHealth)}">Team ${escapeHtml(summary.teamHealth)}</span>
    </div>
    <p class="coordinator-insight">${escapeHtml(summary.insight)}</p>
    ${recs}
  </div>`
}

function renderQaHistoryBlock(history: CoordinatorQAEntry[]): string {
  if (history.length === 0) {
    return ""
  }
  const items = history
    .map((entry) => {
      const recs = entry.summary.recommendations.length === 0
        ? ""
        : `<ul class="rec-list small">${entry.summary.recommendations.map((rec) => `<li>${escapeHtml(rec)}</li>`).join("")}</ul>`
      return `<div class="qa-entry">
        <div class="qa-question"><span class="qa-prefix">Q</span> ${escapeHtml(entry.question)}</div>
        <div class="qa-answer"><span class="qa-prefix">A</span> ${escapeHtml(entry.summary.insight)}</div>
        ${recs}
      </div>`
    })
    .join("")

  return `<details class="qa-history">
    <summary>Conversation history (${history.length})</summary>
    <div class="qa-list">${items}</div>
  </details>`
}

function pillClass(state: ProgressState): string {
  if (state === "blocked") return "pill-red"
  if (state === "uncertain") return "pill-amber"
  return "pill-green"
}

function severityPillClass(severity: "low" | "medium" | "high"): string {
  if (severity === "high") return "pill-red"
  if (severity === "medium") return "pill-amber"
  return "pill-blue"
}

function progressLabel(state: ProgressState): string {
  if (state === "blocked") return "Blocked"
  if (state === "uncertain") return "Uncertain"
  return "On track"
}

function formatKindLabel(kind: string): string {
  return kind.replace(/_/g, " ")
}

function healthBadgeClass(label: "healthy" | "warning" | "critical"): string {
  if (label === "critical") return "badge-bad"
  if (label === "warning") return "badge-warn"
  return "badge-good"
}

function computeTeamHealthScore(
  members: SessionMemberStatus[],
  interventions: PendingIntervention[]
): number {
  if (members.length === 0) {
    return 100
  }
  let score = 100
  for (const member of members) {
    if (member.progressState === "blocked") {
      score -= 25
    } else if (member.progressState === "uncertain") {
      score -= 10
    }
    if (member.diagnosticsCount >= 20) {
      score -= 10
    } else if (member.diagnosticsCount >= 8) {
      score -= 5
    }
  }
  for (const intervention of interventions) {
    if (intervention.severity === "high") {
      score -= 10
    } else if (intervention.severity === "medium") {
      score -= 5
    }
  }
  return Math.max(0, Math.min(100, score))
}

function healthLabelFromScore(score: number): "healthy" | "warning" | "critical" {
  if (score >= 75) return "healthy"
  if (score >= 50) return "warning"
  return "critical"
}

function timeAgo(timestampMs: number, nowMs: number): string {
  const diff = Math.max(0, nowMs - timestampMs)
  const seconds = Math.floor(diff / 1000)
  if (seconds < 5) return "just now"
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  return `${days}d ago`
}

const PANEL_CSS = `
  :root {
    color-scheme: light dark;
  }
  body {
    font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    padding: 16px;
    margin: 0;
    line-height: 1.45;
    font-size: 13px;
  }
  h2, h3 { margin: 0; font-weight: 600; }
  h3 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.85; }
  .header { margin-bottom: 16px; }
  .header-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .title { font-size: 18px; font-weight: 700; letter-spacing: 0.02em; }
  .join-code {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 13px;
    background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.12));
    color: var(--vscode-foreground);
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.3));
    padding: 4px 10px;
    border-radius: 6px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .join-code:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,0.2)); }
  .copy-icon { opacity: 0.65; font-size: 12px; }
  .subtitle { margin-top: 6px; font-size: 12px; opacity: 0.85; }
  .header-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  button {
    font-family: inherit;
    font-size: 12px;
    border: none;
    border-radius: 4px;
    padding: 5px 10px;
    cursor: pointer;
  }
  button.primary {
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
  }
  button.primary:hover { background: var(--vscode-button-hoverBackground); }
  button.ghost {
    background: transparent;
    color: var(--vscode-foreground);
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.3));
  }
  button.ghost:hover { background: var(--vscode-list-hoverBackground, rgba(127,127,127,0.15)); }
  button.warn {
    background: var(--vscode-statusBarItem-warningBackground, #b07415);
    color: var(--vscode-statusBarItem-warningForeground, #fff);
  }
  button.warn:hover { filter: brightness(1.08); }
  button.danger {
    background: transparent;
    color: var(--vscode-errorForeground, #f48771);
    border: 1px solid var(--vscode-errorForeground, #f48771);
  }
  button.danger:hover { background: rgba(244, 135, 113, 0.1); }
  .health-bar {
    margin-top: 14px;
    background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.12));
    border-radius: 6px;
    padding: 10px 12px;
    position: relative;
    overflow: hidden;
  }
  .health-fill {
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, rgba(46,160,67,0.18), rgba(46,160,67,0.04));
    z-index: 0;
  }
  .health-bar[data-health="warning"] .health-fill {
    background: linear-gradient(90deg, rgba(208,135,0,0.22), rgba(208,135,0,0.04));
  }
  .health-bar[data-health="critical"] .health-fill {
    background: linear-gradient(90deg, rgba(229,62,62,0.25), rgba(229,62,62,0.04));
  }
  .health-meta { position: relative; z-index: 1; display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .health-score { font-weight: 600; font-size: 13px; }
  .health-updated { opacity: 0.7; font-size: 11px; }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
  }
  .badge-good { background: rgba(46,160,67,0.18); color: #2ea043; }
  .badge-warn { background: rgba(208,135,0,0.18); color: #d08700; }
  .badge-bad  { background: rgba(229,62,62,0.18); color: #e53e3e; }
  .badge-info { background: rgba(56,139,253,0.18); color: #58a6ff; }
  .badge-muted{ background: rgba(127,127,127,0.18); color: var(--vscode-descriptionForeground, #888); }
  .badge-amber{ background: rgba(208,135,0,0.18); color: #d08700; }
  .pill {
    display: inline-block;
    padding: 2px 10px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .pill-green { background: rgba(46,160,67,0.18); color: #2ea043; }
  .pill-amber { background: rgba(208,135,0,0.20); color: #d08700; }
  .pill-red   { background: rgba(229,62,62,0.20); color: #e53e3e; }
  .pill-blue  { background: rgba(56,139,253,0.20); color: #58a6ff; }
  .card {
    margin-top: 14px;
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25));
    border-radius: 8px;
    padding: 12px 14px;
    background: var(--vscode-editorWidget-background, transparent);
  }
  .card-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; }
  .filter-group { display: flex; align-items: center; gap: 6px; font-size: 11px; opacity: 0.85; }
  select, input[type="text"] {
    background: var(--vscode-input-background, rgba(127,127,127,0.12));
    color: var(--vscode-input-foreground, var(--vscode-foreground));
    border: 1px solid var(--vscode-input-border, rgba(127,127,127,0.3));
    border-radius: 4px;
    padding: 4px 8px;
    font-family: inherit;
    font-size: 12px;
  }
  input[type="text"] { flex: 1; min-width: 0; }
  .you-card .card-header { gap: 10px; }
  .task-line { font-size: 12px; margin: 4px 0 10px; opacity: 0.95; }
  .task-label { opacity: 0.7; margin-right: 6px; }
  .quick-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .members-list { display: flex; flex-direction: column; gap: 8px; }
  .member-card {
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.2));
    border-radius: 6px;
    padding: 10px 12px;
    background: var(--vscode-list-inactiveSelectionBackground, rgba(127,127,127,0.06));
  }
  .member-top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .member-name { font-weight: 600; }
  .self-tag { opacity: 0.6; font-weight: 400; font-size: 11px; }
  .heartbeat { margin-left: auto; font-size: 11px; opacity: 0.7; }
  .member-task { margin-top: 6px; font-size: 12px; opacity: 0.95; }
  .member-meta { margin-top: 6px; display: flex; gap: 6px; flex-wrap: wrap; }
  .meta-pill {
    background: rgba(127,127,127,0.18);
    color: var(--vscode-descriptionForeground, #888);
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-family: var(--vscode-editor-font-family, monospace);
  }
  .meta-pill-warn { background: rgba(208,135,0,0.20); color: #d08700; }
  .meta-pill-muted { background: rgba(127,127,127,0.14); }
  .cards-list { display: flex; flex-direction: column; gap: 8px; }
  .intervention-card {
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25));
    border-left-width: 4px;
    border-radius: 6px;
    padding: 10px 12px;
    background: var(--vscode-editorWidget-background, transparent);
  }
  .intervention-card.severity-high { border-left-color: #e53e3e; }
  .intervention-card.severity-medium { border-left-color: #d08700; }
  .intervention-card.severity-low { border-left-color: #58a6ff; }
  .intervention-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .intervention-kind { font-size: 12px; opacity: 0.85; text-transform: capitalize; }
  .intervention-message { margin: 8px 0; font-size: 13px; }
  .confidence-row { display: flex; align-items: center; gap: 10px; font-size: 11px; opacity: 0.85; margin-bottom: 8px; }
  .confidence-bar { flex: 1; height: 6px; background: rgba(127,127,127,0.18); border-radius: 999px; overflow: hidden; }
  .confidence-fill { height: 100%; background: #58a6ff; }
  .intervention-actions { display: flex; gap: 6px; }
  .resolved-card {
    border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.2));
    border-radius: 6px;
    padding: 8px 10px;
    background: var(--vscode-list-inactiveSelectionBackground, rgba(127,127,127,0.06));
  }
  .resolved-top { display: flex; align-items: center; gap: 8px; font-size: 11px; }
  .resolved-kind { text-transform: capitalize; opacity: 0.8; }
  .resolved-confidence { margin-left: auto; opacity: 0.7; }
  .resolved-message { margin-top: 4px; font-size: 12px; }
  .coordinator-card { background: var(--vscode-editorWidget-background, transparent); }
  .coordinator-body { margin-bottom: 10px; }
  .coordinator-meta { margin-bottom: 6px; }
  .coordinator-insight { margin: 0 0 8px; font-size: 13px; }
  .rec-list { margin: 4px 0 0; padding-left: 20px; }
  .rec-list li { margin-bottom: 4px; }
  .rec-list.small { font-size: 12px; }
  .ask-row { display: flex; gap: 6px; align-items: center; margin-top: 6px; }
  .qa-history { margin-top: 10px; }
  .qa-history summary { cursor: pointer; font-size: 12px; opacity: 0.85; }
  .qa-list { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
  .qa-entry { padding: 8px 10px; border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.2)); border-radius: 6px; }
  .qa-question { font-size: 12px; margin-bottom: 4px; }
  .qa-answer { font-size: 12px; opacity: 0.95; }
  .qa-prefix { display: inline-block; width: 14px; height: 14px; line-height: 14px; text-align: center; font-weight: 700; font-size: 10px; border-radius: 999px; margin-right: 6px; background: rgba(127,127,127,0.18); }
  .empty { font-size: 12px; opacity: 0.7; padding: 8px 0; }
  .project-status-card .ps-header-right { display: flex; gap: 6px; align-items: center; }
  .ps-progress { margin-bottom: 10px; }
  .ps-progress-bar { width: 100%; height: 8px; background: rgba(127,127,127,0.18); border-radius: 999px; overflow: hidden; margin-bottom: 6px; }
  .ps-progress-fill { height: 100%; background: linear-gradient(90deg, #58a6ff, #2ea043); }
  .ps-progress-meta { display: flex; align-items: center; gap: 12px; font-size: 12px; }
  .ps-percent { font-weight: 700; font-size: 14px; }
  .ps-phase { opacity: 0.85; }
  .ps-summary { margin: 0 0 10px; font-size: 13px; }
  .ps-section { margin-top: 8px; }
  .ps-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.65; margin-bottom: 4px; }
  .ps-next { font-size: 12px; opacity: 0.95; }
  .member-actions { margin-top: 8px; display: flex; gap: 6px; }
  .member-msg-btn { font-size: 11px; padding: 3px 8px; }
  .messages-card .message-compose { display: grid; grid-template-columns: minmax(120px, 1fr) 2fr auto; gap: 6px; margin-bottom: 10px; }
  .messages-list { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; }
  .message-row { padding: 6px 10px; border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.2)); border-radius: 6px; background: var(--vscode-list-inactiveSelectionBackground, rgba(127,127,127,0.06)); }
  .message-incoming { border-left: 3px solid #58a6ff; }
  .message-outgoing { border-left: 3px solid #2ea043; opacity: 0.85; }
  .message-meta { display: flex; align-items: center; justify-content: space-between; font-size: 11px; opacity: 0.75; margin-bottom: 2px; }
  .message-body { font-size: 12px; word-wrap: break-word; }
`

const PANEL_JS = `
  const vscode = acquireVsCodeApi()
  const state = vscode.getState() || {}

  const memberFilter = document.getElementById("member-filter")
  if (memberFilter) {
    if (state.memberFilter) memberFilter.value = state.memberFilter
    const applyMemberFilter = () => {
      const value = memberFilter.value
      document.querySelectorAll("#members-list .member-card").forEach((row) => {
        const progress = row.getAttribute("data-progress") || "on_track"
        row.style.display = value === "all" || progress === value ? "" : "none"
      })
    }
    memberFilter.addEventListener("change", () => {
      vscode.setState(Object.assign({}, vscode.getState() || {}, { memberFilter: memberFilter.value }))
      applyMemberFilter()
    })
    applyMemberFilter()
  }

  const interventionFilter = document.getElementById("intervention-filter")
  if (interventionFilter) {
    if (state.interventionFilter) interventionFilter.value = state.interventionFilter
    const applyInterventionFilter = () => {
      const value = interventionFilter.value
      document.querySelectorAll("#pending-interventions .intervention-card").forEach((row) => {
        const kind = row.getAttribute("data-kind")
        row.style.display = value === "all" || kind === value ? "" : "none"
      })
    }
    interventionFilter.addEventListener("change", () => {
      vscode.setState(Object.assign({}, vscode.getState() || {}, { interventionFilter: interventionFilter.value }))
      applyInterventionFilter()
    })
    applyInterventionFilter()
  }

  const questionInput = document.getElementById("coordinator-question")
  if (questionInput) {
    if (state.questionInput) questionInput.value = state.questionInput
    questionInput.addEventListener("input", () => {
      vscode.setState(Object.assign({}, vscode.getState() || {}, { questionInput: questionInput.value }))
    })
    questionInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault()
        sendQuestion()
      }
    })
  }

  function sendQuestion() {
    const value = questionInput ? questionInput.value : ""
    vscode.postMessage({ type: "askCoordinator", question: value })
    if (questionInput) {
      questionInput.value = ""
      vscode.setState(Object.assign({}, vscode.getState() || {}, { questionInput: "" }))
    }
  }

  document.getElementById("ask-coordinator")?.addEventListener("click", sendQuestion)

  document.getElementById("copy-join-code")?.addEventListener("click", () => {
    vscode.postMessage({ type: "copyJoinCode" })
  })

  document.getElementById("refresh")?.addEventListener("click", () => {
    vscode.postMessage({ type: "refreshPanel" })
  })

  document.getElementById("toggle-pause")?.addEventListener("click", () => {
    vscode.postMessage({ type: "togglePause" })
  })

  document.getElementById("leave-session")?.addEventListener("click", () => {
    vscode.postMessage({ type: "leaveSession" })
  })

  document.getElementById("set-task")?.addEventListener("click", () => {
    vscode.postMessage({ type: "openSetTask" })
  })

  document.getElementById("mark-blocked")?.addEventListener("click", () => {
    vscode.postMessage({ type: "markBlocked" })
  })

  document.getElementById("mark-unblocked")?.addEventListener("click", () => {
    vscode.postMessage({ type: "markUnblocked" })
  })

  document.querySelectorAll("button[data-id]").forEach((button) => {
    button.addEventListener("click", () => {
      const interventionId = button.getAttribute("data-id")
      const decision = button.getAttribute("data-decision")
      vscode.postMessage({ type: "decideIntervention", interventionId, decision })
    })
  })

  document.getElementById("refresh-project-status")?.addEventListener("click", () => {
    vscode.postMessage({ type: "refreshProjectStatus" })
  })

  function sendInlineMessage(toMemberId, body) {
    if (!toMemberId || !body || !body.trim()) return
    vscode.postMessage({ type: "sendMessage", toMemberId: toMemberId, body: body.trim() })
  }

  const messageRecipient = document.getElementById("message-recipient")
  const messageBody = document.getElementById("message-body")
  if (state.messageRecipient && messageRecipient) {
    messageRecipient.value = state.messageRecipient
  }
  if (state.messageBody && messageBody) {
    messageBody.value = state.messageBody
  }
  messageRecipient?.addEventListener("change", () => {
    vscode.setState(Object.assign({}, vscode.getState() || {}, { messageRecipient: messageRecipient.value }))
  })
  messageBody?.addEventListener("input", () => {
    vscode.setState(Object.assign({}, vscode.getState() || {}, { messageBody: messageBody.value }))
  })
  messageBody?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault()
      handleMessageSend()
    }
  })

  function handleMessageSend() {
    if (!messageRecipient || !messageBody) return
    sendInlineMessage(messageRecipient.value, messageBody.value)
    messageBody.value = ""
    vscode.setState(Object.assign({}, vscode.getState() || {}, { messageBody: "" }))
  }

  document.getElementById("message-send")?.addEventListener("click", handleMessageSend)

  document.querySelectorAll("button[data-message-to]").forEach((button) => {
    button.addEventListener("click", () => {
      const toMemberId = button.getAttribute("data-message-to")
      const name = button.getAttribute("data-message-name") || "teammate"
      if (messageRecipient && toMemberId) {
        messageRecipient.value = toMemberId
        vscode.setState(Object.assign({}, vscode.getState() || {}, { messageRecipient: toMemberId }))
      }
      if (messageBody) {
        messageBody.focus()
        messageBody.placeholder = "Message to " + name + "..."
      }
    })
  })

  let autoRefresh = setInterval(() => {
    if (document.activeElement && document.activeElement.tagName === "INPUT") {
      return
    }
    vscode.postMessage({ type: "refreshPanel" })
  }, 10000)
`

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;")
}

function buildCoordinatorSummaryHtml(summary: {
  insight: string
  teamHealth: "healthy" | "warning" | "critical"
  recommendations: string[]
  source: "llm" | "heuristic"
}): string {
  const recs = summary.recommendations
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join("")

  return `<!DOCTYPE html>
<html>
  <body style="font-family: sans-serif; padding: 16px;">
    <h2>TeamFlow Coordinator</h2>
    <p><strong>Source:</strong> ${escapeHtml(summary.source.toUpperCase())}</p>
    <p><strong>Team Health:</strong> ${escapeHtml(summary.teamHealth.toUpperCase())}</p>
    <p><strong>Insight:</strong> ${escapeHtml(summary.insight)}</p>
    <h3>Recommendations</h3>
    <ul>${recs}</ul>
  </body>
</html>`
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function mergeTaskNote(taskNote: string | undefined, activeFile: string | null, gitBranch: string | null): string | null {
  const manual = taskNote?.trim() || ""
  const auto = inferTaskNote(activeFile, gitBranch)
  if (manual && auto) {
    return `${manual} (auto: ${auto})`
  }
  if (manual) {
    return manual
  }
  return auto
}

function inferTaskNote(activeFile: string | null, gitBranch: string | null): string | null {
  if (!activeFile && !gitBranch) {
    return null
  }
  if (activeFile && gitBranch) {
    return `editing ${activeFile} on ${gitBranch}`
  }
  if (activeFile) {
    return `editing ${activeFile}`
  }
  return `working on branch ${gitBranch}`
}

function buildTaskOverlapMessages(
  members: SessionMemberStatus[]
): Array<{ members: string[]; memberNames: string[]; normalizedTask: string; originalTask: string }> {
  const byTask = new Map<string, Array<{ memberId: string; displayName: string; originalTask: string }>>()

  for (const member of members) {
    const task = member.taskNote?.trim()
    if (!task) {
      continue
    }
    const normalized = task.toLowerCase().replace(/\s+/g, " ").replace(/[^a-z0-9 ]/g, "").trim()
    if (!normalized || normalized.length < 8) {
      continue
    }
    const existing = byTask.get(normalized) ?? []
    existing.push({
      memberId: member.memberId,
      displayName: member.displayName,
      originalTask: task
    })
    byTask.set(normalized, existing)
  }

  const overlaps: Array<{ members: string[]; memberNames: string[]; normalizedTask: string; originalTask: string }> = []
  for (const [normalizedTask, entries] of byTask.entries()) {
    if (entries.length < 2) {
      continue
    }
    overlaps.push({
      members: entries.map((entry) => entry.memberId).sort(),
      memberNames: entries.map((entry) => entry.displayName),
      normalizedTask,
      originalTask: entries[0].originalTask
    })
  }

  return overlaps
}

function detectBackendUrl(): string {
  const fromProcess =
    process.env.TEAMFLOW_BACKEND_URL?.trim() || process.env.CONVEX_SITE_URL?.trim() || ""
  if (fromProcess) {
    return fromProcess.replace(/\/$/, "")
  }

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  if (!workspaceFolder) {
    return ""
  }

  const envPath = path.join(workspaceFolder, ".env.local")
  if (!fs.existsSync(envPath)) {
    return ""
  }

  try {
    const envText = fs.readFileSync(envPath, "utf-8")
    const lines = envText.split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith("#")) {
        continue
      }
      const [key, ...rest] = trimmed.split("=")
      if (!key || rest.length === 0) {
        continue
      }
      if (key === "CONVEX_SITE_URL" || key === "TEAMFLOW_BACKEND_URL") {
        const value = rest.join("=").trim().replace(/^['"]|['"]$/g, "")
        if (value) {
          return value.replace(/\/$/, "")
        }
      }
    }
  } catch {
    return ""
  }

  return ""
}
