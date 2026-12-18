# vora-image-budget

Pi / Gentle Shell extension that keeps requests to image-limited providers
inside their per-request image budget.

Vora Compute accepts at most **8 base64 images, 10 MiB decoded in total**, per
request ([docs](https://inference.voracompute.com/docs/models)). Pi resends the
whole history every turn, so once the history crosses that limit every later
request fails.

Before each LLM call to a listed provider, the extension walks the messages from
newest to oldest and keeps the newest images while both limits hold. Every older
image, in user messages and tool results alike, becomes a text placeholder:

```text
[earlier image omitted: Vora accepts at most 8 images / 10 MiB per request]
```

An image larger than the byte limit on its own is omitted too, and its
placeholder says it was too large. Text, tool call ids and message order are
kept. Only the request copy changes: the session file keeps every image, so
switching to another model still sends them all. Other providers get the
messages untouched. The first omission in a session shows one notification.

## Configuration

Optional, in `settings.json` (defaults shown):

```json
{
  "voraImageBudget": {
    "enabled": true,
    "providers": ["vora"],
    "maxImages": 8,
    "maxBytes": 9961472
  }
}
```

`maxBytes` defaults to 9.5 MiB, a margin under 10 MiB. Add other provider ids to
`providers` to cover providers with similar limits.

## Install

```bash
pi install /Volumes/Externo/gentle/gentle-extensions/packages/vora-image-budget
# or copy src/index.ts to ~/.pi/agent/extensions/vora-image-budget.ts
```

Then restart Pi or run `/reload`.

## Develop

```bash
npm test     # node --test, calls the context handler with synthetic messages
pi -e .      # try it in a Pi session
```

## License

MIT
