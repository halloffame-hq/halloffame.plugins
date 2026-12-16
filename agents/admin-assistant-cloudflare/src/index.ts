import type { CompletionRequest, Env, StreamEvent } from './types'
import { ModelReply } from './ModelReply'
import { RequestSignature } from './RequestSignature'
import { StreamedReply } from './StreamedReply'

const DEFAULT_MODEL = '@cf/google/gemma-4-26b-a4b-it'

/** How far a request's `issuedAt` may be from now before it is refused as replayed. */
const FRESHNESS_MS = 5 * 60 * 1000

/**
 * Answers the admin assistant: the API sends the conversation and its tools,
 * signed with the shared secret, and gets back the model's next turn. Tools
 * run in the API, as the administrator, never here.
 */
async function complete(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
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

  const streamed = input.stream === true && env.ASSISTANT_STREAM !== 'false'

  try {
    const result = await env.AI.run(
      (env.ASSISTANT_MODEL || DEFAULT_MODEL) as keyof AiModels,
      {
        messages: [{ role: 'system', content: String(input.system ?? '') }, ...input.messages],
        tools: input.tools.map((tool) => ({ type: 'function', function: tool })),
        max_tokens: Number(env.ASSISTANT_MAX_TOKENS) || 8192,
        ...(streamed ? { stream: true } : {}),
      } as never,
    )

    if (streamed && result instanceof ReadableStream) return relay(result, ctx)

    return Response.json(new ModelReply(result).normalize())
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The model call failed.'

    console.error('Workers AI call failed', message)

    return Response.json({ error: message.slice(0, 500) }, { status: 502 })
  }
}

/** Pass the model's text on as it is written, then the whole turn, as newline-delimited JSON. */
function relay(source: ReadableStream<Uint8Array>, ctx?: ExecutionContext): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
  const writer = writable.getWriter()
  const encoder = new TextEncoder()
  const write = (event: StreamEvent) => writer.write(encoder.encode(`${JSON.stringify(event)}\n`))

  const work = (async () => {
    try {
      const reply = await new StreamedReply(source).read((text) => write({ type: 'text', text }))

      await write({ type: 'reply', reply })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The model stream failed.'

      console.error('Workers AI stream failed', message)
      await write({ type: 'error', error: message.slice(0, 500) }).catch(() => undefined)
    } finally {
      await writer.close().catch(() => undefined)
    }
  })()

  ctx?.waitUntil(work)

  return new Response(readable, { headers: { 'Content-Type': 'application/x-ndjson' } })
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'POST' && url.pathname === '/complete') {
      return complete(request, env, ctx)
    }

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
