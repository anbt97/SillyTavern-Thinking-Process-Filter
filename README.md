# SillyTavern Thinking Process Filter

A lightweight, non-intrusive SillyTavern third-party UI extension that filters out model thinking / internal reasoning from responses **without modifying upstream request parameters**, and **neither displays nor saves** thinking blocks to chat history—while preserving normal response content (including normal reasoning prose).

## Key Features

1. **Zero Request Modification**: Passes outgoing request `body` and `headers` through untouched (never alters `reasoning_effort`, `thinking`, `include_thoughts`, or any other upstream parameters).
2. **Multi-Provider Support (Streaming SSE & Non-Streaming JSON)**:
   - **OpenAI / OpenAI-Compatible** (e.g., DeepSeek, OpenRouter, vLLM): Strips `reasoning_content`, `reasoning`, `thinking`, `thought`, and `reasoning_details` from `choices[].delta` and `choices[].message`, while keeping `content`.
   - **Anthropic Messages API**: Drops `thinking` and `redacted_thinking` content blocks in both non-streaming responses and streaming SSE events (`content_block_start`, `thinking_delta`, `signature_delta`, `content_block_stop`), while keeping `text` / `text_delta`.
   - **Google Gemini API**: Removes `candidates[].content.parts[]` entries with `thought === true` and strips `thoughtSignature`, while keeping normal `text` parts.
   - **Inline Tags (Optional, enabled by default)**: Streaming state-machine filter for `<think>`, `<thinking>`, `<thought>`, and `<reasoning>` blocks—handles tags split across chunk boundaries without affecting normal text outside the tags.
3. **Never Displayed or Saved**: Strips thinking payloads silently from the `window.fetch` response stream before SillyTavern's core parser processes them, and runs defensive cleanup on `MESSAGE_RECEIVED` / `MESSAGE_UPDATED` (`extra.reasoning`, `extra.reasoning_duration`, `extra.reasoning_type`, and `.mes_reasoning_details`) so nothing is persisted to chat history.

## Installation

Copy this directory into SillyTavern's third-party extensions folder (e.g., `thinking-filter`):

```text
SillyTavern/public/scripts/extensions/third-party/thinking-filter/
├── manifest.json
├── index.js
├── settings.html
├── style.css
└── lib/
    └── thinking-filter.js
```

Refresh or restart SillyTavern, then open the **Extensions** panel and look for **Thinking Process Filter** to configure options.

## Running Tests

Requires Node.js 18+ (uses built-in `node:test`):

```bash
node --test tests/thinking-filter.test.mjs
```
