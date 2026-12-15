import type { CompletionRequest, Env } from './types'
import { ModelReply } from './ModelReply'
import { RequestSignature } from './RequestSignature'

const DEFAULT_MODEL = '@cf/moonshotai/kimi-k2.6'

/** How far a request's `issuedAt` may be from now before it is refused as replayed. */
const FRESHNESS_MS = 5 * 60 * 1000

/**
 * Answers the admin assistant: the API sends the conversation and its tools,
 * signed with the shared secret, and gets back the model's next turn. Tools
 * run in the API, as the administrator, never here.
 */
async function complete(request: Request, env: Env): Promise<Response> {
  const body = await request.text()
  const signed = await RequestSignature.verify(
    body,
    request.headers.get('X-Assistant-Signature'),
    env.ASSISTANT_SECRET,
  )

  if (!signed) return new Response('Unauthorized', { status: 401 })

  const input = parse(body)

  if (!input) return new Response('Invalid request', { status: 422 })

  const issuedAt = Date.parse(String(input.issuedAt))

  if (!Number.isFinite(issuedAt) || Math.abs(Date.now() - issuedAt) > FRESHNESS_MS) {
    return new Response('Expired', { status: 401 })
  }

  if (!Array.isArray(input.messages) || !Array.isArray(input.tools)) {
    return new Response('Invalid request', { status: 422 })
  }

  try {
    const result = await env.AI.run(
      (env.ASSISTANT_MODEL || DEFAULT_MODEL) as keyof AiModels,
      {
        messages: [{ role: 'system', content: String(input.system ?? '') }, ...input.messages],
        tools: input.tools.map((tool) => ({ type: 'function', function: tool })),
        max_tokens: Number(env.ASSISTANT_MAX_TOKENS) || 4096,
        // Reasoning is not carried between turns, so the model answers without it.
        chat_template_kwargs: { thinking: false },
      } as never,
    )

    return Response.json(new ModelReply(result).normalize())
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The model call failed.'

    console.error('Workers AI call failed', message)

    return Response.json({ error: message.slice(0, 500) }, { status: 502 })
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'POST' && url.pathname === '/complete') return complete(request, env)

    return new Response('Not found', { status: 404 })
  },
} satisfies ExportedHandler<Env>

function parse(body: string): CompletionRequest | null {
  try {
    const value: unknown = JSON.parse(body)

    return typeof value === 'object' && value !== null ? (value as CompletionRequest) : null
  } catch {
    return null
  }
}
