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
    apiKey: getDefaultEnvApiKey(),
    mode: 'rest', // 'rest' | 'live'
    model: DEFAULT_ER2_REST_MODEL,
    liveModel: DEFAULT_ER2_LIVE_MODEL,
    baseUrl: DEFAULT_ER2_BASE_URL,
    wsBaseUrl: '',
    frameFps: 1,
    allowAiTakeoff: false,
    thinkingBudget: 1024
  };
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (!saved) return defaults;
    const parsed = JSON.parse(saved);
    return {
      ...defaults,
      ...parsed,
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
  const [testState, setTestState] = useState({ testing: false, ok: null, detail: '' });

  const waiterRef = useRef(new Er2ActionWaiter());
  const abortRef = useRef(null);
  const historyRef = useRef([]);
  const liveSessionRef = useRef(null);
  const liveFrameTimerRef = useRef(null);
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

  const appendMessage = useCallback((entry) => {
    setMessages((prev) => [
      ...prev.slice(-79),
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, time: new Date().toLocaleTimeString(), ...entry }
    ]);
  }, []);

  const updateConfig = useCallback((patch) => {
    setConfig((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleActionStatus = useCallback((receipt) => {
    waiterRef.current.onActionStatus(receipt);
  }, []);

  const stopLiveSession = useCallback(() => {
    if (liveFrameTimerRef.current) {
      clearInterval(liveFrameTimerRef.current);
      liveFrameTimerRef.current = null;
    }
    if (liveSessionRef.current) {
      liveSessionRef.current.close();
      liveSessionRef.current = null;
    }
    setLiveConnected(false);
  }, []);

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
    const controller = new AbortController();
    abortRef.current = controller;

    const session = new GeminiEr2LiveSession({
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      wsBaseUrl: cfg.wsBaseUrl,
      model: cfg.liveModel || DEFAULT_ER2_LIVE_MODEL,
      systemInstruction: ER2_SYSTEM_INSTRUCTION,
      toolDeclarations: ER2_TOOL_DECLARATIONS,
      onReady: () => {
        setLiveConnected(true);
        setPhase(AGENT_PHASES.OBSERVING);
        appendMessage({ kind: 'system', level: 'info', text: `Live API 已就绪 (${cfg.liveModel})，按 ${cfg.frameFps} FPS 推流中。` });
        const intervalMs = Math.max(500, Math.round(1000 / Math.max(0.5, Math.min(2, Number(cfg.frameFps) || 1))));
        liveFrameTimerRef.current = setInterval(() => {
          const frame = captureFrame ? captureFrame() : null;
          if (frame?.base64) session.sendVideoFrame(frame.base64);
        }, intervalMs);
      },
      onText: (chunk) => {
        appendMessage({ kind: 'assistant', text: chunk });
        const ann = extractEr2Annotations({ text: chunk, functionCalls: [] });
        if ((ann.points.length || ann.boxes.length) && onAnnotationUpdate) {
          onAnnotationUpdate({ ...ann, updatedAt: Date.now() });
        }
      },
      onToolCall: async (calls) => {
        const responses = [];
        for (const call of calls) {
          appendMessage({ kind: 'tool_call', name: call.name, args: call.args || {} });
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
          const { frame: _f, ...clean } = res;
          appendMessage({ kind: 'tool_result', name: call.name, result: clean });
          responses.push({ id: call.id, name: call.name, response: clean });
        }
        session.sendToolResponses(responses);
      },
      onError: (err) => {
        appendMessage({ kind: 'system', level: 'danger', text: `Live API 错误: ${err?.message || err}` });
      },
      onClose: () => {
        setLiveConnected(false);
        if (liveFrameTimerRef.current) {
          clearInterval(liveFrameTimerRef.current);
          liveFrameTimerRef.current = null;
        }
      }
    });

    liveSessionRef.current = session;
    try {
      session.connect();
    } catch (err) {
      appendMessage({ kind: 'system', level: 'danger', text: err.message });
    }
  }, [appendMessage, captureFrame, getTelemetrySnapshot, onAnnotationUpdate, sendCmd31Payload, stopLiveSession]);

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
        appendMessage({ kind: 'system', level: 'warning', text: 'Live 会话未连接，请先点击「连接 Live 流」。' });
        return;
      }
      liveSessionRef.current.sendUserText(prompt);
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
    testState,
    sendPrompt,
    startLiveSession,
    stopLiveSession,
    triggerEStop,
    notifyPilotOverride,
    handleActionStatus,
    runConnectionTest,
    clearHistory
  };
}
