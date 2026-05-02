import { ToolLoopAgent, tool } from "ai"
import { anthropic } from "@ai-sdk/anthropic"
import { z } from "zod"
import { Chat } from "chat"

const bot = new Chat({
  userName: "teamflow-bot",
  adapters: {}
})

const coordinatorAgent = new ToolLoopAgent({
  model: anthropic(process.env.TEAMFLOW_AGENT_MODEL || "claude-3-5-sonnet-latest"),
  instructions:
    "You are TeamFlow Coordinator. Help coding teams identify blockers and next actions.",
  tools: {
    getSessionSummary: tool({
      description: "Get latest TeamFlow summary for a session",
      inputSchema: z.object({
        sessionId: z.string(),
        question: z.string().optional()
      }),
      execute: async ({ sessionId, question }) => {
        const response = await fetch(`${process.env.TEAMFLOW_BACKEND_URL}/api/teamflow/coordinator-summary`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, question })
        })

        if (!response.ok) {
          throw new Error("Failed to fetch TeamFlow coordinator summary")
        }

        return response.json()
      }
    })
  }
})

bot.onNewMention(async (thread, message) => {
  await thread.subscribe()
  const result = await coordinatorAgent.stream({
    prompt: message.text
  })
  await thread.post(result.fullStream)
})

export default bot
