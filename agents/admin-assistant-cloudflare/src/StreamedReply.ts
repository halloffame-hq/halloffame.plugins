import type { CompletionReply } from './types'
import { ModelReply } from './ModelReply'

interface PendingCall {
  id?: unknown
  name?: string
  arguments: unknown
}

/**
 * A streamed Workers AI answer: hands on each piece of text as it arrives and
 * assembles the whole turn, in either of the model's chunk shapes.
 */
export class StreamedReply {
  private text = ''
  private calls: PendingCall[] = []
  private finish: unknown = null
  private usage: unknown = null

  constructor(private readonly source: ReadableStream<Uint8Array>) {}

  async read(onText: (text: string) => Promise<void> | void): Promise<CompletionReply> {
    const reader = this.source.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      for (;;) {
        const { value, done } = await reader.read()

        if (done) break

        buffer += decoder.decode(value, { stream: true })

        const lines = buffer.split('\n')

        buffer = lines.pop() ?? ''

        for (const line of lines) await this.line(line, onText)
      }

      await this.line(buffer + decoder.decode(), onText)
    } catch (error) {
      await reader.cancel().catch(() => undefined)

      throw error
    }

    return new ModelReply({
      choices: [
        {
          message: { content: this.text, tool_calls: this.calls },
          finish_reason: this.finish,
        },
      ],
      usage: this.usage,
    }).normalize()
  }

  private async line(line: string, onText: (text: string) => Promise<void> | void) {
    const data = line.trim().replace(/^data:\s*/, '')

    if (!line.trim().startsWith('data:') || !data || data === '[DONE]') return

    let chunk: Record<string, unknown>

    try {
      chunk = this.record(JSON.parse(data))
    } catch {
      throw new Error('The model stream sent a chunk that is not JSON.')
    }

    if (chunk.error) {
      const error = this.record(chunk.error)

      throw new Error(String(error.message ?? chunk.error))
    }

    const choice = Array.isArray(chunk.choices) ? this.record(chunk.choices[0]) : {}
    const delta = this.record(choice.delta)
    const piece = typeof chunk.response === 'string' ? chunk.response : delta.content

    if (typeof piece === 'string' && piece) {
      this.text += piece
      await onText(piece)
    }

    this.merge(chunk.tool_calls ?? delta.tool_calls)

    if (choice.finish_reason) this.finish = choice.finish_reason

    if (chunk.usage) this.usage = chunk.usage
  }

  /**
   * A fragment extends the call its `index` or `id` names, or the last call when it
   * names nothing; one that starts a new named call is added.
   */
  private merge(value: unknown) {
    if (!Array.isArray(value)) return

    for (const entry of value) {
      const call = this.record(entry)
      const fn = this.record(call.function)
      const name = typeof call.name === 'string' ? call.name : fn.name
      const args = call.arguments ?? fn.arguments
      const index = this.slot(call, name)
      const pending = (this.calls[index] ??= { arguments: undefined })

      if (call.id) pending.id = call.id
      if (typeof name === 'string' && name) pending.name = name

      if (typeof args === 'string') {
        pending.arguments = (typeof pending.arguments === 'string' ? pending.arguments : '') + args
      } else if (args !== undefined) {
        pending.arguments = args
      }
    }
  }

  private slot(call: Record<string, unknown>, name: unknown): number {
    if (typeof call.index === 'number') return call.index

    const byId = call.id ? this.calls.findIndex((pending) => pending.id === call.id) : -1

    if (byId >= 0) return byId

    if (typeof name !== 'string' && this.calls.length) return this.calls.length - 1

    return this.calls.length
  }

  private record(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  }
}
