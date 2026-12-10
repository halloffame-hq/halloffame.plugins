# Hall Of Fame admin assistant agent

A private Cloudflare Worker that runs the model behind the Hall Of Fame admin assistant on Workers AI. It is not published to npm.

The Worker only answers. The API sends the conversation and the tools the model may call, and gets back the model's next turn. Every endpoint call runs in the API, as the signed-in administrator and with their permissions, so this Worker never holds a session or a token.

## Configure

The model is `ASSISTANT_MODEL` in `wrangler.jsonc`. It must be a Workers AI model that supports function calling. `ASSISTANT_MAX_TOKENS` caps each reply.

Store the secret the API signs requests with:

```bash
pnpm wrangler secret put ASSISTANT_SECRET
```

Without it, every request is refused.

## Deploy

```bash
pnpm install
pnpm --filter @hallofame/admin-assistant-agent run check
pnpm --filter @hallofame/admin-assistant-agent run deploy
```

Then set these on the API:

```text
ASSISTANT_CLOUDFLARE_URL=https://<worker host>/complete
ASSISTANT_CLOUDFLARE_SECRET=<the same value as ASSISTANT_SECRET>
```

## Contract

`POST /complete` takes a JSON body signed as `X-Assistant-Signature`, a hex HMAC-SHA256 of the exact body keyed with the shared secret:

```json
{
  "issuedAt": "2026-12-10T10:00:00.000Z",
  "system": "…",
  "messages": [{ "role": "user", "content": "…" }],
  "tools": [{ "name": "call_endpoint", "description": "…", "parameters": {} }]
}
```

A request issued more than five minutes from the Worker's clock is refused. The answer is:

```json
{
  "text": "…",
  "toolCalls": [{ "name": "call_endpoint", "arguments": {} }],
  "stop": "tool_use",
  "usage": { "inputTokens": 0, "outputTokens": 0 }
}
```
