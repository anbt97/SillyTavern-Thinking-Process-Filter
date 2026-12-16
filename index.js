import {
  DEFAULT_INLINE_TAGS,
  ThinkingFilterSession,
  createFilteredSseStream,
} from './lib/thinking-filter.js';

const MODULE_NAME = 'thinking_filter';

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  filterInlineTags: true,
  inlineTagsText: DEFAULT_INLINE_TAGS.join(', '),
});

const GENERATION_URL_PATTERNS = [
  '/api/backends/chat-completions/generate',
  '/api/backends/text-completions/generate',
  '/v1/chat/completions',
  '/chat/completions',
  '/v1/messages',
  'streamGenerateContent',
  'generateContent',
];

function getContextSafe() {
  return window.SillyTavern?.getContext?.() || null;
}

function getSettings() {
  const ctx = getContextSafe();
  if (!ctx?.extensionSettings) {
    return { ...DEFAULT_SETTINGS };
  }
  if (!ctx.extensionSettings[MODULE_NAME]) {
    ctx.extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
  }
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(ctx.extensionSettings[MODULE_NAME], key)) {
      ctx.extensionSettings[MODULE_NAME][key] = DEFAULT_SETTINGS[key];
    }
  }
  return ctx.extensionSettings[MODULE_NAME];
}

function saveSettings() {
  const ctx = getContextSafe();
  ctx?.saveSettingsDebounced?.();
}

function parseInlineTags(tagsText) {
  return String(tagsText || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function isGenerationRequest(url, config) {
  if (!url || typeof url !== 'string') return false;
  const method = (config?.method || 'GET').toUpperCase();
  if (method !== 'POST') return false;
  return GENERATION_URL_PATTERNS.some((pattern) => url.includes(pattern));
}

/* -------------------------------------------------------------------------- */
/*                           Fetch Response Interceptor                       */
/* -------------------------------------------------------------------------- */

function wrapResponseWithMeta(bodyOrText, originalResponse, headers) {
  const wrapped = new Response(bodyOrText, {
    status: originalResponse.status,
    statusText: originalResponse.statusText,
    headers,
  });
  if (originalResponse.url) {
    try {
      Object.defineProperty(wrapped, 'url', { value: originalResponse.url });
    } catch {
      // Ignore if non-configurable in this environment
    }
  }
  return wrapped;
}

function installFetchInterceptor() {
  if (window.__stThinkingFilterInstalled) return;
  window.__stThinkingFilterInstalled = true;

  const originalFetch = window.fetch.bind(window);

  window.fetch = async function (...args) {
    const [resource, config] = args;
    const url = typeof resource === 'string' ? resource : resource?.url;
    const settings = getSettings();

    // Never modify outgoing request parameters; pass args straight through.
    if (!settings.enabled || !isGenerationRequest(url, config)) {
      return originalFetch(...args);
    }

    const response = await originalFetch(...args);
    if (!response.ok) {
      return response;
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const session = new ThinkingFilterSession({
      filterInlineTags: settings.filterInlineTags,
      inlineTags: parseInlineTags(settings.inlineTagsText),
    });

    // Case 1: Streaming SSE
    if (contentType.includes('text/event-stream') && response.body) {
      const filteredStream = createFilteredSseStream(response.body, session);
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      return wrapResponseWithMeta(filteredStream, response, headers);
    }

    // Case 2: Non-streaming JSON
    if (contentType.includes('application/json')) {
      try {
        const rawText = await response.text();
        const parsed = JSON.parse(rawText);
        const { payload } = session.filterPayload(parsed);

        const headers = new Headers(response.headers);
        headers.delete('content-length');
        return wrapResponseWithMeta(JSON.stringify(payload), response, headers);
      } catch {
        return response;
      }
    }

    return response;
  };
}

/* -------------------------------------------------------------------------- */
/*                     Defensive Message & Storage Cleanup                    */
/* -------------------------------------------------------------------------- */

function registerDefensiveEventHooks() {
  const ctx = getContextSafe();
  if (!ctx?.eventSource || !ctx?.event_types) return;

  const { eventSource, event_types } = ctx;

  const stripSavedReasoning = (messageId) => {
    const settings = getSettings();
    if (!settings.enabled) return;
    if (messageId === undefined || messageId === null) return;

    const currentCtx = getContextSafe();
    const msg = currentCtx?.chat?.[messageId];
    if (msg?.extra) {
      for (const key of ['reasoning', 'reasoning_duration', 'reasoning_type']) {
        if (key in msg.extra) {
          delete msg.extra[key];
        }
      }
    }

    const activeSwipeExtra = msg?.swipe_info?.[msg?.swipe_id]?.extra;
    if (activeSwipeExtra) {
      for (const key of ['reasoning', 'reasoning_duration', 'reasoning_type']) {
        if (key in activeSwipeExtra) {
          delete activeSwipeExtra[key];
        }
      }
    }

    // Never .remove() .mes_reasoning_details from the DOM: SillyTavern's swipe/render
    // logic expects the element to remain in the message template. Clear & hide instead.
    const mesEl = document.querySelector(`.mes[mesid="${messageId}"] .mes_reasoning_details`);
    if (mesEl) {
      mesEl.removeAttribute('open');
      mesEl.dataset.hasContent = 'false';
      const contentEl = mesEl.querySelector('.mes_reasoning');
      if (contentEl) {
        contentEl.textContent = '';
      }
    }
  };

  if (event_types.MESSAGE_RECEIVED) {
    eventSource.on(event_types.MESSAGE_RECEIVED, stripSavedReasoning);
  }
  if (event_types.MESSAGE_UPDATED) {
    eventSource.on(event_types.MESSAGE_UPDATED, stripSavedReasoning);
  }
}

/* -------------------------------------------------------------------------- */
/*                             Extension Settings UI                          */
/* -------------------------------------------------------------------------- */

async function loadSettingsUI() {
  const settings = getSettings();
  const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (!container) return;

  const baseUrl = new URL('.', import.meta.url).href;
  try {
    const resp = await fetch(`${baseUrl}settings.html`);
    if (!resp.ok) return;
    const html = await resp.text();
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    container.appendChild(wrapper.firstElementChild);
  } catch (err) {
    console.warn('[Thinking Filter] Failed to load settings.html:', err);
    return;
  }

  const enabledEl = document.getElementById('st_tf_enabled');
  const inlineEl = document.getElementById('st_tf_filter_inline');
  const tagsEl = document.getElementById('st_tf_inline_tags');

  if (enabledEl) {
    enabledEl.checked = settings.enabled;
    enabledEl.addEventListener('change', () => {
      settings.enabled = enabledEl.checked;
      saveSettings();
    });
  }

  if (inlineEl) {
    inlineEl.checked = settings.filterInlineTags;
    inlineEl.addEventListener('change', () => {
      settings.filterInlineTags = inlineEl.checked;
      saveSettings();
    });
  }

  if (tagsEl) {
    tagsEl.value = settings.inlineTagsText;
    tagsEl.addEventListener('input', () => {
      settings.inlineTagsText = tagsEl.value;
      saveSettings();
    });
  }
}

/* -------------------------------------------------------------------------- */
/*                                 Bootstrap                                  */
/* -------------------------------------------------------------------------- */

installFetchInterceptor();

if (typeof window.jQuery === 'function') {
  window.jQuery(async () => {
    registerDefensiveEventHooks();
    await loadSettingsUI();
  });
} else {
  document.addEventListener('DOMContentLoaded', async () => {
    registerDefensiveEventHooks();
    await loadSettingsUI();
  });
}
