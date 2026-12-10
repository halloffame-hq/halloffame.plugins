import type { CompletionReply } from './types'

/** A Workers AI answer in either of its shapes, read into the reply the API expects. */
export class ModelReply {
  constructor(private readonly value: unknown) {}

  normalize(): CompletionReply {
    const envelope = this.record(this.value)
    const nested = this.record(envelope.result)
    const result = Object.keys(nested).length > 0 ? nested : envelope
    const choice = Array.isArray(result.choices) ? this.record(result.choices[0]) : {}
    const message = this.record(choice.message)
    const toolCalls = this.toolCalls(result.tool_calls ?? message.tool_calls)
    const usage = this.record(result.usage ?? envelope.usage)

    return {
      text: this.text(result.response ?? result.output_text ?? message.content),
      toolCalls,
      stop: toolCalls.length
        ? 'tool_use'
        : choice.finish_reason === 'length'
          ? 'max_tokens'
          : 'end',
      usage: {
        inputTokens: this.count(usage, 'prompt_tokens', 'input_tokens'),
        outputTokens: this.count(usage, 'completion_tokens', 'output_tokens'),
      },
    }
  }

  private toolCalls(value: unknown): CompletionReply['toolCalls'] {
    if (!Array.isArray(value)) return []

    return value.flatMap((entry) => {
      const call = this.record(entry)
      const fn = this.record(call.function)
      const name = typeof call.name === 'string' ? call.name : fn.name

      return typeof name === 'string'
        ? [{ name, arguments: call.arguments ?? fn.arguments ?? {} }]
        : []
    })
  }

  private text(value: unknown): string {
    if (typeof value === 'string') return value.trim()
    if (!Array.isArray(value)) return ''

    return value
      .map((part) => {
        const item = this.record(part)

        return typeof item.text === 'string' ? item.text : ''
      })
      .join('')
      .trim()
  }

  private count(value: Record<string, unknown>, ...keys: string[]): number {
    const found = keys.map((key) => value[key]).find((entry) => typeof entry === 'number')

    return typeof found === 'number' ? found : 0
  }

  private record(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  }
}
