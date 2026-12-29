import React, { useState, useEffect, useRef, useCallback } from 'react';
import { 
  MSP_COMMANDS, 
  createMSPFrame, 
  parseMSPFrame, 
  decodeMSPPayload
} from '../utils/mspProtocol';
import { useEr2Agent } from '../hooks/useEr2Agent';
import { Er2ControlPanel } from './Er2ControlPanel';
import './MspDashboard.css';

// 云台预设
const GIMBAL_PWM_PRESETS = [1000, 1250, 1500, 1750, 2000];
const LASER_OFF_PWM = 1000;
const LASER_ON_PWM = 2000;
const POS_STEP_CM = 100;

const i16Le = (n) => {
  const v = Math.max(-32768, Math.min(32767, Math.round(n))) & 0xffff;
  return [v & 0xff, (v >> 8) & 0xff];
};

const u16Le = (n) => {
  const v = Math.max(0, Math.min(65535, Math.round(n))) & 0xffff;
  return [v & 0xff, (v >> 8) & 0xff];
};

const buildGimbalPayload = (servoPwm, laserPwm = LASER_OFF_PWM) => {
  const servo = Math.max(800, Math.min(2200, Math.round(servoPwm)));
  const laser = laserPwm >= (LASER_OFF_PWM + LASER_ON_PWM) / 2 ? LASER_ON_PWM : LASER_OFF_PWM;
  return [
    0x00,
    0xFB,
    servo & 0xff,
    (servo >> 8) & 0xff,
    laser & 0xff,
    (laser >> 8) & 0xff
  ];
};

const buildArmPayload = (arm) => [0xCC, arm ? 0x01 : 0x00];
const buildLandPayload = (start) => [0xB0, start ? 0x01 : 0x00];
const buildTrackPayload = (enabled) => [0xD1, enabled ? 0x01 : 0x00];
const buildFlightFollowPayload = (enabled) => [0xD3, enabled ? 0x01 : 0x00];
const buildRangeHoldPayload = (enabled) => [0xD4, enabled ? 0x01 : 0x00];
const buildPosHorizPayload = (xCm, yCm) => [0xD1, ...i16Le(xCm), ...i16Le(yCm)];
const buildPosVertPayload = (altCm) => [0xD2, ...i16Le(altCm)];

// 纯航向教学 PID 箱体模式 (契约 box-yaw-track-v2，Roll/Pitch 锁死 0°)
const BOX_IDLE_MIN_US = 1000;
const BOX_IDLE_MAX_US = 1450;
const BOX_YAW_OFFSET_MAX_DEG = 90;
const BOX_IDLE_PRESETS = [1150, 1200, 1250, 1300, 1350];
const BOX_YAW_STEP_PRESETS = [-45, -30, 0, 30, 45];
const BOX_YAW_SLIDER_THROTTLE_MS = 90;
const buildBoxEnablePayload = (idleUs = null) => {
  if (idleUs == null) return [0xE0, 0x01];
  const clamped = Math.max(BOX_IDLE_MIN_US, Math.min(BOX_IDLE_MAX_US, Math.round(idleUs)));
  return [0xE0, 0x01, ...u16Le(clamped)];
};
const buildBoxDisablePayload = () => [0xE0, 0x00];
const buildBoxManualYawPayload = (yawOffsetDeg) => {
  const yawCdeg = Math.max(-9000, Math.min(9000, Math.round(yawOffsetDeg * 100)));
  return [0xE0, 0x02, ...i16Le(yawCdeg)];
};
const buildBoxResumeVisualPayload = () => [0xE0, 0x03];

// 目标 Track ID 锁定指令 (契约 target-select-lock-v1，4B LE: <BBH)
const buildSelectTargetPayload = (trackId) => {
  const id = Math.max(0, Math.min(65535, Math.round(Number(trackId) || 0)));
  return id > 0 ? [0xD6, 0x01, ...u16Le(id)] : [0xD6, 0x00, 0x00, 0x00];
};

const GCS_PRIMARY_PORT = 27016;
const GCS_FALLBACK_PORT = 27015;
const GCS_PROBE_TIMEOUT_MS = 1500;

const TRACK_JUDGE_STALE_MS = 1000;
const MOTOR_STATUS_STALE_MS = 1000;
const BOX_STATUS_STALE_MS = 1000;
const TARGET_LOCK_STALE_MS = 1200;
const ER2_ACTION_STALE_MS = 3000;
const UWB_STATUS_STALE_MS = 3000;
const MAX_CMD31_DRAIN_BURST = 4;
const POLL_ROUND_MIN_INTERVAL_MS = 10; // 每圈最短 10ms (~90-100Hz)，吃满天空端 90fps 且避免 H3/浏览器空转

const pwmToPercent = (pwm) => {
  if (pwm == null || !Number.isFinite(pwm)) return 0;
  return Math.max(0, Math.min(100, Math.round(((pwm - 1000) / 1000) * 100)));
};

const motorLevelClass = (pwm, armed) => {
  if (pwm == null) return 'na';
  if (!armed || pwm <= 1050) return 'idle';
  if (pwm > 1850) return 'peak';
  if (pwm > 1600) return 'high';
  return 'active';
};

const viewAngleDeg = (errorPx, frameWidth) => {
  const half = Math.max(1, Math.floor(frameWidth / 2));
  const deg = (errorPx * 90) / half;
  return Math.max(-90, Math.min(90, deg));
};

const formatSigned = (n, digits = 0) => {
  const text = digits > 0 ? Number(n).toFixed(digits) : String(Math.round(n));
  return n > 0 ? `+${text}` : text;
};

const formatTrackCommand = (axis, speed, commanded) => {
  if (!commanded) return '未下发';
  if (axis === 2) return `偏航 ${formatSigned(speed)} °/s`;
  const axisName = axis === 1 ? 'y' : 'x';
  return `${axisName} ${formatSigned(speed)} cm/s`;
};

const formatFlightCommand = (speedY, speedZ, commanded) => {
  if (!commanded) return '未下发';
  return `y ${formatSigned(speedY)} · z ${formatSigned(speedZ)} cm/s`;
};

const formatRangeCommand = (speedX, commanded) => {
  if (!commanded) return '未下发';
  return `x ${formatSigned(speedX)} cm/s`;
};

const DEFAULT_SHORTCUTS = [
  { name: '解锁', payload: 'CC 01' },
  { name: '上锁', payload: 'CC 00' },
  { name: '降落', payload: 'B0 01' },
  { name: '取消降落', payload: 'B0 00' }
];

const toHex = (bytes) => bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');

const armedLabel = (armed) => {
  if (armed === 'ARMED') return '已解锁';
  if (armed === 'DISARMED') return '已上锁';
  return '未知';
};

const gpsFixLabel = (fix) => {
  if (fix === '3D Fix') return '3D 定位';
  if (fix === '2D Fix') return '2D 定位';
  if (fix === 'No Fix') return '未定位';
  return fix || '未知';
};

export function MspDashboard({
  onYoloBoxUpdate,
  onTargetLockUpdate,
  registerSelectTargetHandler,
  registerSendCmd31Handler,
  onTelemetryUpdate,
  onUwbStatusUpdate,
  onUwbAnchorsUpdate,
  onIns3dUpdate,
  onAux6RcUpdate,
  onDeviceSerialUpdate,
  onBuildInfoUpdate,
  captureFrame,
  onEr2AnnotationUpdate,
  onEr2RunningChange,
  streamConnected,
  rtspConnected,
  deviceIp
}) {
  const isStreamActive = streamConnected !== undefined ? streamConnected : rtspConnected;
  const [manualGcsConnect, setManualGcsConnect] = useState(false);
  const shouldConnect = Boolean(isStreamActive || manualGcsConnect);
  const [isConnected, setIsConnected] = useState(false);
  const [connectedPort, setConnectedPort] = useState(null);
  const [deviceSerial, setDeviceSerial] = useState(null);
  const [serialCopied, setSerialCopied] = useState(false);
  const [buildInfo, setBuildInfo] = useState(null);
  const [buildCopied, setBuildCopied] = useState(false);
  const deviceSerialRef = useRef(null);
  deviceSerialRef.current = deviceSerial;

  useEffect(() => {
    if (!isConnected || (deviceSerial && deviceSerial !== 'UNKNOWN')) return;
    let retries = 0;
    const timer = window.setInterval(() => {
      if (retries >= 6 || (deviceSerialRef.current && deviceSerialRef.current !== 'UNKNOWN')) {
        window.clearInterval(timer);
        return;
      }
      retries += 1;
      try {
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(createMSPFrame(MSP_COMMANDS.MSP_UID));
        }
      } catch {}
    }, 5000);
    return () => window.clearInterval(timer);
  }, [isConnected, deviceSerial]);
  const [errorMsg, setErrorMsg] = useState('');
  const [activeTab, setActiveTab] = useState('tracking'); // 'tracking' | 'flight' | 'manual' // 'tracking' | 'flight' | 'manual'
  
  // 遥测数据
  const [telemetry, setTelemetry] = useState({
    armed: 'UNKNOWN',
    cycleTime: 0,
    activeSensors: 'None',
    roll: 0,
    pitch: 0,
    yaw: 0,
    batteryVoltage: 0,
    amperage: 0,
    mAhDrawn: 0,
    rssi: 0,
    bitrateKbps: 0,
    customMessage: '',
    customLength: 0,
    altitudeM: 0,
    varioCmS: 0,
    gpsFix: 'No Fix',
    numSat: 0,
    lat: 0,
    lon: 0,
    gpsAlt: 0
  });

  // 控制状态
  const [customPayloadHex, setCustomPayloadHex] = useState('');
  const [newShortcutName, setNewShortcutName] = useState('');
  const [gimbalPwm, setGimbalPwm] = useState(1500);
  const [laserOn, setLaserOn] = useState(false);
  const [posStepCm, setPosStepCm] = useState(POS_STEP_CM);
  const [vertAltCm, setVertAltCm] = useState(200);

  // 跟踪状态
  const [trackingOn, setTrackingOn] = useState(false);
  const [flightFollowOn, setFlightFollowOn] = useState(false);
  const [rangeHoldOn, setRangeHoldOn] = useState(false);

  // 机端跟踪状态回传 (0xFD 0x01 / 0x02 / 0x03)、实时电机 (0xFD 0x04) 与教学箱体模式 (0xFD 0x05)
  const [trackJudge, setTrackJudge] = useState(null);
  const [flightJudge, setFlightJudge] = useState(null);
  const [rangeJudge, setRangeJudge] = useState(null);
  const [motorStatus, setMotorStatus] = useState(null);
  const [boxStatus, setBoxStatus] = useState(null);
  const [targetLock, setTargetLock] = useState(null);
  const [er2ActionStatus, setEr2ActionStatus] = useState(null);
  const latestYoloRef = useRef([]);
  const telemetryRef = useRef({ ...telemetry });
  const targetLockRef = useRef(targetLock);
  targetLockRef.current = targetLock;
  const er2ActionStatusRef = useRef(er2ActionStatus);
  er2ActionStatusRef.current = er2ActionStatus;
  const er2HandleActionStatusRef = useRef(null);
  const er2NotifyPilotOverrideRef = useRef(null);
  const [boxIdleUs, setBoxIdleUs] = useState(1200);
  const [boxManualYawDeg, setBoxManualYawDeg] = useState(0);
  const [trackClock, setTrackClock] = useState(() => Date.now());

  // 快捷指令
  const [shortcuts, setShortcuts] = useState(() => {
    try {
      const saved = localStorage.getItem('msp_shortcuts');
      return saved ? JSON.parse(saved) : DEFAULT_SHORTCUTS;
    } catch {
      return DEFAULT_SHORTCUTS;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('msp_shortcuts', JSON.stringify(shortcuts));
    } catch (e) {
      console.error('保存快捷指令失败:', e);
    }
  }, [shortcuts]);

  useEffect(() => {
    const id = setInterval(() => setTrackClock(Date.now()), 500);
    return () => clearInterval(id);
  }, []);

  // 遥测轮询序列：核心高频遥测每圈必查，低频 GPS / 图传码率按圈分频，避免 CMD 31 饿死飞控姿态/高度刷新
  const pollCycle = useRef([
    MSP_COMMANDS.MSP_ATTITUDE,
    MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE,
    MSP_COMMANDS.MSP_ALTITUDE,
    MSP_COMMANDS.MSP_STATUS,
    MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE,
    MSP_COMMANDS.MSP_ANALOG,
  ]);
  const slowPollCycle = useRef([
    MSP_COMMANDS.MSP_RAW_GPS,
    MSP_COMMANDS.MSP_RU_VIDEO_INFO,
  ]);
  const currentPollIndex = useRef(0);
  const pollRoundRef = useRef(0);
  const roundStartTsRef = useRef(0);
  const activePollCmdRef = useRef(null);
  const cmd31DrainCountRef = useRef(0);
  const pollTimerRef = useRef(null);
  const pollPaceTimerRef = useRef(null);
  const telemetryRafRef = useRef(null);
  const isPollingRef = useRef(false);
  const wsRef = useRef(null);
  const yawThrottleTimerRef = useRef(null);
  const lastYawSendTsRef = useRef(0);
  const pendingYawValueRef = useRef(0);

  // 控制台日志
  const [logs, setLogs] = useState([]);
  const addLog = useCallback((text, type = 'info') => {
    const time = new Date().toLocaleTimeString();
    setLogs(prev => [{ time, text, type }, ...prev].slice(0, 60));
  }, []);

  const sendCommand = useCallback((cmdId, payloadBytes = []) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const frame = createMSPFrame(cmdId, payloadBytes);
    ws.send(frame);
    return true;
  }, []);

  const sendCmd31Payload = useCallback((payload, label) => {
    const hexStr = toHex(payload);
    setCustomPayloadHex(hexStr);
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      addLog(`${label} 未发送：GCS 未连接，请先开启图传`, 'warning');
      return false;
    }

    const ok = sendCommand(31, payload);
    if (ok) {
      addLog(`[下发] ${label} (${hexStr})`, 'tx');
    } else {
      addLog(`${label} 发送失败`, 'error');
    }
    return ok;
  }, [addLog, sendCommand]);

  // 快捷指令操作
  const saveShortcut = useCallback(() => {
    const trimmed = newShortcutName.trim();
    if (!trimmed) return;
    if (shortcuts.find(s => s.name.toLowerCase() === trimmed.toLowerCase())) {
      addLog(`指令「${trimmed}」已存在`, 'warning');
      return;
    }
    setShortcuts(prev => [...prev, { name: trimmed, payload: customPayloadHex }]);
    setNewShortcutName('');
    addLog(`已保存快捷指令「${trimmed}」`, 'success');
  }, [addLog, customPayloadHex, newShortcutName, shortcuts]);

  const deleteShortcut = useCallback((e, name) => {
    e.stopPropagation();
    setShortcuts(prev => prev.filter(s => s.name !== name));
  }, []);

  const runShortcut = useCallback((shortcut) => {
    setCustomPayloadHex(shortcut.payload);
    const parts = shortcut.payload.trim().split(/\s+/).filter(Boolean);
    const bytes = [];
    for (const p of parts) {
      const b = parseInt(p, 16);
      if (isNaN(b) || b < 0 || b > 255) {
        addLog(`无效字节: ${p}`, 'error');
        return;
      }
      bytes.push(b);
    }
    sendCmd31Payload(bytes, `快捷: ${shortcut.name}`);
  }, [addLog, sendCmd31Payload]);

  // 飞控与云台
  const sendFlightAction = useCallback((kind) => {
    const map = {
      arm: { payload: buildArmPayload(true), label: '解锁 (ARM)' },
      disarm: { payload: buildArmPayload(false), label: '上锁 (DISARM)' },
      land: { payload: buildLandPayload(true), label: '降落' },
      landCancel: { payload: buildLandPayload(false), label: '取消降落' }
    };
    const act = map[kind];
    if (!act) return;
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current(act.label);
    const ok = sendCmd31Payload(act.payload, act.label);
    if (ok && (kind === 'land' || kind === 'disarm')) {
      setTrackingOn(false);
      setFlightFollowOn(false);
      setRangeHoldOn(false);
    }
  }, [sendCmd31Payload]);

  const sendGimbalPwm = useCallback((pwm, nextLaser = laserOn) => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current('手动云台控制');
    const laserPwm = nextLaser ? LASER_ON_PWM : LASER_OFF_PWM;
    setGimbalPwm(pwm);
    setLaserOn(nextLaser);
    sendCmd31Payload(buildGimbalPayload(pwm, laserPwm), `云台 ${pwm}μs 激光${nextLaser ? '开' : '关'}`);
  }, [laserOn, sendCmd31Payload]);

  // 跟踪开关
  const toggleTrack = useCallback((type) => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current(`手动跟踪 (${type})`);
    if (type === 'yaw') {
      const next = !trackingOn;
      if (sendCmd31Payload(buildTrackPayload(next), next ? '开始偏航跟踪' : '停止偏航跟踪')) {
        setTrackingOn(next);
        if (next) setFlightFollowOn(false);
      }
    } else if (type === 'flight') {
      const next = !flightFollowOn;
      if (sendCmd31Payload(buildFlightFollowPayload(next), next ? '开始平移跟踪' : '停止平移跟踪')) {
        setFlightFollowOn(next);
        if (next) setTrackingOn(false);
      }
    } else if (type === 'range') {
      const next = !rangeHoldOn;
      if (sendCmd31Payload(buildRangeHoldPayload(next), next ? '开启跟距模式' : '关闭跟距模式')) {
        setRangeHoldOn(next);
      }
    }
  }, [flightFollowOn, rangeHoldOn, sendCmd31Payload, trackingOn]);

  const stopAllTracking = useCallback(() => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current('停止所有跟踪');
    sendCmd31Payload(buildTrackPayload(false), '停止偏航跟踪');
    sendCmd31Payload(buildFlightFollowPayload(false), '停止平移跟踪');
    sendCmd31Payload(buildRangeHoldPayload(false), '关闭跟距模式');
    setTrackingOn(false);
    setFlightFollowOn(false);
    setRangeHoldOn(false);
  }, [sendCmd31Payload]);

  // 位移与高度
  const sendPosHoriz = useCallback((x, y, label) => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current(label || '手动水平位移');
    if (sendCmd31Payload(buildPosHorizPayload(x, y), label)) {
      setRangeHoldOn(false);
    }
  }, [sendCmd31Payload]);

  const sendPosVert = useCallback((alt, label) => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current(label || '手动定高');
    sendCmd31Payload(buildPosVertPayload(alt), label || `定高 ${alt}cm`);
  }, [sendCmd31Payload]);

  // 纯航向教学 PID 箱体模式控制 (0xE0 · box-yaw-track-v2)
  const enableBoxMode = useCallback((customIdleUs = null) => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current('开启箱体模式');
    const label = customIdleUs == null
      ? '开启纯航向箱体模式 (默认怠速)'
      : `开启纯航向箱体模式 (怠速 ${Math.max(BOX_IDLE_MIN_US, Math.min(BOX_IDLE_MAX_US, Math.round(customIdleUs)))}μs)`;
    if (sendCmd31Payload(buildBoxEnablePayload(customIdleUs), label)) {
      setTrackingOn(false);
      setFlightFollowOn(false);
      setRangeHoldOn(false);
    }
  }, [sendCmd31Payload]);

  const disableBoxMode = useCallback(() => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current('关闭箱体模式');
    sendCmd31Payload(buildBoxDisablePayload(), '关闭箱体模式 (恢复基准PID)');
  }, [sendCmd31Payload]);

  const sendBoxManualYaw = useCallback((yawOffsetDeg, label) => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current('箱体手动航向');
    const y = Math.max(-BOX_YAW_OFFSET_MAX_DEG, Math.min(BOX_YAW_OFFSET_MAX_DEG, Number(yawOffsetDeg) || 0));
    setBoxManualYawDeg(y);
    lastYawSendTsRef.current = Date.now();
    sendCmd31Payload(
      buildBoxManualYawPayload(y),
      label || `箱体航向阶跃 Yaw=${formatSigned(y, 1)}° (E0 02)`
    );
  }, [sendCmd31Payload]);

  const handleYawSliderChange = useCallback((rawVal) => {
    if (er2NotifyPilotOverrideRef.current) er2NotifyPilotOverrideRef.current('箱体航向滑块');
    const y = Math.max(-BOX_YAW_OFFSET_MAX_DEG, Math.min(BOX_YAW_OFFSET_MAX_DEG, Number(rawVal) || 0));
    setBoxManualYawDeg(y);
    pendingYawValueRef.current = y;
    if (!isConnected) return;
    const now = Date.now();
    const elapsed = now - lastYawSendTsRef.current;
    if (elapsed >= BOX_YAW_SLIDER_THROTTLE_MS) {
      if (yawThrottleTimerRef.current) {
        clearTimeout(yawThrottleTimerRef.current);
        yawThrottleTimerRef.current = null;
      }
      lastYawSendTsRef.current = now;
      sendCmd31Payload(buildBoxManualYawPayload(y), `箱体航向实时 Yaw=${formatSigned(y, 1)}° (E0 02)`);
    } else if (!yawThrottleTimerRef.current) {
      yawThrottleTimerRef.current = setTimeout(() => {
        yawThrottleTimerRef.current = null;
        const val = pendingYawValueRef.current;
        lastYawSendTsRef.current = Date.now();
        sendCmd31Payload(buildBoxManualYawPayload(val), `箱体航向实时 Yaw=${formatSigned(val, 1)}° (E0 02)`);
      }, BOX_YAW_SLIDER_THROTTLE_MS - elapsed);
    }
  }, [isConnected, sendCmd31Payload]);

  const flushYawSliderFinal = useCallback((rawVal) => {
    if (yawThrottleTimerRef.current) {
      clearTimeout(yawThrottleTimerRef.current);
      yawThrottleTimerRef.current = null;
    }
    if (!isConnected) return;
    const y = Math.max(-BOX_YAW_OFFSET_MAX_DEG, Math.min(BOX_YAW_OFFSET_MAX_DEG, Number(rawVal) || 0));
    lastYawSendTsRef.current = Date.now();
    sendCmd31Payload(buildBoxManualYawPayload(y), `箱体航向最终值 Yaw=${formatSigned(y, 1)}° (E0 02)`);
  }, [isConnected, sendCmd31Payload]);

  useEffect(() => {
    return () => {
      if (yawThrottleTimerRef.current) clearTimeout(yawThrottleTimerRef.current);
    };
  }, []);

  const resumeBoxVisual = useCallback(() => {
    setBoxManualYawDeg(0);
    sendCmd31Payload(buildBoxResumeVisualPayload(), '箱体模式切回视觉航向跟踪 (E0 03)');
  }, [sendCmd31Payload]);

  // 目标 Track ID 点击锁定 / 解锁 (0xD6)
  const selectTargetTrack = useCallback((trackId) => {
    const id = Math.max(0, Math.min(65535, Math.round(Number(trackId) || 0)));
    sendCmd31Payload(
      buildSelectTargetPayload(id),
      id > 0 ? `锁定目标 Track #${id} (D6 01)` : '解锁目标 Track ID (D6 00)'
    );
  }, [sendCmd31Payload]);

  useEffect(() => {
    if (registerSelectTargetHandler) {
      registerSelectTargetHandler(selectTargetTrack);
      return () => registerSelectTargetHandler(null);
    }
  }, [registerSelectTargetHandler, selectTargetTrack]);

  useEffect(() => {
    if (registerSendCmd31Handler) {
      registerSendCmd31Handler(sendCmd31Payload);
      return () => registerSendCmd31Handler(null);
    }
  }, [registerSendCmd31Handler, sendCmd31Payload]);

  // 轮询调度
  const advancePollCursor = useCallback(() => {
    cmd31DrainCountRef.current = 0;
    const baseLen = pollCycle.current.length;
    const hasSlowSlot = pollRoundRef.current % 2 === 1;
    const totalLen = hasSlowSlot ? baseLen + 1 : baseLen;
    if (currentPollIndex.current + 1 < totalLen) {
      currentPollIndex.current += 1;
      return false;
    }
    currentPollIndex.current = 0;
    pollRoundRef.current += 1;
    return true;
  }, []);

  const pollNext = useCallback(() => {
    if (!isPollingRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    if (pollPaceTimerRef.current) {
      clearTimeout(pollPaceTimerRef.current);
      pollPaceTimerRef.current = null;
    }
    if (currentPollIndex.current === 0 && cmd31DrainCountRef.current === 0) {
      roundStartTsRef.current = performance.now();
    }
    pollTimerRef.current = setTimeout(() => {
      advancePollCursor();
      pollNext();
    }, 120);

    const baseLen = pollCycle.current.length;
    const cmd = currentPollIndex.current < baseLen
      ? pollCycle.current[currentPollIndex.current]
      : slowPollCycle.current[Math.floor(pollRoundRef.current / 2) % slowPollCycle.current.length];
    activePollCmdRef.current = cmd;
    sendCommand(cmd);
  }, [advancePollCursor, sendCommand]);

  const scheduleTelemetryFlush = useCallback(() => {
    if (telemetryRafRef.current != null) return;
    telemetryRafRef.current = requestAnimationFrame(() => {
      telemetryRafRef.current = null;
      const snapshot = { ...telemetryRef.current };
      setTelemetry(snapshot);
      if (onTelemetryUpdate) onTelemetryUpdate(snapshot);
    });
  }, [onTelemetryUpdate]);

  const handleMessage = useCallback((event) => {
    const frame = parseMSPFrame(event.data);
    if (!frame) return;

    const decoded = decodeMSPPayload(frame.command, frame.payload);
    if (decoded) {
      if (frame.command === MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE) {
        if (decoded.isIns3dStatus) {
          if (onIns3dUpdate) onIns3dUpdate({ ...decoded, receivedAt: Date.now() });
        } else if (decoded.isUwbAnchors) {
          if (onUwbAnchorsUpdate) onUwbAnchorsUpdate(decoded);
        } else if (decoded.isUwbStatus) {
          if (onUwbStatusUpdate) onUwbStatusUpdate({ ...decoded, receivedAt: Date.now() });
        } else if (decoded.isEr2ActionStatus) {
          const nextEr2 = { ...decoded, receivedAt: Date.now() };
          setEr2ActionStatus(nextEr2);
          if (er2HandleActionStatusRef.current) er2HandleActionStatusRef.current(nextEr2);
        } else if (decoded.isTargetLockStatus) {
          const nextLock = { ...decoded, receivedAt: Date.now() };
          setTargetLock(nextLock);
          if (onTargetLockUpdate) onTargetLockUpdate(nextLock);
        } else if (decoded.isBoxModeStatus) {
          setBoxStatus({ ...decoded, receivedAt: Date.now() });
        } else if (decoded.isMotorStatus) {
          setMotorStatus({ ...decoded, receivedAt: Date.now() });
        } else if (decoded.isTrackStatus) {
          setTrackJudge({ ...decoded, receivedAt: Date.now() });
        } else if (decoded.isFlightTrackStatus) {
          setFlightJudge({ ...decoded, receivedAt: Date.now() });
        } else if (decoded.isRangeHoldStatus) {
          setRangeJudge({ ...decoded, receivedAt: Date.now() });
        } else if (decoded.isYolo || Array.isArray(decoded)) {
          latestYoloRef.current = Array.isArray(decoded) ? decoded : [decoded];
          if (onYoloBoxUpdate) onYoloBoxUpdate(decoded);
        } else if (decoded.rawHex) {
          addLog(`机端CMD31 [${decoded.rawHex}]`, 'rx');
        }
      } else if (frame.command === MSP_COMMANDS.MSP_BUILD_INFO) {
        if (decoded) {
          setBuildInfo(decoded);
          onBuildInfoUpdate?.(decoded);
        }
      } else if (frame.command === MSP_COMMANDS.MSP_UID) {
        if (decoded?.deviceSerial) {
          setDeviceSerial(decoded.deviceSerial);
          onDeviceSerialUpdate?.(decoded.deviceSerial);
        }
      } else if (frame.command === MSP_COMMANDS.MSP_RC) {
        if (decoded && decoded.aux6High != null) {
          onAux6RcUpdate?.(decoded.aux6Pwm, decoded.aux6High);
        }
      } else if (
        frame.command === MSP_COMMANDS.MSP_STATUS ||
        frame.command === MSP_COMMANDS.MSP_ATTITUDE ||
        frame.command === MSP_COMMANDS.MSP_ANALOG ||
        frame.command === MSP_COMMANDS.MSP_ALTITUDE ||
        frame.command === MSP_COMMANDS.MSP_RAW_GPS ||
        frame.command === MSP_COMMANDS.MSP_RU_VIDEO_INFO
      ) {
        const cur = telemetryRef.current;
        let changed = false;
        if (frame.command === MSP_COMMANDS.MSP_STATUS) {
          if (cur.armed !== decoded.isArmed || cur.cycleTime !== decoded.cycleTime || cur.activeSensors !== decoded.activeSensors) {
            cur.armed = decoded.isArmed;
            cur.cycleTime = decoded.cycleTime;
            cur.activeSensors = decoded.activeSensors;
            changed = true;
          }
        } else if (frame.command === MSP_COMMANDS.MSP_ATTITUDE) {
          if (cur.roll !== decoded.roll || cur.pitch !== decoded.pitch || cur.yaw !== decoded.yaw) {
            cur.roll = decoded.roll;
            cur.pitch = decoded.pitch;
            cur.yaw = decoded.yaw;
            changed = true;
          }
        } else if (frame.command === MSP_COMMANDS.MSP_ANALOG) {
          if (
            cur.batteryVoltage !== decoded.batteryVoltage ||
            cur.amperage !== decoded.amperage ||
            cur.mAhDrawn !== decoded.mAhDrawn ||
            cur.rssi !== decoded.rssi
          ) {
            cur.batteryVoltage = decoded.batteryVoltage;
            cur.amperage = decoded.amperage;
            cur.mAhDrawn = decoded.mAhDrawn;
            cur.rssi = decoded.rssi;
            changed = true;
          }
        } else if (frame.command === MSP_COMMANDS.MSP_ALTITUDE) {
          if (cur.altitudeM !== decoded.estimatedAltitude || cur.varioCmS !== decoded.varioSpeed) {
            cur.altitudeM = decoded.estimatedAltitude;
            cur.varioCmS = decoded.varioSpeed;
            changed = true;
          }
        } else if (frame.command === MSP_COMMANDS.MSP_RAW_GPS) {
          if (
            cur.gpsFix !== decoded.gpsFix ||
            cur.numSat !== decoded.numSat ||
            cur.lat !== decoded.lat ||
            cur.lon !== decoded.lon ||
            cur.gpsAlt !== decoded.alt
          ) {
            cur.gpsFix = decoded.gpsFix;
            cur.numSat = decoded.numSat;
            cur.lat = decoded.lat;
            cur.lon = decoded.lon;
            cur.gpsAlt = decoded.alt;
            changed = true;
          }
        } else if (frame.command === MSP_COMMANDS.MSP_RU_VIDEO_INFO) {
          if (cur.bitrateKbps !== decoded.bitrateKbps) {
            cur.bitrateKbps = decoded.bitrateKbps;
            changed = true;
          }
        }
        if (changed) scheduleTelemetryFlush();
      }
    }

    if (isPollingRef.current && frame.command === activePollCmdRef.current) {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      // GClient 每次 CMD 31 轮询仅出队 1 帧；限制单次最多额外连抽 MAX_CMD31_DRAIN_BURST 帧，兼顾 YOLO 与飞控遥测高刷
      let wrappedRound = false;
      if (
        frame.command === MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE &&
        frame.payloadSize > 0 &&
        cmd31DrainCountRef.current < MAX_CMD31_DRAIN_BURST
      ) {
        cmd31DrainCountRef.current += 1;
      } else {
        wrappedRound = advancePollCursor();
      }
      if (wrappedRound) {
        const elapsed = performance.now() - roundStartTsRef.current;
        const waitMs = POLL_ROUND_MIN_INTERVAL_MS - elapsed;
        if (waitMs > 1) {
          pollPaceTimerRef.current = setTimeout(() => {
            pollPaceTimerRef.current = null;
            pollNext();
          }, Math.ceil(waitMs));
          return;
        }
      }
      // 一圈内使用微任务零延迟连发，避免浏览器 4ms 嵌套定时器钳制
      queueMicrotask(pollNext);
    }
  }, [addLog, advancePollCursor, onIns3dUpdate, onTargetLockUpdate, onUwbAnchorsUpdate, onUwbStatusUpdate, onYoloBoxUpdate, pollNext, scheduleTelemetryFlush]);

  const connectAttemptRef = useRef(0);
  const probeTimerRef = useRef(null);

  const connect = useCallback(() => {
    const attemptId = ++connectAttemptRef.current;
    if (probeTimerRef.current) {
      clearTimeout(probeTimerRef.current);
      probeTimerRef.current = null;
    }
    if (wsRef.current) {
      try { wsRef.current.close(); } catch {}
      wsRef.current = null;
    }
    setIsConnected(false);
    setConnectedPort(null);

    const openPort = (port, fallbackPort = null) => {
      if (connectAttemptRef.current !== attemptId) return;
      const url = `ws://${deviceIp}:${port}`;
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      let opened = false;
      let fellBack = false;

      const triggerFallback = (reason) => {
        if (fellBack || opened || connectAttemptRef.current !== attemptId) return;
        fellBack = true;
        if (probeTimerRef.current) {
          clearTimeout(probeTimerRef.current);
          probeTimerRef.current = null;
        }
        try {
          ws.onopen = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.onmessage = null;
          ws.close();
        } catch {}
        if (fallbackPort != null) {
          addLog(`端口 :${port} 不可用 (${reason})，回退连接 :${fallbackPort}`, 'warning');
          openPort(fallbackPort, null);
        } else {
          setErrorMsg('GCS 无法连接 (:27016 / :27015)，请检查设备链路');
          setIsConnected(false);
          setConnectedPort(null);
        }
      };

      if (fallbackPort != null) {
        probeTimerRef.current = setTimeout(() => {
          triggerFallback('探测超时');
        }, GCS_PROBE_TIMEOUT_MS);
      }

      ws.onopen = () => {
        if (connectAttemptRef.current !== attemptId) {
          try { ws.close(); } catch {}
          return;
        }
        opened = true;
        if (probeTimerRef.current) {
          clearTimeout(probeTimerRef.current);
          probeTimerRef.current = null;
        }
        setIsConnected(true);
        setConnectedPort(port);
        setDeviceSerial(null);
        setBuildInfo(null);
        onDeviceSerialUpdate?.(null);
        onBuildInfoUpdate?.(null);
        setErrorMsg('');
        addLog(`GCS 已连接 ${url}`, 'success');
        // Query hardware device serial (MSP_UID 160) & build info (MSP_BUILD_INFO 5) — optional, non-blocking
        try {
          ws.send(createMSPFrame(MSP_COMMANDS.MSP_UID));
          ws.send(createMSPFrame(MSP_COMMANDS.MSP_BUILD_INFO));
        } catch {}
        isPollingRef.current = true;
        currentPollIndex.current = 0;
        pollRoundRef.current = 0;
        cmd31DrainCountRef.current = 0;
        activePollCmdRef.current = null;
        pollNext();
      };
      ws.onmessage = handleMessage;
      ws.onerror = () => {
        if (!opened) {
          triggerFallback('连接失败');
        } else if (connectAttemptRef.current === attemptId) {
          setErrorMsg(`GCS (:${port}) 链路异常`);
          setIsConnected(false);
        }
      };
      ws.onclose = () => {
        if (!opened) {
          triggerFallback('连接关闭');
        } else if (connectAttemptRef.current === attemptId) {
          setIsConnected(false);
          setConnectedPort(null);
          setDeviceSerial(null);
          setBuildInfo(null);
          onDeviceSerialUpdate?.(null);
          onBuildInfoUpdate?.(null);
          isPollingRef.current = false;
        }
      };
    };

    // 优先探测并连接 27016；仅当 27016 不可用时才回退连接 27015（27016 可用时不触碰 27015）
    openPort(GCS_PRIMARY_PORT, GCS_FALLBACK_PORT);
  }, [addLog, deviceIp, handleMessage, pollNext]);

  const disconnect = useCallback(() => {
    connectAttemptRef.current += 1;
    isPollingRef.current = false;
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    if (pollPaceTimerRef.current) {
      clearTimeout(pollPaceTimerRef.current);
      pollPaceTimerRef.current = null;
    }
    if (telemetryRafRef.current != null) {
      cancelAnimationFrame(telemetryRafRef.current);
      telemetryRafRef.current = null;
    }
    if (probeTimerRef.current) {
      clearTimeout(probeTimerRef.current);
      probeTimerRef.current = null;
    }
    if (wsRef.current) {
      try { wsRef.current.close(); } catch {}
      wsRef.current = null;
    }
    setIsConnected(false);
    setConnectedPort(null);
  }, []);

  useEffect(() => {
    if (shouldConnect) connect();
    else disconnect();
    return () => disconnect();
  }, [connect, disconnect, shouldConnect]);

  // Gemini Robotics-ER 2 具身控制代理
  const getTelemetrySnapshot = useCallback(() => {
    const t = telemetryRef.current;
    const lk = targetLockRef.current;
    const act = er2ActionStatusRef.current;
    const lastFrame = captureFrame ? captureFrame() : null;
    return {
      gcs_connected: isConnected,
      armed: t.armed,
      roll_deg: t.roll,
      pitch_deg: t.pitch,
      yaw_deg: t.yaw,
      altitude_m: t.altitudeM,
      vario_cms: t.varioCmS,
      battery_v: t.batteryVoltage,
      active_mode: lk?.activeModeName || 'NONE',
      locked_track_id: lk?.selected ? lk.selectedTrackId : 0,
      er2_action: act ? {
        protocol_version: act.protocolVersion || 1,
        skill_id: act.skillId,
        state: act.state,
        low_agl_guard: act.lowAglGuard,
        dwell_verified: Boolean(act.dwellVerified),
        rem_x_cm: act.remXCm,
        rem_y_cm: act.remYCm,
        rem_z_cm: act.remZCm,
        rem_yaw_deg: act.remYawDeg,
        action_seq: act.actionSeq ?? null,
        fault_flags: act.faultFlags ?? null,
        vx_body_cms: act.vxBodyCms ?? null,
        vy_body_cms: act.vyBodyCms ?? null,
        vz_body_cms: act.vzBodyCms ?? null
      } : null,
      yolo_targets: (latestYoloRef.current || []).slice(0, 6).map((b) => ({
        track_id: b.trackId,
        class_id: b.classId,
        conf: b.confidence,
        box_px: [b.x1, b.y1, b.x2, b.y2]
      })),
      frameFlipped: Boolean(lastFrame?.flipped)
    };
  }, [captureFrame, isConnected]);

  const er2Agent = useEr2Agent({
    isConnected,
    sendCmd31Payload,
    captureFrame,
    getTelemetrySnapshot,
    onAnnotationUpdate: onEr2AnnotationUpdate
  });

  er2HandleActionStatusRef.current = er2Agent.handleActionStatus;
  er2NotifyPilotOverrideRef.current = er2Agent.notifyPilotOverride;

  useEffect(() => {
    if (onEr2RunningChange) onEr2RunningChange(er2Agent.isRunning || er2Agent.liveConnected);
  }, [er2Agent.isRunning, er2Agent.liveConnected, onEr2RunningChange]);

  // 状态解析
  const anyTrackActive = trackingOn || flightFollowOn || rangeHoldOn;
  const boxFresh = Boolean(boxStatus && trackClock - boxStatus.receivedAt < BOX_STATUS_STALE_MS);
  const isBoxModeOn = Boolean(boxFresh && boxStatus?.boxOn);
  const targetLockFresh = Boolean(targetLock && trackClock - targetLock.receivedAt < TARGET_LOCK_STALE_MS);
  const er2ActionFresh = Boolean(er2ActionStatus && trackClock - er2ActionStatus.receivedAt < ER2_ACTION_STALE_MS);
  const lockedTrackId = targetLockFresh && targetLock?.selected ? targetLock.selectedTrackId : 0;
  const targetLockHolding = Boolean(targetLockFresh && lockedTrackId > 0 && (targetLock?.holding || targetLock?.lostMs > 0));
  const needsTargetLockPrompt = Boolean(
    isConnected &&
    lockedTrackId === 0 &&
    (anyTrackActive || (isBoxModeOn && !boxStatus?.manualYawMode))
  );

  return (
    <div className="msp-card modern-gcs">
      {/* 顶部主状态栏 */}
      <div className="gcs-topbar">
        <div className="topbar-left">
          <div className={`status-pill ${isConnected ? 'online' : 'offline'}`}>
            <span className="dot"></span>
            {isConnected ? `GCS 链路正常 (:${connectedPort})` : 'GCS 离线'}
          </div>
          {!isStreamActive && (
            <button
              type="button"
              className={`action-pill gcs-connect-btn ${manualGcsConnect ? 'connected' : ''}`}
              onClick={() => setManualGcsConnect(v => !v)}
            >
              {manualGcsConnect ? '断开 GCS' : '直连 GCS'}
            </button>
          )}
          <div className={`arm-status-pill ${telemetry.armed === 'ARMED' ? 'armed' : 'disarmed'}`}>
            {telemetry.armed === 'ARMED' ? '已解锁' : '已上锁'}
          </div>
          {isConnected && deviceSerial && (
            <button
              type="button"
              className="action-pill"
              style={{ fontFamily: 'monospace', fontSize: '0.7rem', letterSpacing: '0.03em' }}
              title="点击复制飞控设备序列号 (MSP_UID 160)"
              onClick={() => {
                navigator.clipboard?.writeText(deviceSerial).then(() => {
                  setSerialCopied(true);
                  window.setTimeout(() => setSerialCopied(false), 1500);
                }).catch(() => {});
              }}
            >
              SN: {deviceSerial}{serialCopied ? ' ✓' : ''}
            </button>
          )}
          {isConnected && buildInfo && (buildInfo.hash || buildInfo.date) && (
            <button
              type="button"
              className="action-pill"
              style={{ fontFamily: 'monospace', fontSize: '0.7rem', letterSpacing: '0.02em' }}
              title={`构建时间: ${buildInfo.date || '—'}\nSRC: ${buildInfo.hash || '—'} · APM: ${buildInfo.apm || '—'}\nRC: ${buildInfo.rc || '—'} · IMU: ${buildInfo.imu || '—'} · BARO: ${buildInfo.baro || '—'}\n点击复制全部构建信息 (MSP_BUILD_INFO 5)`}
              onClick={() => {
                const summary = `date=${buildInfo.date} hash=${buildInfo.hash} apm=${buildInfo.apm} rc=${buildInfo.rc} imu=${buildInfo.imu} baro=${buildInfo.baro}`;
                navigator.clipboard?.writeText(summary).then(() => {
                  setBuildCopied(true);
                  window.setTimeout(() => setBuildCopied(false), 1500);
                }).catch(() => {});
              }}
            >
              FW: {buildInfo.hash || buildInfo.date.slice(0, 16)}{buildCopied ? ' ✓' : ''}
            </button>
          )}
        </div>
        
        {/* 顶部快捷关键飞控条 */}
        <div className="quick-flight-actions">
          <button 
            type="button"
            className="action-pill arm-btn"
            onClick={() => sendFlightAction('arm')}
            disabled={!isConnected}
          >
            解锁
          </button>
          <button 
            type="button"
            className="action-pill disarm-btn"
            onClick={() => sendFlightAction('disarm')}
            disabled={!isConnected}
          >
            上锁
          </button>
          <button 
            type="button"
            className="action-pill land-btn"
            onClick={() => sendFlightAction('land')}
            disabled={!isConnected}
          >
            降落
          </button>
          <button
            type="button"
            className="action-pill estop-btn"
            onClick={() => er2Agent.triggerEStop(false)}
            disabled={!isConnected && !er2Agent.isRunning && !er2Agent.liveConnected}
            title="立即中断 AI 循环并下发 0xCF 01 急停悬停"
          >
            急停 (CF)
          </button>
        </div>
      </div>

      {errorMsg && <div className="error-alert">{errorMsg}</div>}

      {/* 核心飞行仪表 HUD */}
      <div className="hud-metric-strip">
        <div className="hud-cell">
          <span className="hud-label">姿态 (滚/俯/航)</span>
          <span className="hud-val">{telemetry.roll.toFixed(0)}° / {telemetry.pitch.toFixed(0)}° / {telemetry.yaw.toFixed(0)}°</span>
        </div>
        <div className="hud-cell">
          <span className="hud-label">高度 / 升降</span>
          <span className="hud-val">{telemetry.altitudeM.toFixed(1)}m <small>({telemetry.varioCmS}cm/s)</small></span>
        </div>
        <div className="hud-cell">
          <span className="hud-label">电源</span>
          <span className="hud-val highlight-green">{telemetry.batteryVoltage.toFixed(1)}V <small>({telemetry.amperage.toFixed(1)}A)</small></span>
        </div>
        <div className="hud-cell">
          <span className="hud-label">GPS / 星数</span>
          <span className="hud-val">{gpsFixLabel(telemetry.gpsFix)} ({telemetry.numSat}星)</span>
        </div>
      </div>

      {/* 实时电机输出监控卡片 (CMD 31 · 0xFD 0x04) */}
      {(() => {
        const motorFresh = Boolean(motorStatus && trackClock - motorStatus.receivedAt < MOTOR_STATUS_STALE_MS);
        const motorChannels = motorStatus?.motors?.length ? motorStatus.motors : [null, null, null, null];
        let motorBadgeText = '链路离线';
        let motorBadgeClass = 'idle';
        if (isConnected) {
          if (!motorStatus) {
            motorBadgeText = '等待回传…';
            motorBadgeClass = 'idle';
          } else if (!motorFresh) {
            motorBadgeText = '回传中断';
            motorBadgeClass = 'stale';
          } else if (!motorStatus.valid) {
            motorBadgeText = '数据无效';
            motorBadgeClass = 'stale';
          } else {
            motorBadgeText = motorStatus.armed ? '实时回传 · 已解锁' : '实时回传 · 已上锁';
            motorBadgeClass = motorStatus.armed ? 'armed' : 'active';
          }
        }

        return (
          <div className="motor-telemetry-card">
            <div className="motor-telemetry-header">
              <span className="motor-telemetry-title">实时电机输出 (CMD31 · 0xFD 0x04)</span>
              <span className={`motor-badge ${motorBadgeClass}`}>{motorBadgeText}</span>
            </div>
            <div className="motor-grid">
              {motorChannels.map((pwm, idx) => {
                const isLiveValue = motorFresh && motorStatus?.valid && pwm != null;
                const pct = isLiveValue ? pwmToPercent(pwm) : 0;
                const levelCls = isLiveValue ? motorLevelClass(pwm, motorStatus.armed) : 'na';
                return (
                  <div key={idx} className={`motor-cell ${levelCls}`}>
                    <div className="motor-cell-top">
                      <span className="motor-name">M{idx + 1}</span>
                      <span className="motor-pwm">{isLiveValue ? `${pwm} μs` : '—'}</span>
                    </div>
                    <div className="motor-bar-track">
                      <div className={`motor-bar-fill ${levelCls}`} style={{ width: `${pct}%` }} />
                    </div>
                    <div className="motor-pct">{isLiveValue ? `${pct}%` : 'N/A'}</div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {/* 工作区标签切换导航 */}
      <div className="workspace-tabs">
        <button 
          type="button"
          className={`tab-btn ${activeTab === 'tracking' ? 'active' : ''}`}
          onClick={() => setActiveTab('tracking')}
        >
          AI 智能跟踪 {anyTrackActive && <span className="tab-dot-active"></span>}
        </button>
        <button 
          type="button"
          className={`tab-btn ${activeTab === 'er2' ? 'active' : ''}`}
          onClick={() => setActiveTab('er2')}
        >
          AI 具身 {(er2Agent.isRunning || er2Agent.liveConnected) && <span className="tab-dot-active er2-dot"></span>}
        </button>
        <button 
          type="button"
          className={`tab-btn ${activeTab === 'box' ? 'active' : ''}`}
          onClick={() => setActiveTab('box')}
        >
          箱体模式 (E0) {isBoxModeOn && <span className="tab-dot-active box-dot"></span>}
        </button>
        <button 
          type="button"
          className={`tab-btn ${activeTab === 'flight' ? 'active' : ''}`}
          onClick={() => setActiveTab('flight')}
        >
          导航与云台
        </button>
        <button 
          type="button"
          className={`tab-btn ${activeTab === 'manual' ? 'active' : ''}`}
          onClick={() => setActiveTab('manual')}
        >
          调试与控制台
        </button>
      </div>

      {/* 标签区 ER2: Gemini Robotics-ER 2 具身控制 */}
      {activeTab === 'er2' && (
        <div className="tab-pane er2-pane">
          <Er2ControlPanel
            agent={er2Agent}
            isConnected={isConnected}
            isStreamActive={Boolean(isStreamActive)}
            er2ActionStatus={er2ActionStatus}
            er2ActionFresh={er2ActionFresh}
          />
        </div>
      )}

      {/* 标签区 1: AI 智能跟踪 */}
      {activeTab === 'tracking' && (
        <div className="tab-pane tracking-pane">
          {/* 目标 Track ID 锁定状态提示条 (0xD6 / 0xFD 0x06) */}
          <div className={`target-lock-banner ${lockedTrackId > 0 ? (targetLockHolding ? 'holding' : 'locked') : (needsTargetLockPrompt ? 'prompt' : 'idle')}`}>
            <div className="target-lock-info">
              {lockedTrackId > 0 ? (
                targetLockHolding ? (
                  <>
                    <strong>⏳ 正在等待目标 #{lockedTrackId} 重现…</strong>
                    <small>已丢失 {((targetLock?.lostMs || 0) / 1000).toFixed(1)}s（机端悬停保持，不跳锁其他目标）</small>
                  </>
                ) : (
                  <>
                    <strong>🔒 已锁定目标 #{lockedTrackId}</strong>
                    <small>
                      {targetLock?.visible ? '目标可见' : '等待当前帧匹配'}
                      {targetLock?.activeCtrl ? ' · 闭环追踪控制中' : ' · 待开启跟踪模式'}
                    </small>
                  </>
                )
              ) : needsTargetLockPrompt ? (
                <>
                  <strong>⚠️ 请先点击画面目标框锁定 Track ID</strong>
                  <small>机端已开启跟踪，需点击左侧视频中任一检测框锁定目标后才会闭环追踪</small>
                </>
              ) : (
                <>
                  <strong>未锁定追踪目标 (Track ID)</strong>
                  <small>点击左侧视频画面中任意 0xFE 检测框即可锁定目标，再次点击取消锁定</small>
                </>
              )}
            </div>
            {lockedTrackId > 0 && (
              <button
                type="button"
                className="btn-unlock-target"
                onClick={() => selectTargetTrack(0)}
                disabled={!isConnected}
              >
                解锁目标
              </button>
            )}
          </div>

          <div className="track-controls-grid">
            {/* 跟踪模式选择 */}
            <div className="card-sub-block">
              <div className="sub-title">主跟踪模式 (互斥)</div>
              <div className="track-btn-group">
                <button
                  type="button"
                  className={`track-mode-btn ${trackingOn ? 'active' : ''}`}
                  onClick={() => toggleTrack('yaw')}
                  disabled={!isConnected}
                >
                  <div className="text-wrap">
                    <strong>偏航跟踪 (D1)</strong>
                    <small>机身自转对准目标</small>
                  </div>
                </button>

                <button
                  type="button"
                  className={`track-mode-btn ${flightFollowOn ? 'active' : ''}`}
                  onClick={() => toggleTrack('flight')}
                  disabled={!isConnected}
                >
                  <div className="text-wrap">
                    <strong>平移跟踪 (D3)</strong>
                    <small>机身左右上下平移跟人</small>
                  </div>
                </button>
              </div>
            </div>

            {/* 辅助功能与急停 */}
            <div className="card-sub-block">
              <div className="sub-title">辅助与急停</div>
              <div className="track-btn-group">
                <button
                  type="button"
                  className={`track-mode-btn auxiliary ${rangeHoldOn ? 'active' : ''}`}
                  onClick={() => toggleTrack('range')}
                  disabled={!isConnected}
                >
                  <div className="text-wrap">
                    <strong>后退/定距模式 (D4)</strong>
                    <small>{rangeHoldOn ? '已开启保持距离' : '关闭'}</small>
                  </div>
                </button>

                <button
                  type="button"
                  className="track-mode-btn stop-all"
                  onClick={stopAllTracking}
                  disabled={!anyTrackActive}
                >
                  <div className="text-wrap">
                    <strong>停止所有跟踪</strong>
                    <small>清零跟踪速度指令</small>
                  </div>
                </button>
              </div>
            </div>
          </div>

          {/* 实时机端跟踪状态监控卡片 */}
          <div className="track-feedback-card">
            <div className="feedback-header">
              <span>机端跟踪实时回传监控</span>
              <span className={`status-indicator ${anyTrackActive ? 'active' : 'idle'}`}>
                {anyTrackActive ? '跟踪控制运行中' : '跟踪待机'}
              </span>
            </div>

            <div className="feedback-grid">
              <div className="feedback-cell">
                <span className="label">偏航对准</span>
                <span className="val">
                  {!trackingOn ? '未开启' 
                    : (trackJudge && trackClock - trackJudge.receivedAt < TRACK_JUDGE_STALE_MS) 
                      ? (trackJudge.turn > 0 ? '偏右' : trackJudge.turn < 0 ? '偏左' : '居中') 
                      : '等待回传…'}
                </span>
                <small className="sub-val">
                  {trackingOn && trackJudge && trackClock - trackJudge.receivedAt < TRACK_JUDGE_STALE_MS
                    ? `偏差角 ${formatSigned(viewAngleDeg(trackJudge.errorPx, trackJudge.frameWidth), 1)}°`
                    : '—'}
                </small>
              </div>

              <div className="feedback-cell">
                <span className="label">平移对准</span>
                <span className="val">
                  {!flightFollowOn ? '未开启' 
                    : (flightJudge && trackClock - flightJudge.receivedAt < TRACK_JUDGE_STALE_MS) 
                      ? `水平: ${flightJudge.pan > 0 ? '右' : flightJudge.pan < 0 ? '左' : '中'} · 垂直: ${flightJudge.vert > 0 ? '下' : flightJudge.vert < 0 ? '上' : '中'}` 
                      : '等待回传…'}
                </span>
                <small className="sub-val">
                  {flightFollowOn && flightJudge && trackClock - flightJudge.receivedAt < TRACK_JUDGE_STALE_MS
                    ? formatFlightCommand(flightJudge.speedYCmS, flightJudge.speedZCmS, flightJudge.commanded)
                    : '—'}
                </small>
              </div>

              <div className="feedback-cell">
                <span className="label">跟距判断</span>
                <span className="val">
                  {!rangeHoldOn ? '未开启' 
                    : (rangeJudge && trackClock - rangeJudge.receivedAt < TRACK_JUDGE_STALE_MS) 
                      ? (rangeJudge.sizeErrPx > 16 ? '目标靠近，后退' : rangeJudge.sizeErrPx < -16 ? '目标远离，前进' : '距离保持良好') 
                      : '等待回传…'}
                </span>
                <small className="sub-val">
                  {rangeHoldOn && rangeJudge && trackClock - rangeJudge.receivedAt < TRACK_JUDGE_STALE_MS
                    ? `框: ${rangeJudge.curPx}px (基准 ${rangeJudge.refPx}px)`
                    : '—'}
                </small>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 标签区 2: 纯航向教学 PID 箱体模式 (0xE0 / 0xFD 0x05 v2) */}
      {activeTab === 'box' && (
        <div className="tab-pane box-pane">
          {/* 联动 0xD6 目标锁定状态条 */}
          <div className={`target-lock-banner ${lockedTrackId > 0 ? (targetLockHolding ? 'holding' : 'locked') : (isBoxModeOn && !boxStatus?.manualYawMode ? 'prompt' : 'idle')}`}>
            <div className="target-lock-info">
              {lockedTrackId > 0 ? (
                targetLockHolding ? (
                  <>
                    <strong>⏳ 正在等待目标 #{lockedTrackId} 重现…</strong>
                    <small>已丢失 {((targetLock?.lostMs || 0) / 1000).toFixed(1)}s（保持当前航向，绝不跳锁其他目标）</small>
                  </>
                ) : (
                  <>
                    <strong>🔒 已锁定目标 #{lockedTrackId}</strong>
                    <small>
                      {targetLock?.visible ? '视觉航向跟踪目标可见' : '等待当前帧匹配'}
                      {boxFresh && boxStatus?.manualYawMode ? ' · 当前为手动航向阶跃模式' : ''}
                    </small>
                  </>
                )
              ) : isBoxModeOn && !boxStatus?.manualYawMode ? (
                <>
                  <strong>⚠️ 请先点击左侧视频目标框锁定 Track ID</strong>
                  <small>视觉纯航向模式未锁定目标时保持初始航向；也可下方手动下发航向阶跃 (E0 02)</small>
                </>
              ) : (
                <>
                  <strong>纯航向箱体模式（Roll = 0° · Pitch = 0° 水平锁死）</strong>
                  <small>点击左侧视频 0xFE 检测框锁定 #Track ID 即可纯航向跟随，或使用下方单轴阶跃教学</small>
                </>
              )}
            </div>
            {lockedTrackId > 0 && (
              <button
                type="button"
                className="btn-unlock-target"
                onClick={() => selectTargetTrack(0)}
                disabled={!isConnected}
              >
                解锁目标
              </button>
            )}
          </div>

          {/* 箱体模式总控与怠速油门 */}
          <div className="card-sub-block">
            <div className="sub-title-row">
              <span>纯航向箱体模式 (Roll/Pitch=0° · I=0 · P×1.3 · D×1.25)</span>
              <span className={`motor-badge ${!isConnected ? 'idle' : !boxStatus ? 'idle' : !boxFresh ? 'stale' : boxStatus.boxOn ? 'armed' : 'active'}`}>
                {!isConnected
                  ? '链路离线'
                  : !boxStatus
                    ? '等待 0xFD 0x05…'
                    : !boxFresh
                      ? '回传中断'
                      : boxStatus.boxOn
                        ? `纯航向运行中 · ${boxStatus.manualYawMode ? '手动阶跃' : '视觉航向'}`
                        : '箱体模式已关闭'}
              </span>
            </div>

            <div className="box-idle-row">
              <div className="inline-step">
                <span>怠速油门</span>
                <input
                  type="number"
                  value={boxIdleUs}
                  onChange={e => setBoxIdleUs(Number(e.target.value) || 1200)}
                  onBlur={() => {
                    const clamped = Math.max(BOX_IDLE_MIN_US, Math.min(BOX_IDLE_MAX_US, Math.round(boxIdleUs || 1200)));
                    setBoxIdleUs(clamped);
                    if (isConnected && isBoxModeOn) enableBoxMode(clamped);
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      const clamped = Math.max(BOX_IDLE_MIN_US, Math.min(BOX_IDLE_MAX_US, Math.round(boxIdleUs || 1200)));
                      setBoxIdleUs(clamped);
                      if (isConnected && isBoxModeOn) enableBoxMode(clamped);
                    }
                  }}
                  min={BOX_IDLE_MIN_US}
                  max={BOX_IDLE_MAX_US}
                  step={10}
                />
                <span>μs (上限 1450)</span>
              </div>
              <div className="box-preset-chips">
                {BOX_IDLE_PRESETS.map(us => (
                  <button
                    key={us}
                    type="button"
                    className={`gimbal-chip ${boxIdleUs === us ? 'active' : ''}`}
                    onClick={() => {
                      setBoxIdleUs(us);
                      if (isConnected && isBoxModeOn) enableBoxMode(us);
                    }}
                  >
                    {us}
                  </button>
                ))}
              </div>
            </div>

            <div className="box-action-row">
              <button
                type="button"
                className={`track-mode-btn ${isBoxModeOn ? 'active' : ''}`}
                onClick={() => enableBoxMode(boxIdleUs)}
                disabled={!isConnected}
              >
                <div className="text-wrap">
                  <strong>开启纯航向箱体 ({Math.max(BOX_IDLE_MIN_US, Math.min(BOX_IDLE_MAX_US, Math.round(boxIdleUs)))}μs)</strong>
                  <small>携带当前油门发 E0 01 &lt;u16&gt; · 视觉航向跟踪</small>
                </div>
              </button>
              <button
                type="button"
                className="track-mode-btn stop-all"
                onClick={disableBoxMode}
                disabled={!isConnected}
              >
                <div className="text-wrap">
                  <strong>关闭并恢复 PID (E0 00)</strong>
                  <small>还原 APSconfig 基准姿态 PID</small>
                </div>
              </button>
            </div>
          </div>

          {/* 单轴手动航向阶跃教学控制与视觉切换 */}
          <div className="card-sub-block">
            <div className="sub-title-row">
              <span>单轴航向阶跃控制 (Yaw 相对偏移 · ±90° · Roll/Pitch=0°)</span>
              <button
                type="button"
                className="btn-small-send"
                onClick={resumeBoxVisual}
                disabled={!isConnected}
              >
                切回视觉航向跟踪 (E0 03)
              </button>
            </div>

            <div className="box-sliders-grid">
              <label className="box-slider-row">
                <div className="box-slider-head">
                  <span>手动航向偏移 Yaw Offset（拖动实时下发 E0 02）</span>
                  <strong>{formatSigned(boxManualYawDeg, 1)}°</strong>
                </div>
                <input
                  type="range"
                  min={-BOX_YAW_OFFSET_MAX_DEG}
                  max={BOX_YAW_OFFSET_MAX_DEG}
                  step={1}
                  value={boxManualYawDeg}
                  onChange={e => handleYawSliderChange(e.target.value)}
                  onMouseUp={e => flushYawSliderFinal(e.currentTarget.value)}
                  onTouchEnd={e => flushYawSliderFinal(e.currentTarget.value)}
                />
              </label>
            </div>

            <div className="box-xy-quick-row">
              {BOX_YAW_STEP_PRESETS.map(deg => (
                <button
                  key={deg}
                  type="button"
                  className="alt-chip"
                  disabled={!isConnected}
                  onClick={() => sendBoxManualYaw(deg, deg === 0 ? '箱体航向回中 0° (E0 02)' : `箱体航向阶跃 ${formatSigned(deg)}° (E0 02)`)}
                >
                  {deg === 0 ? '0° 回中' : `${formatSigned(deg)}°`}
                </button>
              ))}
              <button
                type="button"
                className="btn-small-send"
                disabled={!isConnected}
                onClick={() => sendBoxManualYaw(boxManualYawDeg)}
              >
                下发航向阶跃 (E0 02)
              </button>
            </div>
          </div>

          {/* 0xFD 0x05 (v2) 纯航向实时回传监控 */}
          <div className="track-feedback-card">
            <div className="feedback-header">
              <span>纯航向箱体实时回传 (CMD31 · 0xFD 0x05 v2)</span>
              <span className={`status-indicator ${boxFresh && boxStatus?.pidApplied ? 'active' : 'idle'}`}>
                {boxFresh && boxStatus
                  ? `${boxStatus.pidApplied ? '箱体 PID 已生效' : '基准 PID'} · ${boxStatus.armed ? '已解锁' : '已上锁'}`
                  : '等待回传…'}
              </span>
            </div>

            <div className="feedback-grid">
              <div className="feedback-cell">
                <span className="label">航向角 Yaw (目标 / 实际)</span>
                <span className="val">
                  {boxFresh && boxStatus && boxStatus.yawOnly
                    ? `${formatSigned(boxStatus.targetYawDeg, 1)}° / ${formatSigned(boxStatus.actualYawDeg, 1)}°`
                    : '—'}
                </span>
                <small className="sub-val">
                  {boxFresh && boxStatus && boxStatus.yawOnly
                    ? `航向误差 ${formatSigned(boxStatus.yawErrDeg, 1)}°`
                    : '—'}
                </small>
              </div>

              <div className="feedback-cell">
                <span className="label">偏航角速度 (指令 / 实际)</span>
                <span className="val">
                  {boxFresh && boxStatus && boxStatus.yawOnly
                    ? `${formatSigned(boxStatus.yawRateCmdDps, 1)} / ${formatSigned(boxStatus.actualYawRateDps, 1)} °/s`
                    : '—'}
                </span>
                <small className="sub-val">Roll = 0.0° · Pitch = 0.0°</small>
              </div>

              <div className="feedback-cell">
                <span className="label">CBTR 怠速 / 水平像素误差</span>
                <span className="val">
                  {boxFresh && boxStatus ? `${boxStatus.idleThrottleUs} μs` : '—'}
                </span>
                <small className="sub-val">
                  {boxFresh && boxStatus
                    ? (boxStatus.manualYawMode
                      ? '当前：手动航向阶跃模式'
                      : boxStatus.hasVisualTarget
                        ? `目标水平误差 err_x: ${formatSigned(boxStatus.errXPx)} px`
                        : '视觉无目标（保持航向）')
                    : '—'}
                </small>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 标签区 3: 导航与云台 */}
      {activeTab === 'flight' && (
        <div className="tab-pane flight-pane">
          <div className="flight-grid-layout">
            {/* 水平微调罗盘 */}
            <div className="card-sub-block dpad-block">
              <div className="sub-title-row">
                <span>机体系水平相对位移 (D1)</span>
                <div className="inline-step">
                  <span>步长</span>
                  <input 
                    type="number" 
                    value={posStepCm} 
                    onChange={e => setPosStepCm(Number(e.target.value) || 100)} 
                    step={10} min={10} max={2000}
                  />
                  <span>cm</span>
                </div>
              </div>

              <div className="dpad-container">
                <button type="button" className="dpad-btn up" onClick={() => sendPosHoriz(posStepCm, 0, `前进 ${posStepCm}cm`)}>
                  ↑ 前进
                </button>
                <div className="dpad-mid-row">
                  <button type="button" className="dpad-btn left" onClick={() => sendPosHoriz(0, posStepCm, `左移 ${posStepCm}cm`)}>
                    ← 左移
                  </button>
                  <button type="button" className="dpad-btn center" onClick={() => sendPosHoriz(0, 0, '保持 XY (0,0)')}>
                    保持
                  </button>
                  <button type="button" className="dpad-btn right" onClick={() => sendPosHoriz(0, -posStepCm, `右移 ${posStepCm}cm`)}>
                    右移 →
                  </button>
                </div>
                <button type="button" className="dpad-btn down" onClick={() => sendPosHoriz(-posStepCm, 0, `后退 ${posStepCm}cm`)}>
                  ↓ 后退
                </button>
              </div>
            </div>

            {/* 高度控制与云台 */}
            <div className="card-sub-block right-ctrls">
              {/* 高度 */}
              <div className="sub-title-row">
                <span>目标垂直定高 (D2)</span>
                <div className="inline-step">
                  <input 
                    type="number" 
                    value={vertAltCm} 
                    onChange={e => setVertAltCm(Number(e.target.value) || 0)} 
                    step={10} min={0} max={5000}
                  />
                  <span>cm</span>
                  <button type="button" className="btn-small-send" onClick={() => sendPosVert(vertAltCm)}>前往</button>
                </div>
              </div>
              <div className="quick-alt-row">
                {[100, 200, 300, 500].map(h => (
                  <button key={h} type="button" className="alt-chip" onClick={() => { setVertAltCm(h); sendPosVert(h, `定高 ${h}cm`); }}>
                    {h / 100}米
                  </button>
                ))}
              </div>

              {/* 云台与激光 */}
              <div className="sub-title-row mt-12">
                <span>云台俯仰与激光 (0xFB)</span>
                <span className="gimbal-status-text">{gimbalPwm}μs · 激光{laserOn ? '开' : '关'}</span>
              </div>
              <div className="gimbal-btn-bar">
                {GIMBAL_PWM_PRESETS.map(pwm => (
                  <button 
                    key={pwm} 
                    type="button" 
                    className={`gimbal-chip ${gimbalPwm === pwm ? 'active' : ''}`}
                    onClick={() => sendGimbalPwm(pwm)}
                  >
                    {pwm === 1500 ? '中位' : `${pwm}`}
                  </button>
                ))}
                <button 
                  type="button" 
                  className={`gimbal-chip laser-toggle ${laserOn ? 'laser-active' : ''}`}
                  onClick={() => sendGimbalPwm(gimbalPwm, !laserOn)}
                >
                  激光{laserOn ? '关' : '开'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

            {/* 标签区 3: 调试与控制台 */}
      {activeTab === 'manual' && (
        <div className="tab-pane manual-pane">
          {/* 快捷指令 */}
          <div className="card-sub-block">
            <div className="sub-title-row">
              <span>快捷指令集</span>
              <button className="btn-clear" onClick={() => setShortcuts(DEFAULT_SHORTCUTS)}>恢复默认</button>
            </div>
            <div className="shortcut-chips">
              {shortcuts.map((sc, i) => (
                <div key={i} className="shortcut-pill">
                  <span className="sc-name" onClick={() => runShortcut(sc)}>{sc.name}</span>
                  <span className="sc-del" onClick={(e) => deleteShortcut(e, sc.name)}>×</span>
                </div>
              ))}
            </div>
          </div>

          {/* 手动下发 */}
          <div className="manual-send-row">
            <input 
              type="text" 
              className="hex-input"
              value={customPayloadHex} 
              onChange={e => setCustomPayloadHex(e.target.value)} 
              placeholder="载荷十六进制 (例如 CC 01 或 D1 64 00 00 00)"
            />
            <input 
              type="text" 
              className="name-input"
              value={newShortcutName} 
              onChange={e => setNewShortcutName(e.target.value)} 
              placeholder="快捷名称"
            />
            <button type="button" className="btn btn-secondary" onClick={saveShortcut}>保存</button>
            <button type="button" className="btn btn-primary" onClick={() => {
              const parts = customPayloadHex.trim().split(/\s+/).filter(Boolean);
              const bytes = parts.map(p => parseInt(p, 16)).filter(b => !isNaN(b));
              sendCmd31Payload(bytes, '手动 CMD 31');
            }}>发送</button>
          </div>

          {/* 控制台输出 */}
          <div className="log-console-wrap">
            <div className="log-header">
              <span>实时指令与通信日志</span>
              <button className="btn-clear" onClick={() => setLogs([])}>清空日志</button>
            </div>
            <div className="log-list">
              {logs.map((log, i) => (
                <div key={i} className={`log-line ${log.type}`}>
                  <span className="time">[{log.time}]</span>
                  <span className="text">{log.text}</span>
                </div>
              ))}
              {logs.length === 0 && <div className="no-logs">暂无通信日志</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
