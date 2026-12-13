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
    continuousIntervalSec: 2,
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
  const [liveStateSyncs, setLiveStateSyncs] = useState(0);
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [continuousTask, setContinuousTask] = useState({ active: false, goal: '', tickCount: 0 });
  const [lastVerification, setLastVerification] = useState(null);
  const [testState, setTestState] = useState({ testing: false, ok: null, detail: '' });

  const waiterRef = useRef(new Er2ActionWaiter());
  const abortRef = useRef(null);
  const historyRef = useRef([]);
  const liveSessionRef = useRef(null);
  const liveFrameTimerRef = useRef(null);
  const liveMicRef = useRef(null);
  const liveStreamMsgIdRef = useRef(null);
  const liveStreamBufRef = useRef('');
  const liveInputMsgIdRef = useRef(null);
  const liveInputBufRef = useRef('');
  const liveTurnStartRef = useRef(0);
  const liveFirstTokenMsRef = useRef(null);
  const liveBusyRef = useRef(false);
  const lastStateSigRef = useRef('');
  const lastStateSyncTsRef = useRef(0);
  const continuousTimerRef = useRef(null);
  const continuousGoalRef = useRef('');
  const continuousTickRef = useRef(0);
  const ttsEnabledRef = useRef(ttsEnabled);
  ttsEnabledRef.current = ttsEnabled;
  const configRef = useRef(config);
  configRef.current = config;

  // 压缩当前机端遥测为单行紧凑状态，用于 Live 静默同步与持续纠偏
  const formatCompactState = useCallback((snap) => {
    if (!snap) return '';
    const r = Number.isFinite(snap.roll_deg) ? snap.roll_deg.toFixed(1) : '0';
    const p = Number.isFinite(snap.pitch_deg) ? snap.pitch_deg.toFixed(1) : '0';
    const y = Number.isFinite(snap.yaw_deg) ? Math.round(snap.yaw_deg) : 0;
    const alt = Number.isFinite(snap.altitude_m) ? snap.altitude_m.toFixed(2) : '0.00';
    const v = Number.isFinite(snap.vario_cms) ? Math.round(snap.vario_cms) : 0;
    const bat = Number.isFinite(snap.battery_v) ? snap.battery_v.toFixed(2) : '0.00';
    const act = snap.er2_action
      ? ` act=${snap.er2_action.state}(0x${Number(snap.er2_action.skill_id || 0).toString(16).toUpperCase()},rem=${snap.er2_action.rem_x_cm},${snap.er2_action.rem_y_cm},${snap.er2_action.rem_z_cm}cm/${snap.er2_action.rem_yaw_deg}deg${snap.er2_action.low_agl_guard ? ',LOW_AGL' : ''}${snap.er2_action.vx_body_cms != null ? `,v=${snap.er2_action.vx_body_cms},${snap.er2_action.vy_body_cms},${snap.er2_action.vz_body_cms}cm/s` : ''})`
      : '';
    const lock = snap.locked_track_id ? ` lock=#${snap.locked_track_id}` : '';
    const yolo = Array.isArray(snap.yolo_targets) && snap.yolo_targets.length > 0
      ? ` yolo=[${snap.yolo_targets.slice(0, 4).map((t) => `#${t.track_id}:c${t.class_id}(${t.box_px?.join(',')})`).join(';')}]`
      : '';
    return `[STATE] gcs=${snap.gcs_connected ? 'ON' : 'OFF'} armed=${snap.armed || 'UNKNOWN'} alt=${alt}m vario=${v}cm/s rpy=${r}/${p}/${y}deg bat=${bat}V mode=${snap.active_mode || 'NONE'}${lock}${act}${yolo}`;
  }, []);

  // OBSERVING 为 Live 在线待命态，不应锁死输入框或显示为“执行中”
  const isRunning =
    phase === AGENT_PHASES.THINKING ||
    phase === AGENT_PHASES.EXECUTING ||
    phase === AGENT_PHASES.WAITING_ARRIVAL;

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

  const stopContinuousTask = useCallback((silent = false) => {
    const wasActive = Boolean(continuousTimerRef.current || continuousGoalRef.current);
    if (continuousTimerRef.current) {
      clearInterval(continuousTimerRef.current);
      continuousTimerRef.current = null;
    }
    continuousGoalRef.current = '';
    continuousTickRef.current = 0;
    setContinuousTask({ active: false, goal: '', tickCount: 0 });
    if (wasActive && !silent) {
      appendMessage({ kind: 'system', level: 'info', text: '已停止持续纠偏/监测任务。' });
    }
  }, [appendMessage]);

  const stopLiveSession = useCallback(() => {
    stopContinuousTask(true);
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
    liveInputMsgIdRef.current = null;
    liveInputBufRef.current = '';
    liveBusyRef.current = false;
    lastStateSigRef.current = '';
    lastStateSyncTsRef.current = 0;
    setLiveConnected(false);
    setLiveConnecting(false);
    setLiveFramesSent(0);
    setLiveStateSyncs(0);
    setPhase((p) => (p === AGENT_PHASES.OBSERVING ? AGENT_PHASES.IDLE : p));
  }, [stopContinuousTask, stopLiveMic]);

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
    const hadContinuous = Boolean(continuousTimerRef.current || continuousGoalRef.current);
    stopContinuousTask(true);
    const hadActive = Boolean(abortRef.current || isRunning || hadContinuous);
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
  }, [appendMessage, isRunning, stopContinuousTask]);

  // AI E-Stop: immediately abort AI loop AND send 0xCF 01 / 0xCF 02 hover stop
  const triggerEStop = useCallback((clearTargetLock = false) => {
    stopContinuousTask(true);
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
          text: `Live API 已就绪 (${cfg.liveModel})，按 ${cfg.frameFps} FPS 持续推流并自动静默同步飞控状态。可直接打字、开麦或开启「🔄 持续」纠偏！`
        });
        const sendOneFrameAndState = () => {
          const frame = captureFrame ? captureFrame() : null;
          if (frame?.base64 && session.sendVideoFrame(frame.base64)) {
            setLiveFramesSent((c) => c + 1);
          }
          // 持续静默同步飞控状态：状态变化或距上次同步 >= 2s 时注入最新 [STATE]
          if (getTelemetrySnapshot && !liveBusyRef.current) {
            const snap = getTelemetrySnapshot();
            const stateLine = formatCompactState(snap);
            const now = Date.now();
            if (stateLine && (stateLine !== lastStateSigRef.current || now - lastStateSyncTsRef.current >= 2000)) {
              if (session.sendSilentContext(stateLine)) {
                lastStateSigRef.current = stateLine;
                lastStateSyncTsRef.current = now;
                setLiveStateSyncs((c) => c + 1);
              }
            }
          }
        };
        sendOneFrameAndState();
        const clampedFps = Math.max(0.5, Math.min(10, Number(cfg.frameFps) || 1));
        const intervalMs = Math.max(100, Math.round(1000 / clampedFps));
        liveFrameTimerRef.current = setInterval(sendOneFrameAndState, intervalMs);
      },
      onInputTranscript: (transcript) => {
        const piece = String(transcript || '');
        if (!piece.trim() && !liveInputBufRef.current) return;
        if (!liveInputMsgIdRef.current) {
          liveTurnStartRef.current = performance.now();
          liveFirstTokenMsRef.current = null;
          const newId = `live-in-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          liveInputMsgIdRef.current = newId;
          liveInputBufRef.current = piece;
          setMessages((prev) => [
            ...prev.slice(-79),
            { id: newId, time: formatTimeMs(), kind: 'user', text: `🎙️ ${piece.trimStart()}` }
          ]);
        } else {
          liveInputBufRef.current += piece;
          const targetId = liveInputMsgIdRef.current;
          const fullIn = liveInputBufRef.current.trimStart();
          setMessages((prev) => prev.map((m) => (m.id === targetId ? { ...m, text: `🎙️ ${fullIn}` } : m)));
        }
      },
      onText: (chunk) => {
        liveInputMsgIdRef.current = null;
        liveInputBufRef.current = '';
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
        liveInputMsgIdRef.current = null;
        liveInputBufRef.current = '';
        liveTurnStartRef.current = 0;
        liveFirstTokenMsRef.current = null;
        liveBusyRef.current = false;
        setPhase((p) => (liveSessionRef.current === session ? AGENT_PHASES.OBSERVING : p));
      },
      onInterrupted: () => {
        cancelBrowserTts();
        liveStreamMsgIdRef.current = null;
        liveStreamBufRef.current = '';
        liveInputMsgIdRef.current = null;
        liveInputBufRef.current = '';
        liveBusyRef.current = false;
      },
      onToolCallCancellation: (ids) => {
        waiterRef.current.cancel('live_tool_cancelled');
        liveBusyRef.current = false;
        setPhase((p) => (liveSessionRef.current === session ? AGENT_PHASES.OBSERVING : p));
        appendMessage({ kind: 'system', level: 'warning', text: `Live 服务端取消了工具调用 (${ids.join(', ')})` });
      },
      onGoAway: (info) => {
        appendMessage({
          kind: 'system',
          level: 'warning',
          text: `Live 会话即将到期 (${info?.timeLeft || 'soon'})，请稍后重新连接。`
        });
      },
      onToolCall: async (calls) => {
        liveInputMsgIdRef.current = null;
        liveInputBufRef.current = '';
        liveBusyRef.current = true;
        setPhase(AGENT_PHASES.EXECUTING);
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
            onVerification: setLastVerification,
            onPhaseChange: (p, sid) => { setPhase(p); if (sid !== undefined) setActiveSkillId(sid); },
            signal: controller.signal
          });
          if (res?.isSafetyFault && (continuousTimerRef.current || continuousGoalRef.current)) {
            stopContinuousTask(true);
            appendMessage({
              kind: 'system',
              level: 'danger',
              text: `安全护栏触发 (${res.verdict})，已自动暂停持续纠偏循环：${res.reason || ''}`
            });
          }
          const { frame: _f, skipReobserve: _s, ...clean } = res;
          // 每次工具回执自动附带最新机端状态快照，便于模型立即纠偏
          const latestSnap = getTelemetrySnapshot ? getTelemetrySnapshot() : null;
          const responsePayload = (call.name !== 'get_drone_state' && latestSnap)
            ? { ...clean, latest_state: formatCompactState(latestSnap) }
            : clean;
          appendMessage({ kind: 'tool_result', name: call.name, result: clean });
          responses.push({ id: call.id, name: call.name, response: responsePayload });
        }
        session.sendToolResponses(responses);
        if (liveSessionRef.current === session) {
          setPhase(AGENT_PHASES.OBSERVING);
          setActiveSkillId(0);
        }
      },
      onError: (err) => {
        setLiveConnecting(false);
        liveBusyRef.current = false;
        appendMessage({ kind: 'system', level: 'danger', text: `Live API 错误: ${err?.message || err}` });
      },
      onClose: (ev) => {
        stopContinuousTask(true);
        setLiveConnecting(false);
        setLiveConnected(false);
        liveStreamMsgIdRef.current = null;
        liveStreamBufRef.current = '';
        liveInputMsgIdRef.current = null;
        liveInputBufRef.current = '';
        liveBusyRef.current = false;
        setPhase(AGENT_PHASES.IDLE);
        setActiveSkillId(0);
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
  }, [appendMessage, captureFrame, formatCompactState, getTelemetrySnapshot, onAnnotationUpdate, sendCmd31Payload, stopContinuousTask, stopLiveMic, stopLiveSession]);

  const sendPrompt = useCallback(async (rawText, { silentUserBubble = false } = {}) => {
    const prompt = String(rawText || '').trim();
    if (!prompt) return;

    const cfg = configRef.current;
    if (!cfg.apiKey?.trim()) {
      appendMessage({ kind: 'system', level: 'danger', text: '请先在右上角「设置」中填入 Gemini API Key。' });
      return;
    }

    if (!silentUserBubble) {
      appendMessage({ kind: 'user', text: prompt });
    }

    if (cfg.mode === 'live') {
      if (!liveSessionRef.current || !liveConnected) {
        appendMessage({ kind: 'system', level: 'warning', text: 'Live 会话未连接，请先点击顶部「连接 Live」按钮。' });
        return;
      }
      liveBusyRef.current = true;
      liveTurnStartRef.current = performance.now();
      liveFirstTokenMsRef.current = null;
      liveStreamMsgIdRef.current = null;
      liveStreamBufRef.current = '';
      // Push one fresh frame + full compact telemetry snapshot right before text turn for instant grounding
      const frame = captureFrame ? captureFrame() : null;
      if (frame?.base64) liveSessionRef.current.sendVideoFrame(frame.base64);
      const snap = getTelemetrySnapshot ? getTelemetrySnapshot() : {};
      const stateLine = formatCompactState(snap);
      lastStateSigRef.current = stateLine;
      lastStateSyncTsRef.current = Date.now();
      liveSessionRef.current.sendUserText(`${prompt}\n${stateLine}`);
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
        onVerification: setLastVerification,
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
  }, [appendMessage, captureFrame, formatCompactState, getTelemetrySnapshot, liveConnected, onAnnotationUpdate, sendCmd31Payload]);

  // 持续纠偏 / 持续视觉标记与计算任务循环
  const startContinuousTask = useCallback((rawGoal) => {
    const goal = String(rawGoal || '').trim();
    if (!goal) return;
    const cfg = configRef.current;
    if (!cfg.apiKey?.trim()) {
      appendMessage({ kind: 'system', level: 'danger', text: '请先在「⚙️ 配置」中填入 Gemini API Key。' });
      return;
    }
    if (cfg.mode === 'live' && (!liveSessionRef.current || !liveConnected)) {
      appendMessage({ kind: 'system', level: 'warning', text: 'Live 模式下请先点击「⚡ 连接 Live」，再启动持续纠偏任务。' });
      return;
    }
    stopContinuousTask(true);
    const intervalSec = Math.max(0.2, Math.min(10, Number(cfg.continuousIntervalSec) || 2));
    continuousGoalRef.current = goal;
    continuousTickRef.current = 0;
    setContinuousTask({ active: true, goal, tickCount: 0 });
    appendMessage({
      kind: 'system',
      level: 'info',
      text: `🔄 已启动持续纠偏/监测任务（每 ${intervalSec}s 一轮）：${goal}`
    });

    const runTick = () => {
      if (!continuousGoalRef.current) return;
      const curCfg = configRef.current;
      // 防重叠：上一轮未完成或机端仍在执行动作时跳过本次 tick
      if (curCfg.mode === 'live') {
        if (!liveSessionRef.current || liveBusyRef.current) return;
      } else if (abortRef.current) {
        return;
      }
      continuousTickRef.current += 1;
      const n = continuousTickRef.current;
      setContinuousTask({ active: true, goal: continuousGoalRef.current, tickCount: n });
      sendPrompt(
        `[CONTINUOUS_TICK #${n}] 持续任务目标：${continuousGoalRef.current}\n请基于最新画面与实时 [STATE] 刷新目标标记（annotate_objects）、重新计算当前偏差/距离；如需纠偏且已解锁则下发保守小步纠偏动作，否则简短汇报当前状态。`,
        { silentUserBubble: true }
      );
    };

    runTick();
    continuousTimerRef.current = setInterval(runTick, Math.round(intervalSec * 1000));
  }, [appendMessage, liveConnected, sendPrompt, stopContinuousTask]);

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
    liveStateSyncs,
    ttsEnabled,
    setTtsEnabled,
    continuousTask,
    lastVerification,
    startContinuousTask,
    stopContinuousTask,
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
