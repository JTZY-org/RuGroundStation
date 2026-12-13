import React, { useState, useRef, useEffect } from 'react';
import { ER2_SKILL_LABELS, ER2_STATE_LABELS, ER2_VERDICT_LABELS } from '../utils/er2Protocol';
import { decodeFaultFlagsList } from '../utils/er2ActionVerifier';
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
      if (e.key === 'Escape' && (isRunning || liveConnected || continuousTask?.active)) {
        e.preventDefault();
        triggerEStop(clearLockOnEstop);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [clearLockOnEstop, continuousTask?.active, isRunning, liveConnected, triggerEStop]);

  const handleSubmit = (e) => {
    e?.preventDefault();
    const text = inputText.trim();
    if (!text) return;
    setInputText('');
    sendPrompt(text);
  };

  const latestUserPrompt = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.kind === 'user' && messages[i]?.text) {
        return String(messages[i].text).replace(/^🎙️\s*/, '').trim();
      }
    }
    return '';
  })();

  const handleToggleContinuous = () => {
    if (continuousTask?.active) {
      stopContinuousTask();
      return;
    }
    const text = inputText.trim() || latestUserPrompt || '持续观察画面中的主要目标，刷新标记并汇报最新距离与状态偏差';
    if (inputText.trim()) setInputText('');
    startContinuousTask(text);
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
            {liveConnected ? `Live 在线 (${liveFramesSent}帧 · ${liveStateSyncs}同步)` : (PHASE_LABELS[phase] || phase)}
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
          <span className="label">
            机端动作 (0xFD 0x07{er2ActionFresh && er2ActionStatus?.protocolVersion === 2 ? ` v2 #${er2ActionStatus.actionSeq}` : ''})
          </span>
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
          <span className="label">
            {er2ActionFresh && er2ActionStatus?.protocolVersion === 2 ? 'ΔYaw · 机体系速度 (X/Y/Z)' : '剩余偏航 ΔYaw'}
          </span>
          <span className="val">
            {er2ActionFresh && er2ActionStatus
              ? (er2ActionStatus.protocolVersion === 2
                  ? `${er2ActionStatus.remYawDeg.toFixed(1)}° · (${er2ActionStatus.vxBodyCms}/${er2ActionStatus.vyBodyCms}/${er2ActionStatus.vzBodyCms})cm/s`
                  : `${er2ActionStatus.remYawDeg.toFixed(1)}°`)
              : '—'}
          </span>
        </div>
        <div className="er2-receipt-cell">
          <span className="label">视频 / 链路</span>
          <span className="val">
            {isStreamActive ? '图传就绪' : '无图传'} · {isConnected ? 'GCS 在线' : 'GCS 离线'}
          </span>
        </div>
      </div>

      {/* Phase A 闭环验收裁决与 4 门灯 */}
      {(lastVerification || (er2ActionFresh && er2ActionStatus?.protocolVersion === 2 && er2ActionStatus.faultFlags > 0)) && (() => {
        const v = lastVerification;
        const vLevel = v?.ok ? 'ok' : (v?.isSafetyFault ? 'danger' : 'warn');
        const gateCls = (val) => (val === true ? 'pass' : (val === false ? 'fail' : 'na'));
        const activeFaults = er2ActionFresh && er2ActionStatus?.protocolVersion === 2
          ? decodeFaultFlagsList(er2ActionStatus.faultFlags)
          : (v?.skyV2?.faults || []);
        return (
          <div className={`er2-verify-strip level-${vLevel}`}>
            <div className="er2-verify-main">
              {v ? (
                <span className={`er2-verdict-pill ${vLevel}`}>
                  {v.ok ? '✅' : (v.isSafetyFault ? '🛑' : '⚠️')} {ER2_VERDICT_LABELS[v.verdict] || v.verdict}
                  {v.autoBraked ? ' · 已自动 0xCF' : ''}
                </span>
              ) : (
                <span className="er2-verdict-pill warn">🛡️ 安全护栏告警</span>
              )}
              {v?.gates && (
                <div className="er2-gate-pills">
                  <span className={`er2-gate-pill ${gateCls(v.gates.skyReceipt)}`}>机端五门</span>
                  <span className={`er2-gate-pill ${gateCls(v.gates.imuStable)}`}>IMU平衡</span>
                  <span className={`er2-gate-pill ${gateCls(v.gates.telemetryMatch)}`}>里程一致</span>
                  <span className={`er2-gate-pill ${gateCls(v.gates.visualCheck)}`}>视觉校验</span>
                </div>
              )}
            </div>
            {activeFaults.length > 0 && (
              <div className="er2-fault-chips">
                {activeFaults.map((f) => (
                  <span key={f} className="er2-fault-chip">{f}</span>
                ))}
              </div>
            )}
          </div>
        );
      })()}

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
              <span>Live 抽帧频率 (FPS，最高 10)</span>
              <input
                type="number"
                min={0.5}
                max={10}
                step={0.5}
                value={config.frameFps}
                onChange={(e) => updateConfig({ frameFps: Math.max(0.5, Math.min(10, Number(e.target.value) || 1)) })}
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

            <label className="er2-field">
              <span>持续任务周期 (秒，最短 0.2s)</span>
              <input
                type="number"
                min={0.2}
                max={10}
                step={0.1}
                value={config.continuousIntervalSec ?? 2}
                onChange={(e) => updateConfig({ continuousIntervalSec: Math.max(0.2, Math.min(10, Number(e.target.value) || 2)) })}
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

      {/* 持续纠偏 / 持续监测运行条 */}
      {continuousTask?.active && (
        <div className="er2-continuous-banner">
          <span className="er2-continuous-info">
            <span className="er2-pulse" />
            持续任务中 · 第 {continuousTask.tickCount} 轮 (每 {config.continuousIntervalSec ?? 2}s) · {continuousTask.goal}
          </span>
          <button type="button" className="er2-btn-sm danger" onClick={() => stopContinuousTask()}>
            ⏹ 停止持续
          </button>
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
          placeholder={
            isRunning
              ? 'ER 2 执行中，按 Esc 或点急停可随时中断…'
              : (config.mode === 'live' && liveConnected
                ? 'Live 已连接，可直接打字或开麦对话…'
                : '输入具身控制自然语言指令…')
          }
        />
        <button type="submit" className="er2-send-btn" disabled={(config.mode === 'rest' && isRunning) || !inputText.trim()}>
          发送
        </button>
        <button
          type="button"
          className={`er2-cont-btn ${continuousTask?.active ? 'running' : ''}`}
          onClick={handleToggleContinuous}
          title={
            continuousTask?.active
              ? '停止当前持续纠偏/标记任务'
              : (inputText.trim()
                ? '以输入框内容启动持续纠偏/标记任务'
                : (latestUserPrompt
                  ? `沿用上一条指令启动持续任务：${latestUserPrompt}`
                  : '启动持续视觉监测与状态汇报'))
          }
        >
          {continuousTask?.active ? '⏹ 停持续' : '🔄 持续'}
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
