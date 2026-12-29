import React, { useState, useRef, useCallback, useEffect } from 'react';
import { VideoPlayer } from './components/VideoPlayer';
import { MspDashboard } from './components/MspDashboard';
import { GcsMapView } from './components/GcsMapView';
import { Ins3dView } from './components/Ins3dView';
import {
  UWB_CAL_STATES,
  bodyFluToRoomEnu,
  roomEnuToBodyFlu,
  hasValidAnchorCoords,
  normalizeUwbBackup,
  anchorBackupSignature,
  exportUwbBackupJson,
  buildUwbRestoreCommands,
  buildUwbGuidedCancelPayload,
  buildUwbGuidedCapturePayload,
  buildUwbHeadingCapturePayload,
  buildUwbHeadingSolvePayload,
  buildUwbHeadingCancelPayload,
  createAnchorPageReassembler,
  loadUwbBackupFromStorage,
  saveUwbBackupToStorage
} from './utils/uwbProtocol';
import './App.css';

function App() {
  const [currentPage, setCurrentPage] = useState('flight'); // 'flight' | 'ins3d' | 'map'
  const currentPageRef = useRef('flight');
  currentPageRef.current = currentPage;
  const latestResolvedInsRef = useRef(null);
  const insTrailRef = useRef([]);
  const uwbTrailRef = useRef([]);
  const lastInsUiCommitRef = useRef(0);
  const lastUwbUiCommitRef = useRef(0);
  const lastTelUiCommitRef = useRef(0);
  const [yoloBox, setYoloBox] = useState(null);
  const [targetLockStatus, setTargetLockStatus] = useState(null);
  const [er2Annotations, setEr2Annotations] = useState(null);
  const [er2Running, setEr2Running] = useState(false);
  const [uwbStatus, setUwbStatus] = useState(null);
  const [uwbTrail, setUwbTrail] = useState([]);
  const [uwbAnchors, setUwbAnchors] = useState([]);
  const [uwbBackup, setUwbBackup] = useState(() => loadUwbBackupFromStorage());
  const [uwbRestoreNotice, setUwbRestoreNotice] = useState('');
  const [ins3dSideTab, setIns3dSideTab] = useState('monitor'); // 'monitor' | 'cal'
  const [aux6State, setAux6State] = useState({ high: false, pwm: null, source: null, lastTriggerAt: 0 });
  const [selectedAnchorId, setSelectedAnchorId] = useState(null);
  const [recordedHeadingIds, setRecordedHeadingIds] = useState([]);
  const [inPlaceNotice, setInPlaceNotice] = useState('');
  const [lastCalCard, setLastCalCard] = useState(1);
  const [ins3d, setIns3d] = useState(null);
  const [insTrail, setInsTrail] = useState([]);
  const [roomYawOffsetDeg, setRoomYawOffsetDeg] = useState(() => {
    const cached = loadUwbBackupFromStorage();
    return cached && Number.isFinite(cached.roomYawOffsetDeg) ? cached.roomYawOffsetDeg : 0;
  });
  const [insTareActive, setInsTareActive] = useState(false);
  const roomYawOffsetRef = useRef(0);
  roomYawOffsetRef.current = roomYawOffsetDeg;
  const uwbBackupSigRef = useRef(anchorBackupSignature(uwbBackup));
  const anchorReassemblerRef = useRef(null);
  if (!anchorReassemblerRef.current) anchorReassemblerRef.current = createAnchorPageReassembler();
  const latestYawRef = useRef(0);
  const latestArmedRef = useRef(false);
  const latestAnchorsRef = useRef([]);
  latestAnchorsRef.current = uwbAnchors;
  const ins3dSideTabRef = useRef('monitor');
  ins3dSideTabRef.current = ins3dSideTab;
  const selectedAnchorIdRef = useRef(null);
  selectedAnchorIdRef.current = selectedAnchorId;
  const recordedHeadingIdsRef = useRef([]);
  recordedHeadingIdsRef.current = recordedHeadingIds;
  const prevCalStateRef = useRef(null);
  const aux6PrevHighRef = useRef(false);
  const aux6LastEdgeTsRef = useRef(0);
  const latestInsRef = useRef(null);
  const latestUwbRef = useRef(null);
  const insTareRef = useRef({ x: 0, y: 0, worldFrame: true, active: false });
  const localEnuIntRef = useRef({ x: 0, y: 0, ts: 0, initialized: false });

  const uwbBackupRef = useRef(uwbBackup);
  uwbBackupRef.current = uwbBackup;
  const handleUwbAnchorsUpdate = useCallback((pktOrList) => {
    let anchors = [];
    if (Array.isArray(pktOrList)) {
      anchors = pktOrList;
    } else if (pktOrList?.isUwbAnchors) {
      const assembled = anchorReassemblerRef.current.push(pktOrList);
      if (!assembled) return;
      anchors = assembled.anchors;
    } else {
      return;
    }
    setUwbAnchors(anchors);
    if (anchors.length === 0) {
      setSelectedAnchorId(null);
      recordedHeadingIdsRef.current = [];
      setRecordedHeadingIds([]);
      return;
    }
    if (selectedAnchorIdRef.current == null || !anchors.some((a) => a.id === selectedAnchorIdRef.current)) {
      setSelectedAnchorId(anchors[0].id);
    }
    if (!hasValidAnchorCoords(anchors)) return;
    const prevById = new Map((uwbBackupRef.current?.anchors || []).map((a) => [a.id, a]));
    const mergedAnchors = anchors.map((a) => {
      const prev = prevById.get(a.id);
      return prev ? { ...a, zMm: prev.zMm || 0, offsetMm: prev.offsetMm || 0 } : a;
    });
    const candidate = normalizeUwbBackup({
      anchors: mergedAnchors,
      roomYawOffsetDeg: roomYawOffsetRef.current,
      side: latestUwbRef.current?.side ?? 1,
      savedAt: new Date().toISOString()
    });
    if (!candidate) return;
    const sig = anchorBackupSignature(candidate);
    if (sig && sig !== uwbBackupSigRef.current) {
      uwbBackupSigRef.current = sig;
      const saved = saveUwbBackupToStorage(candidate);
      if (saved) setUwbBackup(saved);
    }
  }, []);

  const handleChangeRoomYawOffsetDeg = useCallback((nextYaw) => {
    const val = Number.isFinite(Number(nextYaw)) ? Number(nextYaw) : 0;
    setRoomYawOffsetDeg(val);
    setUwbBackup((prev) => {
      if (!prev) return prev;
      const updated = normalizeUwbBackup({ ...prev, roomYawOffsetDeg: val, savedAt: new Date().toISOString() });
      if (!updated) return prev;
      uwbBackupSigRef.current = anchorBackupSignature(updated);
      return saveUwbBackupToStorage(updated) || updated;
    });
  }, []);

  const handleRestoreUwbBackup = useCallback((backupOverride = null) => {
    const target = normalizeUwbBackup(backupOverride || uwbBackup);
    if (!target) {
      setUwbRestoreNotice('尚无有效的本地缓存基站坐标');
      return false;
    }
    const cmds = buildUwbRestoreCommands(target);
    if (!cmds.length || !sendCmd31HandlerRef.current) {
      setUwbRestoreNotice('飞控未连接，无法下发恢复指令');
      return false;
    }
    setUwbRestoreNotice(`正在下发 ${target.anchors.length} 站坐标 + 航向 + 保存落盘…`);
    cmds.forEach((c, idx) => {
      window.setTimeout(() => {
        sendCmd31HandlerRef.current?.(c.payload, c.label);
        if (idx === cmds.length - 1) {
          setUwbRestoreNotice(`✅ 已一键恢复 ${target.anchors.length} 站坐标 (a${target.anchors.map((a) => a.id).join(', a')}) 并落盘 (DC 09/0A)`);
        }
      }, idx * 45);
    });
    return true;
  }, [uwbBackup]);

  const handleExportUwbBackup = useCallback(() => {
    const source = hasValidAnchorCoords(uwbAnchors)
      ? { anchors: uwbAnchors, roomYawOffsetDeg: roomYawOffsetRef.current, side: latestUwbRef.current?.side ?? 1 }
      : uwbBackup;
    const json = exportUwbBackupJson(source);
    if (!json) {
      setUwbRestoreNotice('当前无有效基站坐标可导出');
      return;
    }
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `uwb_anchors_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setUwbRestoreNotice('✅ 已导出 uwb_anchors JSON 文件');
  }, [uwbAnchors, uwbBackup]);

  const handleImportUwbBackup = useCallback((jsonText) => {
    try {
      const parsed = JSON.parse(jsonText);
      const norm = normalizeUwbBackup(parsed);
      if (!norm) {
        setUwbRestoreNotice('❌ JSON 中未找到有效的基站坐标（至少需要 2 站非零坐标）');
        return false;
      }
      uwbBackupSigRef.current = anchorBackupSignature(norm);
      const saved = saveUwbBackupToStorage(norm) || norm;
      setUwbBackup(saved);
      if (Number.isFinite(saved.roomYawOffsetDeg)) {
        setRoomYawOffsetDeg(saved.roomYawOffsetDeg);
      }
      setUwbRestoreNotice(`✅ 已导入 ${saved.anchors.length} 站缓存 (a${saved.anchors.map((a) => a.id).join(', a')})，点击「一键恢复到飞控」即可灌回`);
      return true;
    } catch {
      setUwbRestoreNotice('❌ JSON 解析失败，请检查文件格式');
      return false;
    }
  }, []);

  // Step 1 (Rev 3.1): Start capture (clears old points immediately when starting a fresh round) or Reset
  const clearLocalAnchorSession = useCallback(() => {
    anchorReassemblerRef.current?.reset();
    setUwbAnchors([]);
    setSelectedAnchorId(null);
    recordedHeadingIdsRef.current = [];
    setRecordedHeadingIds([]);
    setInPlaceNotice('');
  }, []);

  const handleStep1Capture = useCallback((hoverCm = 20) => {
    const uwb = latestUwbRef.current;
    const continuingStep1 = uwb?.calSessionStep === 1 && (uwb?.calStep || 0) >= 1;
    if (!continuingStep1) {
      clearLocalAnchorSession();
    }
    setLastCalCard(1);
    const hMm = Math.max(50, Math.round((Number(hoverCm) || 20) * 10));
    sendCmd31HandlerRef.current?.(buildUwbGuidedCapturePayload(hMm, 2500), `采集当前站 h=${hMm}mm (DC 02)`);
  }, [clearLocalAnchorSession]);

  const handleStep1Reset = useCallback(() => {
    clearLocalAnchorSession();
    setLastCalCard(1);
    sendCmd31HandlerRef.current?.(buildUwbGuidedCancelPayload(), '取消重置建图并清空旧点 (DC 04)');
  }, [clearLocalAnchorSession]);

  // Step 2 (Rev 3.1): Send 0xDC 0x0C (CAL_HEADING_CAPTURE) to sky-side for target_anchor_id
  const handleRecordInPlaceAnchor = useCallback((anchorId) => {
    const id = Number(anchorId);
    if (!Number.isFinite(id) || id < 0 || id > 254) {
      setInPlaceNotice('⚠️ 请先在地图或列表中选择目标基站');
      return false;
    }
    if (!sendCmd31HandlerRef.current) {
      setInPlaceNotice('⚠️ 飞控未连接，无法发送指向采样指令');
      return false;
    }
    setLastCalCard(2);
    sendCmd31HandlerRef.current(
      buildUwbHeadingCapturePayload(id, 600),
      `记录机头指向基站 a${id} (DC 0C)`
    );
    const nextIds = recordedHeadingIdsRef.current.includes(id)
      ? recordedHeadingIdsRef.current
      : [...recordedHeadingIdsRef.current, id];
    recordedHeadingIdsRef.current = nextIds;
    setRecordedHeadingIds(nextIds);
    setInPlaceNotice(`已记录指向 a${id}（共 ${nextIds.length} 站）`);
    return true;
  }, []);

  // Step 2 (Rev 3.1): Send 0xDC 0x0D (CAL_HEADING_SOLVE) — K=1 quick heading sync; K>=2 auto mirror flip + heading lock
  const handleSolveInPlaceCalibration = useCallback(() => {
    if (!sendCmd31HandlerRef.current) {
      setInPlaceNotice('⚠️ 飞控未连接，无法发送应用航向指令');
      return false;
    }
    setLastCalCard(2);
    const count = Math.max(
      recordedHeadingIdsRef.current.length,
      latestUwbRef.current?.calSessionStep === 2 ? (latestUwbRef.current?.calStep || 0) : 0
    );
    sendCmd31HandlerRef.current(
      buildUwbHeadingSolvePayload(),
      count <= 1 ? '单站快对航向 (DC 0D)' : '自动判正反面并锁航向 (DC 0D)'
    );
    setInPlaceNotice(count <= 1 ? '正在执行单站快对航向…' : '正在判别地图正反面并锁定航向…');
    return true;
  }, []);

  // Step 2 (Rev 3.1): Send 0xDC 0x0E (CAL_HEADING_CANCEL)
  const handleClearInPlaceSamples = useCallback(() => {
    recordedHeadingIdsRef.current = [];
    setRecordedHeadingIds([]);
    setInPlaceNotice('');
    setLastCalCard(2);
    sendCmd31HandlerRef.current?.(buildUwbHeadingCancelPayload(), '清空第二步指向缓存 (DC 0E)');
  }, []);

  const processAux6Signal = useCallback((high, pwm, source) => {
    const isHigh = Boolean(high);
    const prevHigh = aux6PrevHighRef.current;
    aux6PrevHighRef.current = isHigh;
    const now = Date.now();
    let triggered = false;

    if (!prevHigh && isHigh && now - aux6LastEdgeTsRef.current >= 600) {
      // Only trigger when disarmed OR in calibration tab
      if (!latestArmedRef.current || ins3dSideTabRef.current === 'cal') {
        aux6LastEdgeTsRef.current = now;
        triggered = true;
        const uwb = latestUwbRef.current;
        const inStep1Session = uwb?.calSessionStep === 1 && (uwb?.calStep || 0) > 0;
        const needMappingFirst = latestAnchorsRef.current.length < 2;
        if (inStep1Session || (ins3dSideTabRef.current === 'cal' && needMappingFirst)) {
          // Step 1: unlimited anchor capture (2..N, never auto-solves)
          if (uwb?.calState !== 'SAMPLING') {
            handleStep1Capture(20);
          }
        } else {
          // Step 2: record heading toward selected anchor (or next unsampled anchor) via 0xDC 0x0C
          const allAncs = [...latestAnchorsRef.current].sort((a, b) => a.id - b.id);
          if (allAncs.length >= 1) {
            const curSel = selectedAnchorIdRef.current;
            const targetAnc = allAncs.find((a) => a.id === curSel) || allAncs[0];
            handleRecordInPlaceAnchor(targetAnc.id);
            // Advance selection to next anchor for convenience
            const idx = allAncs.findIndex((a) => a.id === targetAnc.id);
            const nextAnc = allAncs[(idx + 1) % allAncs.length];
            if (nextAnc) setSelectedAnchorId(nextAnc.id);
          } else {
            setInPlaceNotice('⚠️ AUX6 已触发，但尚无已建图基站');
          }
        }
      }
    }

    setAux6State((prev) => {
      if (prev.high === isHigh && prev.pwm === pwm && prev.source === source && !triggered) return prev;
      return {
        high: isHigh,
        pwm: pwm ?? prev.pwm,
        source: source || prev.source,
        lastTriggerAt: triggered ? now : prev.lastTriggerAt
      };
    });
  }, [handleRecordInPlaceAnchor]);

  const handleAux6RcUpdate = useCallback((pwm, high) => {
    if (high == null) return;
    processAux6Signal(high, pwm, 'rc');
  }, [processAux6Signal]);

  const handleUwbStatusUpdate = useCallback((nextUwb) => {
    latestUwbRef.current = nextUwb;
    if (nextUwb && typeof nextUwb.aux6High === 'boolean') {
      processAux6Signal(nextUwb.aux6High, null, 'uwb');
    }
    // Sync room_yaw_offset_deg back from sky-side when Step 2 completes (DONE_SAVED) or on first live sync
    const prevState = prevCalStateRef.current;
    prevCalStateRef.current = nextUwb?.calStateCode ?? null;
    if (
      nextUwb?.calStateCode === UWB_CAL_STATES.DONE_SAVED &&
      prevState !== UWB_CAL_STATES.DONE_SAVED &&
      nextUwb?.skyRoomYawOffsetDeg != null
    ) {
      handleChangeRoomYawOffsetDeg(nextUwb.skyRoomYawOffsetDeg);
      if (nextUwb.calSessionStep === 2) {
        recordedHeadingIdsRef.current = [];
        setRecordedHeadingIds([]);
        setInPlaceNotice(`✅ 飞控已完成航向/正反面解算落盘 (零偏 ≈ ${nextUwb.skyRoomYawOffsetDeg}°)`);
      }
    }
    if (nextUwb?.valid && Number.isFinite(nextUwb.xM) && Number.isFinite(nextUwb.yM)) {
      const prev = uwbTrailRef.current;
      const last = prev[prev.length - 1];
      if (!last || Math.hypot(nextUwb.xM - last.x, nextUwb.yM - last.y) >= 0.008) {
        uwbTrailRef.current = [...prev.slice(-199), { x: nextUwb.xM, y: nextUwb.yM }];
      }
    }
    // Avoid re-rendering root App when user is not on 3D tab; throttle to ~30Hz on 3D tab
    if (currentPageRef.current !== 'ins3d') return;
    const nowMs = performance.now();
    if (nowMs - lastUwbUiCommitRef.current >= 33) {
      lastUwbUiCommitRef.current = nowMs;
      setUwbStatus(nextUwb);
      setUwbTrail(uwbTrailRef.current);
    }
  }, [handleChangeRoomYawOffsetDeg, processAux6Signal]);

  const handleTareInsToUwb = useCallback(() => {
    const ins = latestInsRef.current;
    if (!ins) return;
    const uwb = latestUwbRef.current;
    if (ins.worldFrame) {
      // Rev 4 (world_frame=1): compute Room ENU tare directly (zero double rotation)
      const targetX = uwb?.valid && Number.isFinite(uwb.xM) ? uwb.xM : 0;
      const targetY = uwb?.valid && Number.isFinite(uwb.yM) ? uwb.yM : 0;
      insTareRef.current = {
        x: (ins.posXM || 0) - targetX,
        y: (ins.posYM || 0) - targetY,
        worldFrame: true,
        active: true
      };
    } else {
      const yawDeg = latestYawRef.current || 0;
      const yawOff = roomYawOffsetRef.current || 0;
      let targetBx = 0;
      let targetBy = 0;
      if (uwb?.valid && Number.isFinite(uwb.xM) && Number.isFinite(uwb.yM)) {
        const uwbBody = roomEnuToBodyFlu(uwb.xM, uwb.yM, yawDeg, yawOff);
        targetBx = uwbBody.bx;
        targetBy = uwbBody.by;
      }
      insTareRef.current = {
        x: (ins.posXM || 0) - targetBx,
        y: (ins.posYM || 0) - targetBy,
        worldFrame: false,
        active: true
      };
    }
    setInsTareActive(true);
    insTrailRef.current = [];
    setInsTrail([]);
  }, []);

  const handleClearInsTare = useCallback(() => {
    insTareRef.current = { x: 0, y: 0, worldFrame: true, active: false };
    setInsTareActive(false);
    insTrailRef.current = [];
    setInsTrail([]);
  }, []);

  const handleIns3dUpdate = useCallback((nextIns) => {
    if (!nextIns) return;
    latestInsRef.current = nextIns;
    const now = nextIns.receivedAt || Date.now();
    const yawDeg = latestYawRef.current || 0;
    const yawOff = roomYawOffsetRef.current || 0;
    const tare = insTareRef.current;
    let enuX = nextIns.posXM;
    let enuY = nextIns.posYM;
    let enuVx = nextIns.velXMps;
    let enuVy = nextIns.velYMps;

    if (nextIns.worldFrame) {
      // Rev 4: sky already outputs Room ENU — NEVER call bodyFluToRoomEnu again!
      if (tare.active && tare.worldFrame) {
        enuX -= tare.x;
        enuY -= tare.y;
      }
      localEnuIntRef.current = { x: enuX, y: enuY, ts: now, initialized: true };
    } else {
      // Legacy Rev 2/3 fallback: sky sends raw Body FLU -> subtract optional body tare then rotate
      const adjPosX = (tare.active && !tare.worldFrame) ? (nextIns.posXM - tare.x) : nextIns.posXM;
      const adjPosY = (tare.active && !tare.worldFrame) ? (nextIns.posYM - tare.y) : nextIns.posYM;
      const vEnu = bodyFluToRoomEnu(nextIns.velXMps, nextIns.velYMps, yawDeg, yawOff);
      enuVx = vEnu.xEnu;
      enuVy = vEnu.yEnu;
      if (nextIns.uwbPosOk) {
        const pEnu = bodyFluToRoomEnu(adjPosX, adjPosY, yawDeg, yawOff);
        enuX = pEnu.xEnu;
        enuY = pEnu.yEnu;
        localEnuIntRef.current = { x: enuX, y: enuY, ts: now, initialized: true };
      } else {
        const st = localEnuIntRef.current;
        if (!st.initialized) {
          st.x = 0;
          st.y = 0;
          st.ts = now;
          st.initialized = true;
        } else {
          const dt = Math.max(0, Math.min(0.25, (now - st.ts) / 1000));
          st.x += enuVx * dt;
          st.y += enuVy * dt;
          st.ts = now;
        }
        enuX = st.x;
        enuY = st.y;
      }
    }

    const resolved = {
      ...nextIns,
      rawPosXM: nextIns.posXM,
      rawPosYM: nextIns.posYM,
      enuPosXM: enuX,
      enuPosYM: enuY,
      enuPosZM: Math.max(0, nextIns.posZM || 0),
      enuVelXMps: enuVx,
      enuVelYMps: enuVy,
      enuVelZMps: nextIns.velZMps || 0
    };
    latestResolvedInsRef.current = resolved;

    if (resolved.insValid && Number.isFinite(enuX) && Number.isFinite(enuY)) {
      const pz = resolved.enuPosZM;
      const prev = insTrailRef.current;
      const last = prev[prev.length - 1];
      if (!last || Math.hypot(enuX - last.x, enuY - last.y, pz - last.z) >= 0.01) {
        insTrailRef.current = [...prev.slice(-239), { x: enuX, y: enuY, z: pz }];
      }
    }
    // Never re-render root App at 50Hz when user is on Flight/Map tab; throttle to ~30Hz on 3D tab
    if (currentPageRef.current !== 'ins3d') return;
    const nowMs = performance.now();
    if (nowMs - lastInsUiCommitRef.current >= 33) {
      lastInsUiCommitRef.current = nowMs;
      setIns3d(resolved);
      setInsTrail(insTrailRef.current);
    }
  }, []);
  const selectTargetHandlerRef = useRef(null);
  const sendCmd31HandlerRef = useRef(null);
  const frameCaptureHandlerRef = useRef(null);
  const registerSendCmd31Handler = useCallback((fn) => {
    sendCmd31HandlerRef.current = fn;
  }, []);
  const handleSendCmd31 = useCallback((payload, label) => {
    return sendCmd31HandlerRef.current ? sendCmd31HandlerRef.current(payload, label) : false;
  }, []);
  const registerSelectTargetHandler = useCallback((fn) => {
    selectTargetHandlerRef.current = fn;
  }, []);
  const handleSelectTargetTrack = useCallback((trackId) => {
    if (selectTargetHandlerRef.current) {
      selectTargetHandlerRef.current(trackId);
    }
  }, []);
  const registerFrameCaptureHandler = useCallback((fn) => {
    frameCaptureHandlerRef.current = fn;
  }, []);
  const captureFrame = useCallback((opts) => {
    return frameCaptureHandlerRef.current ? frameCaptureHandlerRef.current(opts) : null;
  }, []);
  const [streamConnected, setStreamConnected] = useState(false);
  const [deviceIp, setDeviceIp] = useState('192.168.223.1');
  const [deviceSerial, setDeviceSerial] = useState(null);
  const [buildInfo, setBuildInfo] = useState(null);
  const [telemetry, setTelemetry] = useState({
    lat: 0,
    lon: 0,
    altitudeM: 0,
    gpsAlt: 0,
    yaw: 0,
    numSat: 0,
    gpsFix: 'No Fix'
  });
  const handleTelemetryUpdate = useCallback((snap) => {
    if (Number.isFinite(snap?.yaw)) latestYawRef.current = snap.yaw;
    latestArmedRef.current = Boolean(snap?.armed === true || snap?.armed === 'ARMED');
    // Flight tab reads telemetry directly inside MspDashboard; avoid 60Hz root App re-renders while on Flight tab
    if (currentPageRef.current === 'flight') return;
    const nowMs = performance.now();
    if (nowMs - lastTelUiCommitRef.current >= 33) {
      lastTelUiCommitRef.current = nowMs;
      setTelemetry(snap);
    }
  }, []);

  // Immediately flush cached refs to UI when switching to 3D tab
  useEffect(() => {
    if (currentPage === 'ins3d') {
      if (latestResolvedInsRef.current) setIns3d(latestResolvedInsRef.current);
      if (latestUwbRef.current) setUwbStatus(latestUwbRef.current);
      setInsTrail(insTrailRef.current);
      setUwbTrail(uwbTrailRef.current);
    }
  }, [currentPage]);

  return (
    <div className={`app-container ${currentPage === 'map' ? 'map-mode' : ''} ${currentPage === 'ins3d' ? 'ins3d-mode' : ''}`}>
      <header className="app-header">
        <div className="header-logo">
          <div className="pulse-dot"></div>
          <h1>RuAPS Ground Station</h1>
          <div className="header-nav-pills">
            <button 
              type="button" 
              className={`nav-pill-btn ${currentPage === 'flight' ? 'active' : ''}`}
              onClick={() => setCurrentPage('flight')}
            >
              飞行与图传
            </button>
            <button 
              type="button" 
              className={`nav-pill-btn ${currentPage === 'ins3d' ? 'active' : ''}`}
              onClick={() => setCurrentPage('ins3d')}
            >
              3D 估计
            </button>
            <button 
              type="button" 
              className={`nav-pill-btn ${currentPage === 'map' ? 'active' : ''}`}
              onClick={() => setCurrentPage('map')}
            >
              航图与轨迹
            </button>
          </div>
        </div>
        <div
          className="header-subtitle"
          title={buildInfo ? `Build: ${buildInfo.date} | SRC:${buildInfo.hash} APM:${buildInfo.apm} RC:${buildInfo.rc} IMU:${buildInfo.imu} BARO:${buildInfo.baro}` : undefined}
        >
          {deviceSerial ? `SN: ${deviceSerial} · ` : ''}
          {buildInfo?.hash ? `FW: ${buildInfo.hash} · ` : ''}
          WebRTC Ultra-Low Latency Stream & MSP Telemetry Client
        </div>
      </header>

      {/* 顶栏被隐藏时的极简悬浮页面切换器（仅在窄高度下浮现） */}
      <div className="floating-page-switcher">
        <button 
          type="button" 
          className={`compact-pill ${currentPage === 'flight' ? 'active' : ''}`}
          onClick={() => setCurrentPage('flight')}
        >
          图传控制
        </button>
        <button 
          type="button" 
          className={`compact-pill ${currentPage === 'ins3d' ? 'active' : ''}`}
          onClick={() => setCurrentPage('ins3d')}
        >
          3D 估计
        </button>
        <button 
          type="button" 
          className={`compact-pill ${currentPage === 'map' ? 'active' : ''}`}
          onClick={() => setCurrentPage('map')}
        >
          全屏航图
        </button>
      </div>

      <main className="app-main">
        {/* 页面 1：视讯与控制工作台 */}
        <div className={`page-view flight-page-view ${currentPage === 'flight' ? 'active' : 'hidden'}`}>
          <div className="tester-grid">
            <div className="grid-col video-section">
              <VideoPlayer 
                yoloBox={yoloBox}
                targetLockStatus={targetLockStatus}
                onSelectTargetTrack={handleSelectTargetTrack}
                registerFrameCaptureHandler={registerFrameCaptureHandler}
                er2Annotations={er2Annotations}
                er2Running={er2Running}
                onStreamConnected={setStreamConnected} 
                deviceIp={deviceIp}
                onChangeDeviceIp={setDeviceIp}
              />
            </div>
            
            <div className="grid-col dashboard-section">
              <MspDashboard 
                onYoloBoxUpdate={setYoloBox}
                onTargetLockUpdate={setTargetLockStatus}
                registerSelectTargetHandler={registerSelectTargetHandler}
                registerSendCmd31Handler={registerSendCmd31Handler}
                onTelemetryUpdate={handleTelemetryUpdate}
                onUwbStatusUpdate={handleUwbStatusUpdate}
                onUwbAnchorsUpdate={handleUwbAnchorsUpdate}
                onIns3dUpdate={handleIns3dUpdate}
                onAux6RcUpdate={handleAux6RcUpdate}
                onDeviceSerialUpdate={setDeviceSerial}
                onBuildInfoUpdate={setBuildInfo}
                captureFrame={captureFrame}
                onEr2AnnotationUpdate={setEr2Annotations}
                onEr2RunningChange={setEr2Running}
                streamConnected={streamConnected} 
                deviceIp={deviceIp}
              />
            </div>
          </div>
        </div>

        {/* 页面 2：3D 惯导估计与 UWB 融合对比视图 */}
        <div className={`page-view ins3d-page-view ${currentPage === 'ins3d' ? 'active' : 'hidden'}`}>
          <Ins3dView
            telemetry={telemetry}
            ins3d={ins3d}
            insTrail={insTrail}
            uwbStatus={uwbStatus}
            uwbTrail={uwbTrail}
            uwbAnchors={uwbAnchors}
            roomYawOffsetDeg={roomYawOffsetDeg}
            onChangeRoomYawOffsetDeg={handleChangeRoomYawOffsetDeg}
            sideTab={ins3dSideTab}
            onChangeSideTab={setIns3dSideTab}
            lastCalCard={lastCalCard}
            onStep1Capture={handleStep1Capture}
            onStep1Reset={handleStep1Reset}
            aux6State={aux6State}
            selectedAnchorId={selectedAnchorId}
            onSelectAnchorId={setSelectedAnchorId}
            recordedHeadingIds={recordedHeadingIds}
            inPlaceNotice={inPlaceNotice}
            onRecordInPlaceAnchor={handleRecordInPlaceAnchor}
            onSolveInPlaceCalibration={handleSolveInPlaceCalibration}
            onClearInPlaceSamples={handleClearInPlaceSamples}
            uwbBackup={uwbBackup}
            uwbRestoreNotice={uwbRestoreNotice}
            onRestoreUwbBackup={handleRestoreUwbBackup}
            onExportUwbBackup={handleExportUwbBackup}
            onImportUwbBackup={handleImportUwbBackup}
            insTareActive={insTareActive}
            onTareInsToUwb={handleTareInsToUwb}
            onClearInsTare={handleClearInsTare}
            onSendCmd31={handleSendCmd31}
            onClearTrails={() => {
              insTrailRef.current = [];
              uwbTrailRef.current = [];
              setInsTrail([]);
              setUwbTrail([]);
              localEnuIntRef.current = { x: 0, y: 0, ts: Date.now(), initialized: false };
            }}
          />
        </div>

        {/* 页面 3：全屏航图与机位监控（保持背景 MSP 通信不中断） */}
        <div className={`page-view map-page-view ${currentPage === 'map' ? 'active' : 'hidden'}`}>
          <GcsMapView 
            lat={telemetry.lat} 
            lon={telemetry.lon} 
            alt={telemetry.gpsAlt || telemetry.altitudeM} 
            yaw={telemetry.yaw} 
            numSat={telemetry.numSat} 
            isConnected={streamConnected} 
          />
        </div>
      </main>

      {currentPage !== 'map' && (
        <footer className="app-footer">
          <p>RuAPS GClient Testing Suite &copy; 2026. Designed with rich glassmorphism & binary decoding.</p>
        </footer>
      )}
    </div>
  );
}

export default App;
