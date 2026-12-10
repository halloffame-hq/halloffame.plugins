export interface Env {
  AI: Ai
  /** Shared with the Hall Of Fame API, which signs every request body with it. */
  ASSISTANT_SECRET?: string
  ASSISTANT_MODEL?: string
  ASSISTANT_MAX_TOKENS?: string
}

export interface AssistantTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** What the API asks for: the conversation so far and the tools the model may call. */
export interface CompletionRequest {
  issuedAt: string
  system: string
  messages: Array<Record<string, unknown>>
  tools: AssistantTool[]
}

export interface CompletionReply {
  text: string
  toolCalls: Array<{ name: string; arguments: unknown }>
  stop: 'end' | 'tool_use' | 'max_tokens'
  usage: { inputTokens: number; outputTokens: number }
}
