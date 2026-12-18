# vora-image-budget

Pi / Gentle Shell extension that keeps requests to image-limited providers
inside their per-request image budget.

Vora Compute accepts at most **8 base64 images (JPEG, PNG or WebP), 10 MiB
decoded in total**, in a JSON request of up to **15 MiB**
([docs](https://inference.voracompute.com/docs/models)). Pi resends the whole
history every turn, so once the history crosses a limit every later request
fails.

Before each LLM call to a listed provider, the extension walks the messages from
newest to oldest and keeps the newest images while both limits hold. Every older
image, in user messages and tool results alike, becomes a text placeholder:

```text
[earlier image omitted: Vora accepts at most 8 images / 10 MiB per request]
```

An image larger than the byte limit on its own is omitted too, and its
placeholder says it was too large.

Two more checks run on top of that:

- **Formats.** An image whose MIME type is not in `allowedMimeTypes` (compared
  case-insensitively, `image/jpg` counts as `image/jpeg`) is replaced by
  `[image omitted: image/gif not supported by Vora]`. It does not use the image
  count or byte budget.
- **Request size.** The extension estimates the request as the UTF-8 size of the
  messages as JSON. If that exceeds `maxRequestBytes`, it omits more images,
  oldest first, until it fits, with
  `[earlier image omitted: Vora accepts at most 14 MiB per request]`. The
  estimate leaves out the system prompt and tool declarations, which is why
  `maxRequestBytes` keeps a margin under 15 MiB. Text is never dropped: if the
  request is still too large with no image left, it is sent as is and a
  separate notification (once per session) says the text history alone exceeds
  the limit.

Text, tool call ids and message order are kept. Only the request copy changes: the session file keeps every image, so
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
    "maxBytes": 9961472,
    "maxRequestBytes": 14680064,
    "allowedMimeTypes": ["image/jpeg", "image/png", "image/webp"]
  }
}
```

`maxBytes` defaults to 9.5 MiB, a margin under 10 MiB; `maxRequestBytes` to
14 MiB, a margin under 15 MiB. Invalid values fall back to the defaults. Add other provider ids to
`providers` to cover providers with similar limits.

## Install

```bash
pi install npm:vora-image-budget
```

Then restart Pi or run `/reload`.

## Develop

```bash
npm test     # node --test, calls the context handler with synthetic messages
pi -e .      # try it in a Pi session
```

## License

MIT
