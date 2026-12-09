import { useState, useRef, useCallback, useEffect } from 'react';
import {
  ER2_SYSTEM_INSTRUCTION,
  ER2_TOOL_DECLARATIONS,
  buildHoverStopPayload
} from '../utils/er2Protocol';
import {
  DEFAULT_ER2_BASE_URL,
  DEFAULT_ER2_LIVE_MODEL,
  DEFAULT_ER2_REST_MODEL,
  GeminiEr2LiveSession,
  testEr2Connection
} from '../utils/geminiEr2Client';
import {
  AGENT_PHASES,
  Er2ActionWaiter,
  executeEr2ToolCall,
  extractEr2Annotations,
  runEr2RestTask
} from '../utils/er2AgentCore';
import {
  LiveMicStreamer,
  cancelBrowserTts,
  speakBrowserTts
} from '../utils/liveAudioCapture';

const STORAGE_KEY = 'ru_er2_config';

const getDefaultEnvApiKey = () => {
  try {
    return import.meta.env?.VITE_GEMINI_API_KEY || '';
  } catch {
    return '';
  }
};

const loadInitialConfig = () => {
  const defaults = {
    configVersion: 2,
    apiKey: getDefaultEnvApiKey(),
    mode: 'rest', // 'rest' | 'live'
    model: DEFAULT_ER2_REST_MODEL,
    liveModel: DEFAULT_ER2_LIVE_MODEL,
    baseUrl: DEFAULT_ER2_BASE_URL,
    wsBaseUrl: '',
    frameFps: 1,
    allowAiTakeoff: false,
    thinkingBudget: 0
  };
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return defaults;
    const parsed = JSON.parse(saved);
    const migratedThinking = (!parsed.configVersion || parsed.configVersion < 2) && parsed.thinkingBudget === 1024
      ? 0
      : parsed.thinkingBudget;
    return {
      ...defaults,
      ...parsed,
      configVersion: 2,
      thinkingBudget: migratedThinking ?? 0,
      apiKey: parsed.apiKey || defaults.apiKey
    };
  } catch {
    return defaults;
  }
};

export function useEr2Agent({
  isConnected,
  sendCmd31Payload,
  captureFrame,
  getTelemetrySnapshot,
  onAnnotationUpdate
}) {
  const [config, setConfig] = useState(loadInitialConfig);
  const [phase, setPhase] = useState(AGENT_PHASES.IDLE);
  const [activeSkillId, setActiveSkillId] = useState(0);
  const [messages, setMessages] = useState([]);
  const [liveConnected, setLiveConnected] = useState(false);
  const [liveConnecting, setLiveConnecting] = useState(false);
  const [liveMicOn, setLiveMicOn] = useState(false);
  const [liveMicLevel, setLiveMicLevel] = useState(0);
  const [liveFramesSent, setLiveFramesSent] = useState(0);
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [testState, setTestState] = useState({ testing: false, ok: null, detail: '' });

  const waiterRef = useRef(new Er2ActionWaiter());
  const abortRef = useRef(null);
  const historyRef = useRef([]);
  const liveSessionRef = useRef(null);
  const liveFrameTimerRef = useRef(null);
  const liveMicRef = useRef(null);
  const liveStreamMsgIdRef = useRef(null);
  const liveStreamBufRef = useRef('');
  const liveTurnStartRef = useRef(0);
  const liveFirstTokenMsRef = useRef(null);
  const ttsEnabledRef = useRef(ttsEnabled);
  ttsEnabledRef.current = ttsEnabled;
  const configRef = useRef(config);
  configRef.current = config;

  const isRunning =
    phase === AGENT_PHASES.THINKING ||
    phase === AGENT_PHASES.EXECUTING ||
    phase === AGENT_PHASES.WAITING_ARRIVAL ||
    phase === AGENT_PHASES.OBSERVING;

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    } catch {
      // ignore storage quota errors
    }
  }, [config]);

  const formatTimeMs = () => {
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const ms = String(d.getMilliseconds()).padStart(3, '0');
    return `${hh}:${mm}:${ss}.${ms}`;
  };

  const appendMessage = useCallback((entry) => {
    setMessages((prev) => [
      ...prev.slice(-79),
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, time: formatTimeMs(), ...entry }
    ]);
  }, []);

  const updateConfig = useCallback((patch) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleActionStatus = useCallback((receipt) => {
    waiterRef.current.onActionStatus(receipt);
  }, []);

  const stopLiveMic = useCallback(() => {
    if (liveMicRef.current) {
      liveMicRef.current.stop();
      liveMicRef.current = null;
    }
    if (liveSessionRef.current) {
      liveSessionRef.current.sendAudioStreamEnd();
    }
    setLiveMicOn(false);
    setLiveMicLevel(0);
  }, []);

  const stopLiveSession = useCallback(() => {
    stopLiveMic();
    cancelBrowserTts();
    if (liveFrameTimerRef.current) {
      clearInterval(liveFrameTimerRef.current);
      liveFrameTimerRef.current = null;
    }
    if (liveSessionRef.current) {
      liveSessionRef.current.close();
      liveSessionRef.current = null;
    }
    liveStreamMsgIdRef.current = null;
    liveStreamBufRef.current = '';
    setLiveConnected(false);
    setLiveConnecting(false);
    setLiveFramesSent(0);
  }, [stopLiveMic]);

  const toggleLiveMic = useCallback(async () => {
    if (liveMicOn) {
      stopLiveMic();
      return;
    }
    if (!liveSessionRef.current || !liveConnected) {
      appendMessage({ kind: 'system', level: 'warning', text: '请先点击「连接 Live」再开启实时麦克风。' });
      return;
    }
    const mic = new LiveMicStreamer({
      onAudioBase64: (b64) => {
        if (liveSessionRef.current) liveSessionRef.current.sendAudioChunk(b64);
      },
      onLevel: (lvl) => setLiveMicLevel(lvl),
      onError: (err) => appendMessage({ kind: 'system', level: 'danger', text: `麦克风错误: ${err?.message || err}` })
    });
    try {
      await mic.start();
      liveMicRef.current = mic;
      setLiveMicOn(true);
      appendMessage({ kind: 'system', level: 'info', text: '🎙️ 实时麦克风已开启（16kHz PCM 直推 Live API，直接说话即可对话）。' });
    } catch (err) {
      appendMessage({ kind: 'system', level: 'danger', text: err?.message || '无法开启麦克风' });
    }
  }, [appendMessage, liveConnected, liveMicOn, stopLiveMic]);

  // Pilot Override: abort AI loop WITHOUT overwriting the pilot's manual command
  const notifyPilotOverride = useCallback((sourceLabel = '飞手手动操作') => {
    const hadActive = Boolean(abortRef.current || isRunning);
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    waiterRef.current.cancel('pilot_override');
    if (hadActive) {
      setPhase(AGENT_PHASES.STOPPED);
      setActiveSkillId(0);
      appendMessage({ kind: 'system', level: 'warning', text: `飞手已接管（${sourceLabel}），AI 循环已自动暂停。` });
    }
  }, [appendMessage, isRunning]);

  // AI E-Stop: immediately abort AI loop AND send 0xCF 01 / 0xCF 02 hover stop
  const triggerEStop = useCallback((clearTargetLock = false) => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    waiterRef.current.cancel('estop');
    stopLiveSession();
    setPhase(AGENT_PHASES.STOPPED);
    setActiveSkillId(0);
    const payload = buildHoverStopPayload(clearTargetLock);
    const ok = sendCmd31Payload(payload, clearTargetLock ? 'AI E-Stop 急停悬停并清锁 (CF 02)' : 'AI E-Stop 急停悬停 (CF 01)');
    appendMessage({
      kind: 'system',
      level: 'danger',
      text: ok
        ? `已触发 AI 急停并下发 ${clearTargetLock ? '0xCF 02（悬停+清锁）' : '0xCF 01（悬停锁航向）'}！`
        : '已中断 AI 循环（GCS 未连接，未能下发 0xCF）。'
    });
  }, [appendMessage, sendCmd31Payload, stopLiveSession]);

  // Watchdog: pause AI if GCS link drops
  useEffect(() => {
    if (!isConnected && (abortRef.current || liveSessionRef.current)) {
      notifyPilotOverride('GCS :27015 链路断开');
      stopLiveSession();
    }
  }, [isConnected, notifyPilotOverride, stopLiveSession]);

  useEffect(() => {
    return () => {
      if (abortRef.current) abortRef.current.abort();
      waiterRef.current.cancel('unmount');
      stopLiveSession();
    };
  }, [stopLiveSession]);

  const startLiveSession = useCallback(() => {
    stopLiveSession();
    const cfg = configRef.current;
    if (!cfg.apiKey?.trim()) {
      appendMessage({ kind: 'system', level: 'danger', text: '请先在设置中填写 Gemini API Key' });
      return;
    }
    setLiveConnecting(true);
    const controller = new AbortController();
    abortRef.current = controller;

    const session = new GeminiEr2LiveSession({
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      wsBaseUrl: cfg.wsBaseUrl,
      model: cfg.liveModel || DEFAULT_ER2_LIVE_MODEL,
      thinkingBudget: cfg.thinkingBudget ?? 0,
      systemInstruction: ER2_SYSTEM_INSTRUCTION,
      toolDeclarations: ER2_TOOL_DECLARATIONS,
      onReady: () => {
        setLiveConnecting(false);
        setLiveConnected(true);
        setPhase(AGENT_PHASES.OBSERVING);
        appendMessage({
          kind: 'system',
          level: 'info',
          text: `Live API 已就绪 (${cfg.liveModel})，按 ${cfg.frameFps} FPS 持续推流中。可直接打字或点「🎤 开麦」实时对话！`
        });
        const sendOneFrame = () => {
          const frame = captureFrame ? captureFrame() : null;
          if (frame?.base64 && session.sendVideoFrame(frame.base64)) {
            setLiveFramesSent((c) => c + 1);
          }
        };
        sendOneFrame();
        const intervalMs = Math.max(500, Math.round(1000 / Math.max(0.5, Math.min(2, Number(cfg.frameFps) || 1))));
        liveFrameTimerRef.current = setInterval(sendOneFrame, intervalMs);
      },
      onInputTranscript: (transcript) => {
        const cleaned = String(transcript || '').trim();
        if (!cleaned) return;
        liveTurnStartRef.current = performance.now();
        liveFirstTokenMsRef.current = null;
        appendMessage({ kind: 'user', text: `🎙️ ${cleaned}` });
      },
      onText: (chunk) => {
        if (liveTurnStartRef.current > 0 && liveFirstTokenMsRef.current == null) {
          liveFirstTokenMsRef.current = Math.round(performance.now() - liveTurnStartRef.current);
        }
        liveStreamBufRef.current += chunk;
        const fullText = liveStreamBufRef.current;
        if (!liveStreamMsgIdRef.current) {
          const newId = `live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          liveStreamMsgIdRef.current = newId;
          setMessages((prev) => [
            ...prev.slice(-79),
            {
              id: newId,
              time: formatTimeMs(),
              kind: 'assistant',
              text: fullText,
              metrics: liveFirstTokenMsRef.current != null ? { apiMs: liveFirstTokenMsRef.current } : undefined
            }
          ]);
        } else {
          const targetId = liveStreamMsgIdRef.current;
          setMessages((prev) => prev.map((m) => (m.id === targetId ? { ...m, text: fullText } : m)));
        }
      },
      onTurnComplete: (usage) => {
        const fullText = liveStreamBufRef.current;
        const targetId = liveStreamMsgIdRef.current;
        const totalMs = liveTurnStartRef.current > 0 ? Math.round(performance.now() - liveTurnStartRef.current) : undefined;
        if (targetId && fullText) {
          setMessages((prev) => prev.map((m) => (
            m.id === targetId
              ? {
                  ...m,
                  metrics: {
                    apiMs: totalMs,
                    firstTokenMs: liveFirstTokenMsRef.current ?? undefined,
                    thoughtsTokens: usage?.thoughtsTokenCount ?? 0
                  }
                }
              : m
          )));
          const ann = extractEr2Annotations({ text: fullText, functionCalls: [] });
          if ((ann.points.length || ann.boxes.length) && onAnnotationUpdate) {
            onAnnotationUpdate({ ...ann, updatedAt: Date.now() });
          }
          if (ttsEnabledRef.current) {
            speakBrowserTts(fullText);
          }
        }
        liveStreamMsgIdRef.current = null;
        liveStreamBufRef.current = '';
        liveTurnStartRef.current = 0;
        liveFirstTokenMsRef.current = null;
      },
      onInterrupted: () => {
        cancelBrowserTts();
        liveStreamMsgIdRef.current = null;
        liveStreamBufRef.current = '';
      },
      onToolCall: async (calls) => {
        const responses = [];
        const callMs = liveTurnStartRef.current > 0 ? Math.round(performance.now() - liveTurnStartRef.current) : undefined;
        for (const call of calls) {
          appendMessage({
            kind: 'tool_call',
            name: call.name,
            args: call.args || {},
            metrics: callMs != null ? { apiMs: callMs } : undefined
          });
          const res = await executeEr2ToolCall({
            call,
            sendCmd31: sendCmd31Payload,
            waiter: waiterRef.current,
            getSnapshot: getTelemetrySnapshot,
            captureFrame,
            allowAiTakeoff: Boolean(configRef.current.allowAiTakeoff),
            onAnnotation: onAnnotationUpdate,
            onPhaseChange: (p, sid) => { setPhase(p); if (sid !== undefined) setActiveSkillId(sid); },
            signal: controller.signal
          });
          const { frame: _f, skipReobserve: _s, ...clean } = res;
          appendMessage({ kind: 'tool_result', name: call.name, result: clean });
          responses.push({ id: call.id, name: call.name, response: clean });
        }
        session.sendToolResponses(responses);
      },
      onError: (err) => {
        setLiveConnecting(false);
        appendMessage({ kind: 'system', level: 'danger', text: `Live API 错误: ${err?.message || err}` });
      },
      onClose: (ev) => {
        setLiveConnecting(false);
        setLiveConnected(false);
        stopLiveMic();
        if (liveFrameTimerRef.current) {
          clearInterval(liveFrameTimerRef.current);
          liveFrameTimerRef.current = null;
        }
        if (ev?.code && ev.code !== 1000) {
          appendMessage({
            kind: 'system',
            level: 'warning',
            text: `Live 连接已断开 (code=${ev.code}${ev.reason ? `, ${ev.reason}` : ''})`
          });
        }
      }
    });

    liveSessionRef.current = session;
    try {
      session.connect();
    } catch (err) {
      setLiveConnecting(false);
      appendMessage({ kind: 'system', level: 'danger', text: err.message });
    }
  }, [appendMessage, captureFrame, getTelemetrySnapshot, onAnnotationUpdate, sendCmd31Payload, stopLiveMic, stopLiveSession]);

  const sendPrompt = useCallback(async (rawText) => {
    const prompt = String(rawText || '').trim();
    if (!prompt) return;

    const cfg = configRef.current;
    if (!cfg.apiKey?.trim()) {
      appendMessage({ kind: 'system', level: 'danger', text: '请先在右上角「设置」中填入 Gemini API Key。' });
      return;
    }

    appendMessage({ kind: 'user', text: prompt });

    if (cfg.mode === 'live') {
      if (!liveSessionRef.current || !liveConnected) {
        appendMessage({ kind: 'system', level: 'warning', text: 'Live 会话未连接，请先点击顶部「连接 Live」按钮。' });
        return;
      }
      liveTurnStartRef.current = performance.now();
      liveFirstTokenMsRef.current = null;
      liveStreamMsgIdRef.current = null;
      liveStreamBufRef.current = '';
      // Push one fresh frame + telemetry snapshot right before text turn for instant grounding
      const frame = captureFrame ? captureFrame() : null;
      if (frame?.base64) liveSessionRef.current.sendVideoFrame(frame.base64);
      const snap = getTelemetrySnapshot ? getTelemetrySnapshot() : {};
      liveSessionRef.current.sendUserText(`${prompt}\n[Telemetry] ${JSON.stringify({ armed: snap.armed, alt_m: snap.altitude_m, yaw: snap.yaw_deg })}`);
      return;
    }

    if (abortRef.current) {
      abortRef.current.abort();
    }
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const outcome = await runEr2RestTask({
        prompt,
        history: historyRef.current.slice(-12),
        config: cfg,
        sendCmd31: sendCmd31Payload,
        waiter: waiterRef.current,
        getSnapshot: getTelemetrySnapshot,
        captureFrame,
        onEvent: (ev) => appendMessage(ev),
        onAnnotation: onAnnotationUpdate,
        onPhaseChange: (p, sid) => {
          setPhase(p);
          if (sid !== undefined) setActiveSkillId(sid);
        },
        signal: controller.signal
      });
      historyRef.current = outcome.contents.slice(-16);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        setPhase(AGENT_PHASES.STOPPED);
      } else {
        setPhase(AGENT_PHASES.ERROR);
        appendMessage({ kind: 'system', level: 'danger', text: err?.message || String(err) });
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setActiveSkillId(0);
    }
  }, [appendMessage, captureFrame, getTelemetrySnapshot, liveConnected, onAnnotationUpdate, sendCmd31Payload]);

  const runConnectionTest = useCallback(async () => {
    const cfg = configRef.current;
    setTestState({ testing: true, ok: null, detail: '正在测试连通性…' });
    try {
      const res = await testEr2Connection({
        apiKey: cfg.apiKey,
        baseUrl: cfg.baseUrl,
        model: cfg.model || DEFAULT_ER2_REST_MODEL
      });
      setTestState({
        testing: false,
        ok: true,
        detail: `连通成功 (${res.latencyMs}ms · ${res.modelVersion} · "${res.reply}")`
      });
    } catch (err) {
      setTestState({
        testing: false,
        ok: false,
        detail: err?.message || '连接失败'
      });
    }
  }, []);

  const clearHistory = useCallback(() => {
    historyRef.current = [];
    setMessages([]);
    if (onAnnotationUpdate) onAnnotationUpdate(null);
  }, [onAnnotationUpdate]);

  return {
    config,
    updateConfig,
    phase,
    activeSkillId,
    isRunning,
    messages,
    liveConnected,
    liveConnecting,
    liveMicOn,
    liveMicLevel,
    liveFramesSent,
    ttsEnabled,
    setTtsEnabled,
    testState,
    sendPrompt,
    startLiveSession,
    stopLiveSession,
    toggleLiveMic,
    triggerEStop,
    notifyPilotOverride,
    handleActionStatus,
    runConnectionTest,
    clearHistory
  };
}
