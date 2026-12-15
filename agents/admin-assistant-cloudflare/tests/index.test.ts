import { describe, expect, it } from 'vitest'

import type { Env } from '../src/types'
import { RequestSignature } from '../src/RequestSignature'
import worker from '../src/index'

const SECRET = 'shared-secret'

const env = (answer: unknown, seen: unknown[] = []): Env => ({
  ASSISTANT_SECRET: SECRET,
  AI: {
    run: async (_model: string, input: unknown) => {
      seen.push(input)

      return answer
    },
  } as unknown as Ai,
})

const signedRequest = async (payload: Record<string, unknown>, secret = SECRET) => {
  const body = JSON.stringify(payload)

  return new Request('https://assistant.test/complete', {
    method: 'POST',
    headers: { 'X-Assistant-Signature': await RequestSignature.sign(body, secret) },
    body,
  })
}

const payload = (issuedAt = new Date().toISOString()) => ({
  issuedAt,
  system: 'You help administrators.',
  messages: [{ role: 'user', content: 'Find Ada' }],
  tools: [{ name: 'call_endpoint', description: 'Call an endpoint.', parameters: {} }],
})

describe('admin assistant worker', () => {
  it('answers a signed request with the model turn', async () => {
    const seen: unknown[] = []
    const response = await worker.fetch(
      await signedRequest(payload()),
      env(
        {
          response: '',
          tool_calls: [
            { name: 'call_endpoint', arguments: { method: 'GET', path: '/admin/users' } },
          ],
        },
        seen,
      ),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      stop: 'tool_use',
      toolCalls: [{ name: 'call_endpoint', arguments: { method: 'GET', path: '/admin/users' } }],
    })
    expect(seen[0]).toMatchObject({
      messages: [
        { role: 'system', content: 'You help administrators.' },
        { role: 'user', content: 'Find Ada' },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'call_endpoint', description: 'Call an endpoint.', parameters: {} },
        },
      ],
    })
  })

  it('answers 502 with the reason when the model call fails', async () => {
    const failing: Env = {
      ASSISTANT_SECRET: SECRET,
      AI: {
        run: async () => {
          throw new Error('AiError: invalid input')
        },
      } as unknown as Ai,
    }

    const response = await worker.fetch(await signedRequest(payload()), failing)

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: 'AiError: invalid input' })
  })

  it('refuses a body signed with another secret', async () => {
    const response = await worker.fetch(await signedRequest(payload(), 'wrong'), env({}))

    expect(response.status).toBe(401)
  })

  it('refuses a request issued too long ago', async () => {
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const response = await worker.fetch(await signedRequest(payload(stale)), env({}))

    expect(response.status).toBe(401)
  })

  it('refuses everything when no secret is configured', async () => {
    const response = await worker.fetch(await signedRequest(payload()), {
      ...env({}),
      ASSISTANT_SECRET: undefined,
    })

    expect(response.status).toBe(401)
  })

  it('reads an OpenAI-shaped answer', async () => {
    const response = await worker.fetch(
      await signedRequest(payload()),
      env({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: 'Ada is active.',
              tool_calls: [],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      }),
    )

    expect(await response.json()).toEqual({
      text: 'Ada is active.',
      toolCalls: [],
      stop: 'end',
      usage: { inputTokens: 10, outputTokens: 4 },
    })
  })
})
