import React, { useState, useRef, useEffect } from 'react';
import { ER2_SKILL_LABELS, ER2_STATE_LABELS } from '../utils/er2Protocol';
import { AGENT_PHASES } from '../utils/er2AgentCore';
import './Er2ControlPanel.css';

const QUICK_TASKS = [
  '观察当前画面并汇报周围环境与障碍物',
  '顺时针缓慢环视 360° 扫图并寻找目标',
  '升高到 1.5 米并原地悬停',
  '对准画面中离我最近的人并开启跟踪',
  '向前缓慢飞行 80 厘米后悬停'
];

const PHASE_LABELS = {
  [AGENT_PHASES.IDLE]: '空闲待命',
  [AGENT_PHASES.THINKING]: 'ER 2 推理中…',
  [AGENT_PHASES.EXECUTING]: '下发指令中',
  [AGENT_PHASES.WAITING_ARRIVAL]: '等待机端到位',
  [AGENT_PHASES.OBSERVING]: '视觉回采中',
  [AGENT_PHASES.COMPLETED]: '任务已完成',
  [AGENT_PHASES.STOPPED]: '已中止 / 急停',
  [AGENT_PHASES.ERROR]: '执行异常'
};

export function Er2ControlPanel({
  agent,
  isConnected,
  isStreamActive,
  er2ActionStatus,
  er2ActionFresh
}) {
  const {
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
    runConnectionTest,
    clearHistory
  } = agent;

  const [inputText, setInputText] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [clearLockOnEstop, setClearLockOnEstop] = useState(false);
  const [listeningVoice, setListeningVoice] = useState(false);
  const recognitionRef = useRef(null);
  const chatEndRef = useRef(null);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages.length]);

  // Global Esc shortcut for E-Stop while ER 2 is active
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && (isRunning || liveConnected)) {
        e.preventDefault();
        triggerEStop(clearLockOnEstop);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clearLockOnEstop, isRunning, liveConnected, triggerEStop]);

  const handleSubmit = (e) => {
    e?.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    setInputText('');
    sendPrompt(text);
  };

  const toggleVoiceInput = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      alert('当前浏览器不支持 Web Speech 语音识别，请直接输入文本指令。');
      return;
    }
    if (listeningVoice && recognitionRef.current) {
      recognitionRef.current.stop();
      setListeningVoice(false);
      return;
    }
    const rec = new SpeechRecognition();
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript || '';
      if (transcript) {
        setInputText((prev) => (prev ? `${prev} ${transcript}` : transcript));
      }
    };
    rec.onerror = () => setListeningVoice(false);
    rec.onend = () => setListeningVoice(false);
    recognitionRef.current = rec;
    setListeningVoice(true);
    rec.start();
  };

  const receiptStateLabel = er2ActionFresh && er2ActionStatus
    ? (ER2_STATE_LABELS[er2ActionStatus.state] || er2ActionStatus.state)
    : '无回执';
  const receiptSkillLabel = er2ActionFresh && er2ActionStatus
    ? (ER2_SKILL_LABELS[er2ActionStatus.skillId] || `0x${er2ActionStatus.skillId.toString(16).toUpperCase()}`)
    : (activeSkillId ? (ER2_SKILL_LABELS[activeSkillId] || `0x${activeSkillId.toString(16).toUpperCase()}`) : '—');

  return (
    <div className="er2-panel">
      {/* 顶部状态与急停仲裁条 */}
      <div className="er2-header-bar">
        <div className="er2-status-group">
          <span className={`er2-phase-badge phase-${phase.toLowerCase()}`}>
            {(isRunning || liveConnected) && <span className="er2-pulse" />}
            {liveConnected ? `Live 在线 (${liveFramesSent}帧)` : (PHASE_LABELS[phase] || phase)}
          </span>
          <div className="er2-mode-switch" role="group" aria-label="调用模式">
            <button
              type="button"
              className={`er2-mode-opt ${config.mode === 'rest' ? 'active' : ''}`}
              onClick={() => { stopLiveSession(); updateConfig({ mode: 'rest' }); }}
            >
              REST
            </button>
            <button
              type="button"
              className={`er2-mode-opt ${config.mode === 'live' ? 'active' : ''}`}
              onClick={() => updateConfig({ mode: 'live' })}
            >
              Live
            </button>
          </div>
          {er2ActionFresh && er2ActionStatus?.lowAglGuard && (
            <span className="er2-agl-warn">⚠️ 近地保护 &lt;25cm</span>
          )}
        </div>

        <div className="er2-header-actions">
          {config.mode === 'live' && (
            <>
              <button
                type="button"
                className={`er2-btn-sm ${liveConnected ? 'active' : ''}`}
                onClick={liveConnected ? stopLiveSession : startLiveSession}
                disabled={liveConnecting}
              >
                {liveConnecting ? '连接中…' : (liveConnected ? '断开 Live' : '⚡ 连接 Live')}
              </button>
              <button
                type="button"
                className={`er2-btn-sm ${liveMicOn ? 'mic-live' : ''}`}
                onClick={toggleLiveMic}
                disabled={!liveConnected}
                title="开启 16kHz PCM 实时麦克风流直连 ER 2 Live API"
              >
                {liveMicOn ? `🎤 麦开 ${Math.round(liveMicLevel * 100)}%` : '🎤 开麦'}
              </button>
              <button
                type="button"
                className={`er2-btn-sm ${ttsEnabled ? 'active' : ''}`}
                onClick={() => setTtsEnabled((v) => !v)}
                title="自动语音播报 ER 2 的中文回复"
              >
                {ttsEnabled ? '🔊 播报开' : '🔇 静音'}
              </button>
            </>
          )}
          <button
            type="button"
            className={`er2-btn-sm ${showSettings ? 'active' : ''}`}
            onClick={() => setShowSettings((v) => !v)}
          >
            ⚙️ 配置
          </button>
          <button
            type="button"
            className="er2-estop-btn"
            onClick={() => triggerEStop(clearLockOnEstop)}
            title="立即中断 AI 循环并下发 0xCF 急停悬停（快捷键 Esc）"
          >
            🛑 AI 急停 (0xCF)
          </button>
        </div>
      </div>

      {/* 0xFD 0x07 实时动作回执 HUD */}
      <div className="er2-receipt-strip">
        <div className="er2-receipt-cell">
          <span className="label">机端动作 (0xFD 0x07)</span>
          <span className="val">{receiptSkillLabel} · {receiptStateLabel}</span>
        </div>
        <div className="er2-receipt-cell">
          <span className="label">剩余误差 (ΔX / ΔY / ΔZ)</span>
          <span className="val">
            {er2ActionFresh && er2ActionStatus
              ? `${er2ActionStatus.remXCm} / ${er2ActionStatus.remYCm} / ${er2ActionStatus.remZCm} cm`
              : '—'}
          </span>
        </div>
        <div className="er2-receipt-cell">
          <span className="label">剩余偏航 ΔYaw</span>
          <span className="val">
            {er2ActionFresh && er2ActionStatus ? `${er2ActionStatus.remYawDeg.toFixed(1)}°` : '—'}
          </span>
        </div>
        <div className="er2-receipt-cell">
          <span className="label">视频 / 链路</span>
          <span className="val">
            {isStreamActive ? '图传就绪' : '无图传'} · {isConnected ? 'GCS 在线' : 'GCS 离线'}
          </span>
        </div>
      </div>

      {/* 可折叠配置抽屉 */}
      {showSettings && (
        <div className="er2-settings-drawer">
          <div className="er2-settings-grid">
            <label className="er2-field er2-field-full">
              <span>Gemini API Key（仅存本地浏览器 localStorage）</span>
              <input
                type="password"
                value={config.apiKey}
                onChange={(e) => updateConfig({ apiKey: e.target.value })}
                placeholder="AIza... 或 AQ...."
              />
            </label>

            <label className="er2-field">
              <span>调用模式</span>
              <select
                value={config.mode}
                onChange={(e) => updateConfig({ mode: e.target.value })}
              >
                <option value="rest">REST 多步循环 (er-2-preview)</option>
                <option value="live">Live API 流式 (er-2-streaming-preview)</option>
              </select>
            </label>

            <label className="er2-field">
              <span>模型名称</span>
              <input
                type="text"
                value={config.mode === 'live' ? config.liveModel : config.model}
                onChange={(e) => updateConfig(
                  config.mode === 'live'
                    ? { liveModel: e.target.value }
                    : { model: e.target.value }
                )}
              />
            </label>

            <label className="er2-field er2-field-full">
              <span>API Base URL（可填反代地址）</span>
              <input
                type="text"
                value={config.baseUrl}
                onChange={(e) => updateConfig({ baseUrl: e.target.value })}
                placeholder="https://generativelanguage.googleapis.com"
              />
            </label>

            <label className="er2-field">
              <span>Live 抽帧频率 (FPS)</span>
              <input
                type="number"
                min={0.5}
                max={2}
                step={0.5}
                value={config.frameFps}
                onChange={(e) => updateConfig({ frameFps: Number(e.target.value) || 1 })}
              />
            </label>

            <label className="er2-field">
              <span>Thinking Budget</span>
              <input
                type="number"
                min={0}
                max={8192}
                step={256}
                value={config.thinkingBudget}
                onChange={(e) => updateConfig({ thinkingBudget: Number(e.target.value) || 0 })}
              />
            </label>
          </div>

          <div className="er2-safety-checks">
            <label className="er2-check">
              <input
                type="checkbox"
                checked={Boolean(config.allowAiTakeoff)}
                onChange={(e) => updateConfig({ allowAiTakeoff: e.target.checked })}
              />
              <span>允许 AI 调用自动解锁起飞 (`0xCB 01`，默认关闭防误起飞)</span>
            </label>
            <label className="er2-check">
              <input
                type="checkbox"
                checked={clearLockOnEstop}
                onChange={(e) => setClearLockOnEstop(e.target.checked)}
              />
              <span>急停时同时解除目标锁框 (`0xCF 02`)</span>
            </label>
          </div>

          <div className="er2-settings-footer">
            <button
              type="button"
              className="er2-btn-sm"
              onClick={runConnectionTest}
              disabled={testState.testing}
            >
              {testState.testing ? '测试中…' : '测试 ER 2 连通性'}
            </button>
            {testState.detail && (
              <span className={`er2-test-result ${testState.ok === true ? 'ok' : testState.ok === false ? 'err' : ''}`}>
                {testState.detail}
              </span>
            )}
          </div>
        </div>
      )}

      {/* 快捷指令芯片 */}
      <div className="er2-quick-chips">
        {QUICK_TASKS.map((task, idx) => (
          <button
            key={idx}
            type="button"
            className="er2-chip"
            disabled={config.mode === 'rest' && isRunning}
            onClick={() => sendPrompt(task)}
          >
            {task}
          </button>
        ))}
      </div>

      {/* 对话与 Tool 执行日志流 */}
      <div className="er2-chat-stream">
        {messages.length === 0 && (
          <div className="er2-empty-hint">
            输入自然语言指令（例如「环视找人」「升高到 1.5m」「飞向画面中的椅子」），ER 2 将结合 768×432 实时画面与遥测自动规划并下发 CMD 31 动作。任意手动操作飞控按钮将立即接管并暂停 AI。
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`er2-msg er2-msg-${m.kind} ${m.level ? `level-${m.level}` : ''}`}>
            <div className="er2-msg-meta">
              <span className="er2-msg-role">
                {m.kind === 'user' ? '飞手' : m.kind === 'assistant' ? 'ER 2' : m.kind === 'tool_call' ? `Tool → ${m.name}` : m.kind === 'tool_result' ? `回执 ← ${m.name}` : '系统'}
                {m.metrics && (
                  <span className="er2-msg-metrics">
                    {m.metrics.captureMs != null ? ` · 抽帧 ${m.metrics.captureMs}ms (${m.metrics.frameKb}KB)` : ''}
                    {m.metrics.firstTokenMs != null ? ` · 首字 ${m.metrics.firstTokenMs}ms` : ''}
                    {m.metrics.apiMs != null ? ` · API ${m.metrics.apiMs}ms` : ''}
                    {m.metrics.thoughtsTokens != null ? ` · 思考 ${m.metrics.thoughtsTokens}tok` : ''}
                  </span>
                )}
              </span>
              <span className="er2-msg-time">{m.time}</span>
            </div>
            {m.text && <div className="er2-msg-text">{m.text}</div>}
            {m.kind === 'tool_call' && (
              <pre className="er2-msg-json">{JSON.stringify(m.args, null, 0)}</pre>
            )}
            {m.kind === 'tool_result' && (
              <pre className="er2-msg-json">{JSON.stringify(m.result, null, 0)}</pre>
            )}
          </div>
        ))}
        <div ref={chatEndRef} />
      </div>

      {/* 底部输入与语音栏 */}
      <form className="er2-input-bar" onSubmit={handleSubmit}>
        <button
          type="button"
          className={`er2-voice-btn ${listeningVoice ? 'listening' : ''}`}
          onClick={toggleVoiceInput}
          title="语音输入指令"
        >
          {listeningVoice ? '🎙️…' : '🎙️'}
        </button>
        <input
          type="text"
          className="er2-text-input"
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          placeholder={isRunning ? 'ER 2 执行中，按 Esc 或点急停可随时中断…' : '输入具身控制自然语言指令…'}
        />
        <button type="submit" className="er2-send-btn" disabled={(config.mode === 'rest' && isRunning) || !inputText.trim()}>
          发送
        </button>
        {messages.length > 0 && (
          <button type="button" className="er2-clear-btn" onClick={clearHistory} title="清空对话">
            清空
          </button>
        )}
      </form>
    </div>
  );
}
