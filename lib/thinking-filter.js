/**
 * Core thinking/reasoning filter for SillyTavern.
 * Pure ES module with zero DOM dependencies so it can run in both browser and Node.js tests.
 *
 * Supports:
 * - OpenAI / OpenAI-compatible (reasoning_content, reasoning, thinking, reasoning_details)
 * - Anthropic Messages API (thinking / redacted_thinking content blocks, thinking_delta, signature_delta)
 * - Google Gemini API (candidates[].content.parts[] with thought === true, thoughtSignature)
 * - Inline XML-style thinking tags (<think>, <thinking>, <thought>, <reasoning>) via streaming state machine
 */

export const DEFAULT_INLINE_TAGS = Object.freeze(['think', 'thinking', 'thought', 'reasoning']);

/**
 * Streaming state machine that strips `<tag>...</tag>` blocks from text chunks
 * without affecting normal text outside the tags, even when tags are split across chunks.
 */
export class TagStreamFilter {
  /**
   * @param {string[]} [tags]
   */
  constructor(tags = DEFAULT_INLINE_TAGS) {
    this.tags = tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean);
    this.insideTag = null; // Currently active tag name, or null
    this.buffer = ''; // Pending partial tag buffer
    this.filteredChars = 0;
    this.filteredBlocks = 0;
  }

  /**
   * Process an incoming text chunk and return the safe normal text.
   * @param {string} chunk
   * @returns {{ text: string, filteredDelta: number }}
   */
  push(chunk) {
    if (!chunk || this.tags.length === 0) {
      return { text: chunk || '', filteredDelta: 0 };
    }

    let input = this.buffer + chunk;
    this.buffer = '';
    let output = '';
    let filteredDelta = 0;
    let i = 0;

    while (i < input.length) {
      if (this.insideTag === null) {
        const openIdx = input.indexOf('<', i);
        if (openIdx === -1) {
          output += input.slice(i);
          break;
        }

        // Emit everything before '<'
        if (openIdx > i) {
          output += input.slice(i, openIdx);
        }

        const closeBracket = input.indexOf('>', openIdx);
        if (closeBracket === -1) {
          // Could be a partial opening tag at the end of the chunk
          const tail = input.slice(openIdx);
          if (this._couldBeOpeningTagPrefix(tail)) {
            this.buffer = tail;
            break;
          }
          // Not a thinking tag prefix; emit '<' and continue
          output += '<';
          i = openIdx + 1;
          continue;
        }

        const tagContent = input.slice(openIdx + 1, closeBracket).trim().toLowerCase();
        const matchedTag = this.tags.find((t) => tagContent === t || tagContent.startsWith(`${t} `));
        if (matchedTag) {
          this.insideTag = matchedTag;
          this.filteredBlocks += 1;
          i = closeBracket + 1;
        } else {
          output += input.slice(openIdx, closeBracket + 1);
          i = closeBracket + 1;
        }
      } else {
        const closeIdx = input.indexOf('</', i);
        if (closeIdx === -1) {
          // Check if the tail ends with '<' which might be the start of '</tag>'
          if (input.endsWith('<')) {
            const skipped = input.length - 1 - i;
            if (skipped > 0) {
              filteredDelta += skipped;
            }
            this.buffer = '<';
          } else {
            filteredDelta += input.length - i;
          }
          break;
        }

        // Everything up to '</' is inside the thinking block
        filteredDelta += closeIdx - i;

        const closeBracket = input.indexOf('>', closeIdx);
        if (closeBracket === -1) {
          const tail = input.slice(closeIdx);
          if (this._couldBeClosingTagPrefix(tail, this.insideTag)) {
            this.buffer = tail;
            break;
          }
          filteredDelta += 2; // count '</'
          i = closeIdx + 2;
          continue;
        }

        const closingName = input.slice(closeIdx + 2, closeBracket).trim().toLowerCase();
        if (closingName === this.insideTag) {
          this.insideTag = null;
          i = closeBracket + 1;
        } else {
          filteredDelta += closeBracket + 1 - closeIdx;
          i = closeBracket + 1;
        }
      }
    }

    this.filteredChars += filteredDelta;
    return { text: output, filteredDelta };
  }

  /**
   * Flush any remaining buffered text at the end of the stream.
   * @returns {{ text: string, filteredDelta: number }}
   */
  flush() {
    if (!this.buffer) {
      return { text: '', filteredDelta: 0 };
    }
    const remaining = this.buffer;
    this.buffer = '';
    if (this.insideTag !== null) {
      this.filteredChars += remaining.length;
      return { text: '', filteredDelta: remaining.length };
    }
    return { text: remaining, filteredDelta: 0 };
  }

  _couldBeOpeningTagPrefix(tail) {
    if (tail.length > 32) return false;
    const lower = tail.toLowerCase();
    return this.tags.some((t) => `<${t}`.startsWith(lower) || lower.startsWith(`<${t} `));
  }

  _couldBeClosingTagPrefix(tail, tag) {
    if (tail.length > 32) return false;
    return `</${tag}>`.startsWith(tail.toLowerCase());
  }
}

/**
 * Stateful filter session for a single HTTP response (streaming SSE or non-streaming JSON).
 */
export class ThinkingFilterSession {
  /**
   * @param {object} [options]
   * @param {boolean} [options.filterInlineTags=true]
   * @param {string[]} [options.inlineTags]
   * @param {(stats: FilterStats) => void} [options.onProgress]
   */
  constructor(options = {}) {
    this.filterInlineTags = options.filterInlineTags !== false;
    this.tagFilter = new TagStreamFilter(options.inlineTags || DEFAULT_INLINE_TAGS);
    this.onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    // Anthropic streaming block indices that belong to thinking/redacted_thinking
    this.anthropicThinkingIndices = new Set();

    this.stats = {
      filteredChars: 0,
      filteredChunks: 0,
      hasReceivedThinking: false,
      hasReceivedContent: false,
      providerHint: null,
    };
  }

  _recordThinking(charCount, providerHint) {
    const count = Math.max(0, charCount || 0);
    this.stats.filteredChars += count;
    this.stats.filteredChunks += 1;
    this.stats.hasReceivedThinking = true;
    if (providerHint && !this.stats.providerHint) {
      this.stats.providerHint = providerHint;
    }
    this._emitProgress();
  }

  _recordContent(text) {
    if (text && text.length > 0) {
      this.stats.hasReceivedContent = true;
      this._emitProgress();
    }
  }

  _emitProgress() {
    if (this.onProgress) {
      this.onProgress({ ...this.stats });
    }
  }

  /**
   * Filter text through the inline tag state machine if enabled.
   * @param {string} text
   * @returns {string}
   */
  _filterText(text) {
    if (typeof text !== 'string' || !this.filterInlineTags) {
      if (typeof text === 'string' && text.length > 0) {
        this._recordContent(text);
      }
      return text;
    }
    const { text: clean, filteredDelta } = this.tagFilter.push(text);
    if (filteredDelta > 0) {
      this._recordThinking(filteredDelta, 'inline-tag');
    }
    if (clean.length > 0) {
      this._recordContent(clean);
    }
    return clean;
  }

  /**
   * Filter a parsed JSON payload (either a single SSE `data:` JSON object or a full non-streaming response).
   * Mutates a shallow-cloned copy and returns `{ payload, dropEvent }`.
   *
   * @param {any} data
   * @param {string | null} [sseEventName]
   * @returns {{ payload: any, dropEvent: boolean }}
   */
  filterPayload(data, sseEventName = null) {
    if (!data || typeof data !== 'object') {
      return { payload: data, dropEvent: false };
    }

    // 1. Anthropic SSE streaming events
    if (this._isAnthropicEvent(data, sseEventName)) {
      return this._filterAnthropicStreamEvent(data);
    }

    // 2. Anthropic non-streaming response
    if (data.type === 'message' && Array.isArray(data.content)) {
      return { payload: this._filterAnthropicMessage(data), dropEvent: false };
    }

    // 3. Google Gemini (streaming & non-streaming)
    if (Array.isArray(data.candidates)) {
      return { payload: this._filterGeminiPayload(data), dropEvent: false };
    }

    // 4. OpenAI / OpenAI-compatible (Chat Completions streaming & non-streaming)
    if (Array.isArray(data.choices)) {
      return { payload: this._filterOpenAIPayload(data), dropEvent: false };
    }

    // 5. Fallback: top-level reasoning fields (e.g. custom endpoints)
    const cloned = { ...data };
    for (const key of ['reasoning_content', 'reasoning', 'thinking', 'thought']) {
      if (typeof cloned[key] === 'string' && cloned[key].length > 0) {
        this._recordThinking(cloned[key].length, 'custom');
        delete cloned[key];
      }
    }
    if (typeof cloned.content === 'string') {
      cloned.content = this._filterText(cloned.content);
    }
    return { payload: cloned, dropEvent: false };
  }

  _isAnthropicEvent(data, sseEventName) {
    const type = data.type || sseEventName;
    return (
      type === 'content_block_start' ||
      type === 'content_block_delta' ||
      type === 'content_block_stop' ||
      type === 'message_start' ||
      type === 'message_delta' ||
      type === 'message_stop'
    );
  }

  _filterAnthropicStreamEvent(data) {
    const type = data.type;
    const index = data.index;

    if (type === 'content_block_start') {
      const blockType = data.content_block?.type;
      if (blockType === 'thinking' || blockType === 'redacted_thinking') {
        if (typeof index === 'number') {
          this.anthropicThinkingIndices.add(index);
        }
        const initialText = data.content_block?.thinking || '';
        this._recordThinking(initialText.length, 'anthropic');
        return { payload: null, dropEvent: true };
      }
      if (blockType === 'text' && typeof data.content_block?.text === 'string') {
        const cloned = structuredClone(data);
        cloned.content_block.text = this._filterText(cloned.content_block.text);
        return { payload: cloned, dropEvent: false };
      }
      return { payload: data, dropEvent: false };
    }

    if (type === 'content_block_delta') {
      const deltaType = data.delta?.type;
      if (
        (typeof index === 'number' && this.anthropicThinkingIndices.has(index)) ||
        deltaType === 'thinking_delta' ||
        deltaType === 'signature_delta'
      ) {
        const thinkingText = data.delta?.thinking || data.delta?.signature || '';
        this._recordThinking(thinkingText.length, 'anthropic');
        return { payload: null, dropEvent: true };
      }

      if (deltaType === 'text_delta' && typeof data.delta?.text === 'string') {
        const cloned = structuredClone(data);
        cloned.delta.text = this._filterText(cloned.delta.text);
        return { payload: cloned, dropEvent: false };
      }

      return { payload: data, dropEvent: false };
    }

    if (type === 'content_block_stop') {
      if (typeof index === 'number' && this.anthropicThinkingIndices.has(index)) {
        this.anthropicThinkingIndices.delete(index);
        return { payload: null, dropEvent: true };
      }
      return { payload: data, dropEvent: false };
    }

    return { payload: data, dropEvent: false };
  }

  _filterAnthropicMessage(data) {
    const cloned = structuredClone(data);
    const filteredContent = [];

    for (const block of cloned.content) {
      if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
        const len = (block.thinking || block.data || '').length;
        this._recordThinking(len, 'anthropic');
        continue;
      }
      if (block?.type === 'text' && typeof block.text === 'string') {
        block.text = this._filterText(block.text);
      }
      filteredContent.push(block);
    }

    cloned.content = filteredContent;
    return cloned;
  }

  _filterGeminiPayload(data) {
    const cloned = structuredClone(data);
    for (const candidate of cloned.candidates) {
      const parts = candidate?.content?.parts;
      if (!Array.isArray(parts)) continue;

      const cleanParts = [];
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (part.thought === true) {
          this._recordThinking((part.text || '').length, 'gemini');
          continue;
        }
        const nextPart = { ...part };
        if ('thoughtSignature' in nextPart) {
          delete nextPart.thoughtSignature;
        }
        if (typeof nextPart.text === 'string') {
          nextPart.text = this._filterText(nextPart.text);
        }
        cleanParts.push(nextPart);
      }
      candidate.content.parts = cleanParts;
    }
    return cloned;
  }

  _filterOpenAIPayload(data) {
    const cloned = structuredClone(data);
    const reasoningKeys = ['reasoning_content', 'reasoning', 'thinking', 'thought'];

    for (const choice of cloned.choices) {
      if (!choice || typeof choice !== 'object') continue;

      for (const containerKey of ['delta', 'message']) {
        const container = choice[containerKey];
        if (!container || typeof container !== 'object') continue;

        for (const rKey of reasoningKeys) {
          if (typeof container[rKey] === 'string') {
            if (container[rKey].length > 0) {
              this._recordThinking(container[rKey].length, 'openai');
            }
            delete container[rKey];
          } else if (container[rKey] !== undefined && container[rKey] !== null) {
            this._recordThinking(JSON.stringify(container[rKey]).length, 'openai');
            delete container[rKey];
          }
        }

        if (Array.isArray(container.reasoning_details)) {
          const len = JSON.stringify(container.reasoning_details).length;
          this._recordThinking(len, 'openai');
          delete container.reasoning_details;
        }

        if (typeof container.content === 'string') {
          container.content = this._filterText(container.content);
        }
      }

      // Some OpenAI-compatible providers put reasoning directly on choice
      for (const rKey of reasoningKeys) {
        if (typeof choice[rKey] === 'string') {
          if (choice[rKey].length > 0) {
            this._recordThinking(choice[rKey].length, 'openai');
          }
          delete choice[rKey];
        }
      }
    }

    return cloned;
  }
}

/**
 * Create a TransformStream (or ReadableStream wrapper) that filters an SSE Response body.
 *
 * @param {ReadableStream<Uint8Array>} bodyStream
 * @param {ThinkingFilterSession} session
 * @param {{ onComplete?: (stats: any) => void }} [callbacks]
 * @returns {ReadableStream<Uint8Array>}
 */
export function createFilteredSseStream(bodyStream, session, callbacks = {}) {
  const reader = bodyStream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let lineBuffer = '';
  let currentEvent = null;

  const processLines = (lines, controller) => {
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, '');

      if (line === '') {
        // End of SSE block
        if (currentEvent !== null) {
          currentEvent = null;
        }
        controller.enqueue(encoder.encode('\n'));
        continue;
      }

      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
        // Defer emitting event: until we know data: isn't dropped, or emit for non-thinking events
        // For Anthropic, we only know on data:, so we hold event line briefly in currentEvent
        continue;
      }

      if (line.startsWith('data:')) {
        const dataStr = line.slice(5).trimStart();
        if (dataStr === '[DONE]') {
          if (currentEvent) {
            controller.enqueue(encoder.encode(`event: ${currentEvent}\n`));
            currentEvent = null;
          }
          controller.enqueue(encoder.encode('data: [DONE]\n'));
          continue;
        }

        try {
          const parsed = JSON.parse(dataStr);
          const { payload, dropEvent } = session.filterPayload(parsed, currentEvent);
          if (dropEvent) {
            currentEvent = null;
            continue;
          }
          if (currentEvent) {
            controller.enqueue(encoder.encode(`event: ${currentEvent}\n`));
            currentEvent = null;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n`));
        } catch {
          // Not valid JSON, pass through untouched
          if (currentEvent) {
            controller.enqueue(encoder.encode(`event: ${currentEvent}\n`));
            currentEvent = null;
          }
          controller.enqueue(encoder.encode(`${line}\n`));
        }
        continue;
      }

      // Comments (:) or other SSE fields (id:, retry:)
      if (currentEvent) {
        controller.enqueue(encoder.encode(`event: ${currentEvent}\n`));
        currentEvent = null;
      }
      controller.enqueue(encoder.encode(`${line}\n`));
    }
  };

  return new ReadableStream({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            lineBuffer += tail;
            if (lineBuffer.length > 0) {
              processLines(lineBuffer.split('\n'), controller);
              lineBuffer = '';
            }
            session.tagFilter.flush();
            if (typeof callbacks.onComplete === 'function') {
              callbacks.onComplete({ ...session.stats });
            }
            controller.close();
            break;
          }

          lineBuffer += decoder.decode(value, { stream: true });
          const parts = lineBuffer.split('\n');
          lineBuffer = parts.pop() ?? '';
          if (parts.length > 0) {
            processLines(parts, controller);
          }
        }
      } catch (err) {
        if (typeof callbacks.onComplete === 'function') {
          callbacks.onComplete({ ...session.stats, error: err });
        }
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
