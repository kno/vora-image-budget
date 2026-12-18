# Changelog

## [0.2.0]

- Request size: estimate the request as the UTF-8 size of the messages as JSON and omit more images, oldest first, until it fits `maxRequestBytes` (default 14 MiB, under Vora's 15 MiB). The estimate excludes the system prompt and tool declarations. If text alone is still over the limit it is sent as is, with its own once-per-session notification.
- Formats: images whose MIME type is not in `allowedMimeTypes` (default JPEG, PNG, WebP; `image/jpg` counts as JPEG) are replaced by a placeholder and do not use the image budget.
- New settings: `maxRequestBytes`, `allowedMimeTypes`.

## [0.1.0]

- Keep requests to image-limited providers (Vora Compute by default) within their per-request image budget: omit the oldest images from the request copy, notify once per session.
