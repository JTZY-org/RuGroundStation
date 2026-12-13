// Zero-dependency browser client for Gemini Robotics-ER 2:
// - REST generateContent (gemini-robotics-er-2-preview) with multi-turn Function Calling & thoughtSignature preservation
// - Live API WebSocket BidiGenerateContent (gemini-robotics-er-2-streaming-preview) with streaming JPEG + async Tool Calling

export const DEFAULT_ER2_BASE_URL = 'https://generativelanguage.googleapis.com';
export const DEFAULT_ER2_REST_MODEL = 'gemini-robotics-er-2-preview';
export const DEFAULT_ER2_LIVE_MODEL = 'gemini-robotics-er-2-streaming-preview';

export const normalizeBaseUrl = (url) => {
  const trimmed = String(url || DEFAULT_ER2_BASE_URL).trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_ER2_BASE_URL;
};

export const deriveWsBaseUrl = (httpBaseUrl, explicitWsUrl = '') => {
  const custom = String(explicitWsUrl || '').trim().replace(/\/+$/, '');
  if (custom) return custom;
  const base = normalizeBaseUrl(httpBaseUrl);
  if (base.startsWith('https://')) return 'wss://' + base.slice('https://'.length);
  if (base.startsWith('http://')) return 'ws://' + base.slice('http://'.length);
  return 'wss://generativelanguage.googleapis.com';
};

export async function generateEr2Content({
  apiKey,
  baseUrl = DEFAULT_ER2_BASE_URL,
  model = DEFAULT_ER2_REST_MODEL,
  contents,
  systemInstruction,
  toolDeclarations,
  temperature = 0.2,
  thinkingBudget,
  signal,
  fetchImpl = globalThis.fetch
}) {
  if (!apiKey || !String(apiKey).trim()) {
    throw new Error('请先在 ER 2 配置中填写 Gemini API Key');
  }

  const root = normalizeBaseUrl(baseUrl);
  const endpoint = `${root}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const body = {
    contents,
    generationConfig: {
      temperature
    }
  };

  if (Number.isFinite(Number(thinkingBudget)) && Number(thinkingBudget) >= 0) {
    body.generationConfig.thinkingConfig = {
      thinkingBudget: Math.round(Number(thinkingBudget))
    };
  }

  if (systemInstruction) {
    body.systemInstruction = {
      parts: [{ text: systemInstruction }]
    };
  }

  if (Array.isArray(toolDeclarations) && toolDeclarations.length > 0) {
    body.tools = [{ functionDeclarations: toolDeclarations }];
  }

  const reqStart = performance.now();
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': String(apiKey).trim()
    },
    body: JSON.stringify(body),
    signal
  });

  const rawText = await res.text();
  const apiMs = Math.round(performance.now() - reqStart);
  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const errMsg = json?.error?.message || rawText.slice(0, 240) || `HTTP ${res.status}`;
    const err = new Error(`ER 2 API 请求失败 (${res.status}): ${errMsg}`);
    err.status = res.status;
    err.response = json;
    throw err;
  }

  const candidate = json?.candidates?.[0];
  // Preserve full parts (including thoughtSignature!) for multi-turn Gemini 3.x / ER 2 tool calling.
  const modelContent = candidate?.content || { role: 'model', parts: [] };
  const parts = Array.isArray(modelContent.parts) ? modelContent.parts : [];

  const textParts = [];
  const functionCalls = [];
  for (const part of parts) {
    if (typeof part?.text === 'string' && !part?.thought) {
      textParts.push(part.text);
    }
    if (part?.functionCall) {
      functionCalls.push(part.functionCall);
    }
  }

  return {
    raw: json,
    modelContent,
    parts,
    text: textParts.join('\n').trim(),
    functionCalls,
    finishReason: candidate?.finishReason || 'UNKNOWN',
    usage: json?.usageMetadata || null,
    modelVersion: json?.modelVersion || model,
    apiMs
  };
}

export async function testEr2Connection({
  apiKey,
  baseUrl = DEFAULT_ER2_BASE_URL,
  model = DEFAULT_ER2_REST_MODEL,
  signal,
  fetchImpl = globalThis.fetch
}) {
  const startedAt = Date.now();
  const result = await generateEr2Content({
    apiKey,
    baseUrl,
    model,
    contents: [{ role: 'user', parts: [{ text: 'Reply with exactly: ER2_OK' }] }],
    temperature: 0,
    signal,
    fetchImpl
  });
  return {
    ok: true,
    latencyMs: Date.now() - startedAt,
    reply: result.text,
    modelVersion: result.modelVersion,
    usage: result.usage
  };
}

// Lightweight Live API WebSocket client for gemini-robotics-er-2-streaming-preview
export class GeminiEr2LiveSession {
  constructor({
    apiKey,
    baseUrl = DEFAULT_ER2_BASE_URL,
    wsBaseUrl = '',
    model = DEFAULT_ER2_LIVE_MODEL,
    thinkingBudget = 0,
    systemInstruction = '',
    toolDeclarations = [],
    onReady,
    onText,
    onInputTranscript,
    onToolCall,
    onToolCallCancellation,
    onTurnComplete,
    onInterrupted,
    onGoAway,
    onError,
    onClose,
    WebSocketImpl = globalThis.WebSocket
  }) {
    this.apiKey = String(apiKey || '').trim();
    this.wsRoot = deriveWsBaseUrl(baseUrl, wsBaseUrl);
    this.model = model;
    this.thinkingBudget = thinkingBudget;
    this.systemInstruction = systemInstruction;
    this.toolDeclarations = toolDeclarations;
    this.onReady = onReady;
    this.onText = onText;
    this.onInputTranscript = onInputTranscript;
    this.onToolCall = onToolCall;
    this.onToolCallCancellation = onToolCallCancellation;
    this.onTurnComplete = onTurnComplete;
    this.onInterrupted = onInterrupted;
    this.onGoAway = onGoAway;
    this.onError = onError;
    this.onClose = onClose;
    this.WebSocketImpl = WebSocketImpl;
    this.ws = null;
    this.isSetupDone = false;
  }

  connect() {
    if (!this.apiKey) {
      throw new Error('请先填写 Gemini API Key');
    }
    const url = `${this.wsRoot}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(this.apiKey)}`;
    const ws = new this.WebSocketImpl(url);
    this.ws = ws;
    this.isSetupDone = false;

    ws.onopen = () => {
      const generationConfig = {
        responseModalities: ['TEXT']
      };
      if (Number.isFinite(Number(this.thinkingBudget)) && Number(this.thinkingBudget) >= 0) {
        generationConfig.thinkingConfig = {
          thinkingBudget: Math.round(Number(this.thinkingBudget))
        };
      }
      const setupMsg = {
        setup: {
          model: `models/${this.model}`,
          generationConfig,
          inputAudioTranscription: {},
          systemInstruction: this.systemInstruction
            ? { parts: [{ text: this.systemInstruction }] }
            : undefined,
          tools: this.toolDeclarations?.length
            ? [{ functionDeclarations: this.toolDeclarations }]
            : undefined
        }
      };
      ws.send(JSON.stringify(setupMsg));
    };

    ws.onmessage = async (event) => {
      try {
        const text = typeof event.data === 'string'
          ? event.data
          : (event.data instanceof Blob ? await event.data.text() : new TextDecoder().decode(event.data));
        const msg = JSON.parse(text);

        if (msg.error && this.onError) {
          this.onError(new Error(msg.error.message || JSON.stringify(msg.error)));
        }

        if (msg.goAway && this.onGoAway) {
          this.onGoAway(msg.goAway);
        }

        if (msg.setupComplete) {
          this.isSetupDone = true;
          if (this.onReady) this.onReady();
          return;
        }

        if (msg.toolCall?.functionCalls?.length) {
          if (this.onToolCall) this.onToolCall(msg.toolCall.functionCalls);
        }

        if (msg.toolCallCancellation?.ids?.length && this.onToolCallCancellation) {
          this.onToolCallCancellation(msg.toolCallCancellation.ids);
        }

        const inTranscript = msg.serverContent?.inputTranscription?.text;
        if (inTranscript && this.onInputTranscript) {
          this.onInputTranscript(inTranscript);
        }

        if (msg.serverContent?.interrupted && this.onInterrupted) {
          this.onInterrupted();
        }

        // gemini-robotics-er-2-streaming-preview 可能把文本回复放在 modelTurn.parts 或 outputTranscription.text
        let chunk = '';
        const parts = msg.serverContent?.modelTurn?.parts;
        if (Array.isArray(parts)) {
          chunk = parts
            .filter((p) => typeof p?.text === 'string' && !p?.thought)
            .map((p) => p.text)
            .join('');
        }
        if (!chunk) {
          const outTranscript = msg.serverContent?.outputTranscription?.text;
          if (typeof outTranscript === 'string' && outTranscript) {
            chunk = outTranscript;
          }
        }
        if (chunk && this.onText) this.onText(chunk);

        if (msg.serverContent?.turnComplete) {
          if (this.onTurnComplete) this.onTurnComplete(msg.usageMetadata || null);
        }
      } catch (err) {
        if (this.onError) this.onError(err);
      }
    };

    ws.onerror = (err) => {
      if (this.onError) this.onError(err instanceof Error ? err : new Error('Live API WebSocket 连接异常'));
    };

    ws.onclose = (ev) => {
      this.isSetupDone = false;
      if (this.onClose) this.onClose(ev);
    };
  }

  sendVideoFrame(base64Jpeg) {
    if (!this.ws || this.ws.readyState !== 1 || !this.isSetupDone || !base64Jpeg) return false;
    // 高帧率背压保护：若 WS 发送缓冲区积压 > 256KB 则跳过本帧，避免弱网堆积导致延迟雪崩
    if (typeof this.ws.bufferedAmount === 'number' && this.ws.bufferedAmount > 262144) return false;
    this.ws.send(JSON.stringify({
      realtimeInput: {
        video: { mimeType: 'image/jpeg', data: base64Jpeg }
      }
    }));
    return true;
  }

  sendAudioChunk(base64Pcm16k) {
    if (!this.ws || this.ws.readyState !== 1 || !this.isSetupDone || !base64Pcm16k) return false;
    this.ws.send(JSON.stringify({
      realtimeInput: {
        audio: { mimeType: 'audio/pcm;rate=16000', data: base64Pcm16k }
      }
    }));
    return true;
  }

  sendAudioStreamEnd() {
    if (!this.ws || this.ws.readyState !== 1 || !this.isSetupDone) return false;
    this.ws.send(JSON.stringify({
      realtimeInput: { audioStreamEnd: true }
    }));
    return true;
  }

  sendUserText(text) {
    if (!this.ws || this.ws.readyState !== 1 || !this.isSetupDone) return false;
    this.ws.send(JSON.stringify({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true
      }
    }));
    return true;
  }

  // 静默注入实时遥测/状态上下文（turnComplete=false 不触发模型主动打断或多余回复）
  sendSilentContext(text) {
    if (!this.ws || this.ws.readyState !== 1 || !this.isSetupDone || !text) return false;
    this.ws.send(JSON.stringify({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: false
      }
    }));
    return true;
  }

  sendToolResponses(functionResponses) {
    if (!this.ws || this.ws.readyState !== 1 || !this.isSetupDone) return false;
    this.ws.send(JSON.stringify({
      toolResponse: {
        functionResponses
      }
    }));
    return true;
  }

  close() {
    this.isSetupDone = false;
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }
}
