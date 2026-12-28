# wally-glasses-bridge

[![Buy Me a Coffee](https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png)](https://buymeacoffee.com/goofoo)

## Pebble Index 01 ring webhook

`POST /index-webhook` takes recordings from the Pebble phone app's Index 01
webhook. It runs the transcript through the same Wally reply path (model and
system prompt) the glasses use. It responds with JSON:

```json
{ "reply": "<Wally's answer>", "transcript": "<what you said>" }
```

The endpoint follows Pebble's webhook protocol v1
(<https://developer.repebble.com/index-01/webhooks/>): a `multipart/form-data`
body with a `transcription` field, and optional HMAC-SHA256 signing through the
`X-Index-Signature` / `X-Index-Timestamp` / `X-Index-Delivery` /
`X-Index-Trigger` headers. A JSON body with `transcript`, `text`, `input` or
`transcription` also works, for manual testing.

| Case | Response |
| --- | --- |
| Transcript present | `200 {"reply": "...", "transcript": "..."}` |
| Audio only (payload mode "Recording only") | `200 {"reply": "Got audio but no transcript.", "received": "audio-only"}` |
| App's "Send test event" | `200` with a fixed confirmation reply. The LLM is not called. |
| Secret set, signature missing/invalid/older than 5 min | `401` |
| Same `X-Index-Delivery` retried within 10 min | The cached response is returned again (`"duplicate": true`). The LLM is not called again. |
| LLM unreachable | `200` with a short "couldn't reach the model" reply. A 200 keeps the app from retrying 10×. |

### Wiring it up

1. **Generate a secret**, for example `openssl rand -hex 32`.
2. **Render:** open the `wally-glasses-bridge` service, go to **Environment**,
   and add `INDEX_WEBHOOK_SECRET` with that value. Save, and let it redeploy.
   `WALLY_LLM_API_KEY` must also be set for real answers.
3. **Pebble app:** open the Index 01 settings and go to the webhook settings.
   Pick a gesture (e.g. hold & talk). Labels may differ by app version.
   - URL: `https://wally-glasses-bridge.onrender.com/index-webhook`
   - Turn on request signing, and paste the **same** secret.
   - Payload: transcription only, or both. Audio-only sends get the "no
     transcript" reply.
   - Use the app's send-test-event button to check the connection, then save.

If `INDEX_WEBHOOK_SECRET` is not set, the endpoint accepts unsigned requests
(dev mode). It logs a warning on each request. Don't leave it that way: anyone
with the URL could spend Anthropic tokens. Logs record only payload field
names, the trigger, and the transcript length. They never record transcript
text, audio, or secrets.

Note: if the Render instance type sleeps when idle, the first request after a
nap can take ~30–60 s and may time out. The app retries it automatically.
