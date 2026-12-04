# magpie-portkey

Providers for [Magpie](https://github.com/yetone/magpie) and [pi](https://pi.dev).

| Folder | Provider ids | What it is |
|---|---|---|
| this folder | `portkey-aws` | AWS Bedrock and native Vertex Gemini through [Portkey](https://portkey.ai) |
| [`workbuddy/`](workbuddy/) | `workbuddy`, `workbuddy-ai` | TypeScript backup of the original Magpie/OpenCode plugin, including desktop sign-in |

The `workbuddy/` folder is a TypeScript conversion of the original plugin from
[`magpie-community/plugins`](https://github.com/magpie-community/plugins/tree/af360a529df5295e9c31fefe81e3158802ca0f3a/packages/workbuddy),
version `0.1.29`. It uses Magpie's native plugin hooks and has no pi extension
manifest. See [conversion provenance and local installation](workbuddy/BACKUP.md).

## Portkey gateway

A provider for AWS Bedrock models through Portkey. It uses Magpie’s official pi package bridge and the Bedrock AI SDK transport. A model with `protocol: vertex-gemini` instead uses Vertex’s native `generateContent` protocol through Portkey’s passthrough route. The same package also works in pi.

The provider id is **`portkey-aws`**. Its models are available to every agent connected to Magpie.

## Install in Magpie

```sh
magpie plugin add github:TianZuo555/magpie-portkey
magpie plugin login portkey-aws
```

Enter your **Portkey gateway API key** in Magpie’s API-key sign-in. Magpie stores it in `plugin-auth.json` under its configuration directory and supplies the account’s key for each request. Multiple accounts are supported.

Configure your gateway URL and AWS route before making requests, as described below. In Magpie, select **Providers → Portkey Bedrock (Vercel AI SDK)**, then choose a `portkey-aws/…` model for your agent. For example:

```sh
magpie claude portkey-aws/us.anthropic.claude-opus-4-8
```

This requires a Magpie version with pi package support. Magpie installs Bun, the plugin’s runtime dependencies and its pi runtime when needed. To run the plugin from a local checkout:

```sh
git clone https://github.com/TianZuo555/magpie-portkey.git
cd magpie-portkey
npm install --ignore-scripts
magpie plugin add "$PWD"
```

Magpie loads a path plugin in place. It makes no copy under `plugins/node_modules`, so the checkout is the code the gateway runs. To reload edits, turn the plugin off and on in Plugins.

To update a path plugin, run `git pull` in the checkout, then turn the plugin off and on again. Your gateway settings live outside the checkout, in `~/.config/magpie/portkey.json`, so an update cannot touch them.

## Configure your gateway

The package ships this public default in `config.json`:

```json
{
  "baseUrl": "https://api.portkey.ai/v1",
  "apiKeyEnv": "PORTKEY_API_KEY",
  "provider": "aws-bedrock",
  "headers": { "x-portkey-debug": "false" }
}
```

Do not edit `config.json` in the package. Put your values in `~/.config/magpie/portkey.json`.

The plugin reads the first of these files that exists:

| Order | File | Use |
| ---: | --- | --- |
| 1 | the path in `PORTKEY_CONFIG_PATH` | One file you name. Set the variable in Magpie’s launch environment. |
| 2 | `~/.config/magpie/portkey.json` | Your own gateway. **Use this one.** No install or update replaces it. |
| 3 | `config.local.json` in the folder with `index.ts` | For a checkout. Git ignores it. A plugin update rebuilds a github or npm install, so a file there can go away. |
| 4 | `config.json` in the package | The public default. Do not edit it. |

Each file is a complete configuration. The plugin does not merge them. The file holds no secret: Magpie’s sign-in holds the API key.

A company gateway needs its own file, for example `~/.config/magpie/portkey.json`:

```json
{
  "baseUrl": "https://your-gateway.example.com/v1",
  "apiKeyEnv": "PORTKEY_API_KEY",
  "provider": "@aws-bedrock-use2",
  "headers": { "x-portkey-debug": "false" },
  "vertex": { "project": "my-gcp-project", "location": "global" }
}
```

- `baseUrl`: your Portkey gateway’s Bedrock-compatible base URL. Requests go to `/model/{encoded model id}/converse-stream`.
- `apiKeyEnv`: environment fallback when pi has no saved key. In Magpie, use API-key sign-in so the menu bar app does not need your shell environment.
- `provider`: optional `x-portkey-provider` route. Leave it out to send no header. The public default is `aws-bedrock`. A company gateway usually serves Bedrock through one provider integration that already exists in that gateway, and the value is the integration slug with a leading `@`, for example `@aws-bedrock-use2`. A wrong value fails with `HTTP 400` and the message `Invalid provider passed`.
- `configId`: optional `x-portkey-config` configuration id. Use a route or configuration with AWS credentials already configured in Portkey.
- `headers`: additional non-secret gateway headers.
- `vertex`: optional GCP project and region of the saved Vertex provider. Models with `protocol: vertex-gemini` need both: Vertex’s path carries them, and Google refuses a path whose location does not match the region host that Portkey picks. A model without them fails before a request is sent.

`x-portkey-debug: false` is Portkey’s DO NOT TRACK. The gateway records tokens, cost and latency, and records no request or reply content. The public default sends it, so Portkey Logs answer what a request cost, not what the user said. Set `"x-portkey-debug": "true"` in your own file to record the full request and the full reply. Do that only where the prompt may be stored.

Troubleshooting: `Invalid provider passed` means `provider` does not match the gateway. A `403` with `Portkey Error: Forbidden` means the gateway rejected the key, not the URL.

Credentials belong in Magpie’s sign-in or the environment. The reader rejects API keys and secret headers embedded in JSON. Bedrock requests send the selected account’s key as both `Authorization: Bearer …` and `x-portkey-api-key`. Native Vertex requests send only `x-portkey-api-key` and no `Authorization`, so the Portkey key never reaches Google. Restart the plugin after configuration changes.

## Models

`models.json` is an editable catalog. Set `PORTKEY_MODELS_PATH` to an absolute file path to keep it outside the package. Entries may be model ID strings or objects with `id`, `name`, `reasoning`, `thinkingLevelMap`, `input`, `contextWindow`, `maxTokens` and `cost`. Prices are USD per million tokens, with separate `input`, `output`, `cacheRead` and `cacheWrite` values.

A model may also set `provider` and `protocol`. The gateway can serve more than one provider, and a model on another route needs its own provider header and wire protocol. `provider` sets `x-portkey-provider` for that model. `protocol` selects `bedrock` (the default) or `vertex-gemini`. A `vertex-gemini` request goes to Vertex’s native `streamGenerateContent` path. The pi adapter keeps thought signatures on their parts and replays them to the same model. Magpie’s Anthropic bridge carries thinking and tool-call signatures. It drops signatures attached to ordinary text.

```json
{
  "id": "@dsvertex/gemini-4-neon",
  "provider": "@dsvertex",
  "protocol": "vertex-gemini",
  "reasoning": true,
  "input": ["text", "image"],
  "contextWindow": 1048576,
  "maxTokens": 65536,
  "cost": { "input": 3, "output": 15, "cacheRead": 0.15, "cacheWrite": 0 }
}
```

The route header belongs to each model, not to the provider: pi merges provider auth headers over model headers, so a provider-wide route would override the route of a model on another provider.

The included catalog comes from the original pi integration. Availability, limits and prices depend on your AWS account and Portkey route; update the catalog to match them.

| Model id | Context | Max output |
| --- | ---: | ---: |
| `us.anthropic.claude-haiku-4-5-20251001-v1:0` | 200,000 | 64,000 |
| `us.anthropic.claude-fable-5` | 1,000,000 | 128,000 |
| `us.anthropic.claude-fable-5-1` | 1,000,000 | 128,000 |
| `us.anthropic.claude-fable-5-2` | 1,000,000 | 128,000 |
| `us.anthropic.claude-opus-4-8` | 1,000,000 | 64,000 |
| `us.anthropic.claude-opus-5` | 1,000,000 | 64,000 |
| `us.anthropic.claude-opus-5-5` | 1,000,000 | 128,000 |
| `us.anthropic.claude-sonnet-5` | 1,000,000 | 64,000 |
| `us.anthropic.claude-sonnet-5-5` | 1,000,000 | 128,000 |
| `@dsvertex/gemini-4-neon` | 1,048,576 | 65,536 |

The gateway lists `@dsvertex/gemini-4-neon` but publishes no limits or price for it. The catalog values come from pi’s `google-vertex` entry: $3 input, $15 output, $0.15 cache read per million tokens. Confirm them with the gateway before you trust a bill. The model runs on the gateway’s `@dsvertex` route through Vertex’s native `streamGenerateContent` path; set the `vertex` block in your gateway config.

The Vertex path and signature handling are adapted from [yangwudong/magpie-portkey-vertex](https://github.com/yangwudong/magpie-portkey-vertex) (MIT).

## Features

- Native Bedrock Converse streaming through `@ai-sdk/amazon-bedrock`.
- Native Vertex streaming through `@ai-sdk/google-vertex` for models with `protocol: vertex-gemini`, with thought summaries and signed tool calls.
- Text, vision, streamed tool arguments and tool results, including image results and failed tools.
- Reasoning levels, including `xhigh` and `max` where declared; signed and redacted reasoning survives replay. Thinking streams with `display: summarized`, so the first token arrives while the model reasons instead of after the whole reasoning pass.
- Two explicit prompt-cache checkpoints: the system prompt and the final conversation message. Bedrock determines cache eligibility and retention.
- Input, output, cache-read and cache-write token accounting with the catalog’s prices.
- Cancellation, request timeouts, payload inspection and response hooks.
- HTTP status and retry headers forwarded to Magpie for its routing and failover logic. The SDK does not retry independently.

Unsigned thinking from another provider is replayed as text. Incomplete streams and invalid tool JSON become errors. The provider reads system prompts and tools from pi’s current transcript API.

Requests are sent uncompressed. Portkey’s deployed gateway reads the body as plain JSON and does not decompress: a gzip or deflate body answers `400` with `Value null at 'messages'` even at 95 bytes, on both `/model/{id}/converse-stream` and `/v1/messages`. Compressing the request needs the gateway to enable request decompression first. Responses are also sent uncompressed, and `Accept-Encoding: gzip, br` changes nothing.

## Use in pi

From a local checkout:

```sh
pi -e ./index.ts
```

Use `/login` for `portkey-aws`, or export the variable named by `apiKeyEnv`. Enable only one copy of this provider per session.

## Development and verification

Tested with pi 1.2.0 and Magpie’s Bun plugin host.

```sh
npm install --ignore-scripts
npm run check
```

Type checking uses [`tsrs`](https://www.npmjs.com/package/tsrs), the Rust port of the TypeScript 7 compiler, instead of `tsc`.

Tests use real AWS event-stream frames against the Bedrock SDK to verify authentication, conversion, tools, images, reasoning, cache markers, usage, Unicode chunk boundaries, aborts and failures. No live credentials are used.

For integration coverage:

```sh
git clone --depth 1 https://github.com/yetone/magpie.git /tmp/magpie
MAGPIE_SOURCE_DIR=/tmp/magpie npm run check
```

This starts Magpie’s `internal/plugin/host.js` under Bun in a temporary configuration directory. It loads the package through Magpie’s pi bridge and signs in test accounts. A local fixture server checks Bedrock and Vertex routing and the replay of a signed Gemini tool call. Set `MAGPIE_SOURCE_DIR` to run the integration test. The automated tests use local fixtures.

`npm pack` creates an installable archive containing the provider, public defaults, catalog and documentation. Dependencies, tests and local overrides are excluded.

## Marketplace

The repository is tagged `magpie-plugin` for automatic discovery under **Plugins → Discover → Unofficial, on GitHub**. See [marketplace listing instructions](docs/marketplace.md) for the curated registry and npm search requirements.
