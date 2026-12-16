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

  it('streams text as it is written, then the whole turn', async () => {
    const sse = (chunks: unknown[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder()

          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
    const seen: unknown[] = []
    const response = await worker.fetch(
      await signedRequest({ ...payload(), stream: true }),
      env(
        sse([
          { choices: [{ delta: { content: 'Looking ' } }] },
          { choices: [{ delta: { content: 'now.' } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'c1',
                      function: { name: 'call_endpoint', arguments: '{"method":' },
                    },
                  ],
                },
              },
            ],
          },
          {
            choices: [
              {
                delta: { tool_calls: [{ index: 0, function: { arguments: '"GET"}' } }] },
                finish_reason: 'tool_calls',
              },
            ],
          },
        ]),
        seen,
      ),
    )
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    expect(response.headers.get('Content-Type')).toBe('application/x-ndjson')
    expect(seen[0]).toMatchObject({ stream: true })
    expect(events).toEqual([
      { type: 'text', text: 'Looking ' },
      { type: 'text', text: 'now.' },
      {
        type: 'reply',
        reply: {
          text: 'Looking now.',
          toolCalls: [{ name: 'call_endpoint', arguments: '{"method":"GET"}' }],
          stop: 'tool_use',
          usage: { inputTokens: 0, outputTokens: 0 },
        },
      },
    ])
  })

  it('reads streamed Workers AI chunks with whole tool calls', async () => {
    const encoder = new TextEncoder()
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"response":"Hi"}\n\ndata: {"response":" there",'))
        controller.enqueue(
          encoder.encode(
            '"tool_calls":[{"name":"call_endpoint","arguments":{"method":"GET"}}]}\n\ndata: [DONE]\n\n',
          ),
        )
        controller.close()
      },
    })
    const response = await worker.fetch(
      await signedRequest({ ...payload(), stream: true }),
      env(source),
    )
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    expect(events.at(-1)).toEqual({
      type: 'reply',
      reply: {
        text: 'Hi there',
        toolCalls: [{ name: 'call_endpoint', arguments: { method: 'GET' } }],
        stop: 'tool_use',
        usage: { inputTokens: 0, outputTokens: 0 },
      },
    })
  })

  it('answers whole when streaming is switched off', async () => {
    const seen: unknown[] = []
    const response = await worker.fetch(await signedRequest({ ...payload(), stream: true }), {
      ...env({ response: 'Done.' }, seen),
      ASSISTANT_STREAM: 'false',
    })

    expect(await response.json()).toMatchObject({ text: 'Done.' })
    expect(seen[0]).not.toHaveProperty('stream')
  })

  it('reports an error the model stream sends instead of a reply', async () => {
    const encoder = new TextEncoder()
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"response":"Hi"}\r\n\r\n'))
        controller.enqueue(encoder.encode('data: {"error":{"message":"capacity"}}\r\n\r\n'))
        controller.close()
      },
    })
    const response = await worker.fetch(
      await signedRequest({ ...payload(), stream: true }),
      env(source),
    )
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    expect(events).toEqual([
      { type: 'text', text: 'Hi' },
      { type: 'error', error: 'capacity' },
    ])
  })

  it('joins tool call fragments that carry no index', async () => {
    const encoder = new TextEncoder()
    const chunks = [
      { tool_calls: [{ id: 'c1', function: { name: 'call_endpoint', arguments: '{"method"' } }] },
      { tool_calls: [{ function: { arguments: ':"GET"}' } }] },
    ]
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
        }
        controller.close()
      },
    })
    const response = await worker.fetch(
      await signedRequest({ ...payload(), stream: true }),
      env(source),
    )
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))

    expect(events.at(-1).reply.toolCalls).toEqual([
      { name: 'call_endpoint', arguments: '{"method":"GET"}' },
    ])
  })
})
