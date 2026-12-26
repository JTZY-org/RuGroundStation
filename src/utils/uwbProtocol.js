// UWB Ground GUI Telemetry & Calibration Protocol (Contract: uwb-gui-cmd31-v1)
// Downlink: MSP CMD 31 -> 0xFD 0x08 (20B LE, <BBBBhhhHHBBBBH)
// Uplink:   MSP CMD 31 -> 0xDC      (8B LE,  <BBhhh)

export const UWB_SUBCMDS = {
  CAL_REF_POINT: 0x01,
  CAL_GUIDED_CAPTURE: 0x02,
  CAL_GUIDED_SOLVE: 0x03,
  CAL_GUIDED_CANCEL: 0x04,
  CAL_RESET_OFFSETS: 0x05,
  SET_SIDE: 0x06,
  SET_INS_CONFIG: 0x07,
  SET_ROOM_YAW_OFFSET: 0x08,
  SET_ANCHOR_POS: 0x09,
  SAVE_ANCHOR_CONFIG: 0x0A,
  SET_ANCHOR_META: 0x0B,
  CAL_HEADING_CAPTURE: 0x0C,
  CAL_HEADING_SOLVE: 0x0D,
  CAL_HEADING_CANCEL: 0x0E
};

export const UWB_CAL_STATES = {
  IDLE: 0,
  SAMPLING: 1,
  STEP_OK: 2,
  DONE_SAVED: 3,
  ERR_INSUFFICIENT: 4,
  ERR_SOLVE_FAIL: 5,
  ERR_SAVE_FAIL: 6,
  ERR_COLLINEAR: 7
};

export const UWB_CAL_STATE_NAMES = [
  'IDLE',
  'SAMPLING',
  'STEP_OK',
  'DONE_SAVED',
  'ERR_INSUFFICIENT',
  'ERR_SOLVE_FAIL',
  'ERR_SAVE_FAIL',
  'ERR_COLLINEAR'
];

export const UWB_CAL_STATE_LABELS = {
  IDLE: '空闲',
  SAMPLING: '采集中…',
  STEP_OK: '单站采点完成',
  DONE_SAVED: '已校准并保存',
  ERR_INSUFFICIENT: '样本/基站不足',
  ERR_SOLVE_FAIL: '解算失败',
  ERR_SAVE_FAIL: '落盘失败',
  ERR_COLLINEAR: '❌ 三站共线无法建图'
};

export const UWB_CAL_ERR_LABELS = {
  1: '无在线基站 (NO_ANCHOR_ONLINE)',
  2: '有效样本不足 (<3帧)',
  3: '已采基站不足 (<2站)',
  4: '基站间距退化 (<25cm/三角不成立)',
  5: '写入 uwb_anchors.json 失败',
  6: '参数无效 (如悬停高度 <5cm)',
  7: '信标共线过扁 (<0.45m)，请调整基站位置围成面',
  8: '距基站过近 (<35cm)，请将飞机挪远少许再试'
};

export const UWB_CAL_STEP2_ERR_LABELS = {
  1: '无在线基站',
  2: '有效样本不足 (<3帧)',
  3: '已录基站不足',
  5: '写入配置失败',
  6: '指站编号与转角不一致，请核对瞄准的基站编号',
  7: '两站视线夹角过窄 (<15°)，请换指张角更大的基站',
  8: '距基站过近 (<35cm)，请将飞机挪远少许再试'
};

const i16Le = (n) => {
  const v = Math.max(-32768, Math.min(32767, Math.round(Number(n) || 0))) & 0xffff;
  return [v & 0xff, (v >> 8) & 0xff];
};

// Build 8B LE (<BBhhh) uplink payload for 0xDC
export function buildUwbCmdPayload(subcmd, param1 = 0, param2 = 0, param3 = 0) {
  return [
    0xDC,
    subcmd & 0xff,
    ...i16Le(param1),
    ...i16Le(param2),
    ...i16Le(param3)
  ];
}

export const buildUwbRefCalPayload = (refXMm = 0, refYMm = 0, refZMm = 0) =>
  buildUwbCmdPayload(UWB_SUBCMDS.CAL_REF_POINT, refXMm, refYMm, refZMm);

export const buildUwbGuidedCapturePayload = (hoverHMm = 200, sampleMs = 2500) =>
  buildUwbCmdPayload(
    UWB_SUBCMDS.CAL_GUIDED_CAPTURE,
    Math.max(50, Math.round(Number(hoverHMm) || 200)),
    0,
    Math.max(500, Math.round(Number(sampleMs) || 2500))
  );

export const buildUwbGuidedSolvePayload = () =>
  buildUwbCmdPayload(UWB_SUBCMDS.CAL_GUIDED_SOLVE, 0, 0, 0);

export const buildUwbGuidedCancelPayload = () =>
  buildUwbCmdPayload(UWB_SUBCMDS.CAL_GUIDED_CANCEL, 0, 0, 0);

export const buildUwbResetOffsetsPayload = () =>
  buildUwbCmdPayload(UWB_SUBCMDS.CAL_RESET_OFFSETS, 0, 0, 0);

export const buildUwbSetSidePayload = (side = 1) =>
  buildUwbCmdPayload(UWB_SUBCMDS.SET_SIDE, Number(side) < 0 ? -1 : 1, 0, 0);

// 0xDC 0x07 (SET_INS_CONFIG): param1=bit0(enable)|bit1(useSpeed), param2=beta*100, param3=betaSpeed*100
export const buildUwbSetInsConfigPayload = ({ enable = true, useSpeed = true, beta = 1.0, betaSpeed = 2.0 } = {}) => {
  const modeBits = (enable ? 1 : 0) | (enable && useSpeed ? 2 : 0);
  const betaX100 = beta != null && Number.isFinite(Number(beta)) && Number(beta) > 0 ? Math.round(Number(beta) * 100) : 0;
  const betaSpdX100 = betaSpeed != null && Number.isFinite(Number(betaSpeed)) && Number(betaSpeed) > 0 ? Math.round(Number(betaSpeed) * 100) : 0;
  return buildUwbCmdPayload(UWB_SUBCMDS.SET_INS_CONFIG, modeBits, betaX100, betaSpdX100);
};

// 0xDC 0x08 (SET_ROOM_YAW_OFFSET): param1=offset_ddeg (0.1 deg, e.g. 229.0->2290), or 0x7FFF to use aircraft current yaw
export const buildUwbSetRoomYawOffsetPayload = (offsetDeg = null) => {
  const param1 = offsetDeg == null ? 0x7FFF : Math.round(Number(offsetDeg) * 10);
  return buildUwbCmdPayload(UWB_SUBCMDS.SET_ROOM_YAW_OFFSET, param1, 0, 0);
};

// 0xDC 0x09 (SET_ANCHOR_POS): param1=anchor_id, param2=x_mm, param3=y_mm
export const buildUwbSetAnchorPosPayload = (anchorId, xMm = 0, yMm = 0) =>
  buildUwbCmdPayload(UWB_SUBCMDS.SET_ANCHOR_POS, Math.max(0, Math.min(255, Math.round(Number(anchorId) || 0))), xMm, yMm);

// 0xDC 0x0A (SAVE_ANCHOR_CONFIG): param1=1 clears unlisted anchors before atomic save & reload
export const buildUwbSaveAnchorConfigPayload = (clearUnlisted = false) =>
  buildUwbCmdPayload(UWB_SUBCMDS.SAVE_ANCHOR_CONFIG, clearUnlisted ? 1 : 0, 0, 0);

// 0xDC 0x0B (SET_ANCHOR_META): param1=anchor_id, param2=offset_mm, param3=z_mm
export const buildUwbSetAnchorMetaPayload = (anchorId, offsetMm = 0, zMm = 0) =>
  buildUwbCmdPayload(UWB_SUBCMDS.SET_ANCHOR_META, Math.max(0, Math.min(255, Math.round(Number(anchorId) || 0))), offsetMm, zMm);

// 0xDC 0x0C (CAL_HEADING_CAPTURE): param1=target_anchor_id (0..254), param2=sample_ms (default 600), param3=0
export const buildUwbHeadingCapturePayload = (targetAnchorId, sampleMs = 600) =>
  buildUwbCmdPayload(
    UWB_SUBCMDS.CAL_HEADING_CAPTURE,
    Math.max(0, Math.min(254, Math.round(Number(targetAnchorId) || 0))),
    Math.max(200, Math.min(5000, Math.round(Number(sampleMs) || 600))),
    0
  );

// 0xDC 0x0D (CAL_HEADING_SOLVE): K==1 quick heading sync; K>=2 auto mirror flip + circular-mean heading lock
export const buildUwbHeadingSolvePayload = () =>
  buildUwbCmdPayload(UWB_SUBCMDS.CAL_HEADING_SOLVE, 0, 0, 0);

// 0xDC 0x0E (CAL_HEADING_CANCEL): clear Step 2 heading capture buffer
export const buildUwbHeadingCancelPayload = () =>
  buildUwbCmdPayload(UWB_SUBCMDS.CAL_HEADING_CANCEL, 0, 0, 0);

// Decode 20B LE (<BBBBhhhHHBBBBH) downlink payload for 0xFD 0x08
export function decodeUwbStatusPayload(payload) {
  if (!payload || payload.length < 20) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (view.getUint8(0) !== 0xFD || view.getUint8(1) !== 0x08) return null;

  const flags = view.getUint8(2);
  const calStateCode = (flags >> 4) & 0x07;
  const calState = UWB_CAL_STATE_NAMES[calStateCode] || `STATE_${calStateCode}`;
  const rawProgressOrErr = view.getUint8(15);
  const isError = calStateCode >= UWB_CAL_STATES.ERR_INSUFFICIENT;
  const isSampling = calStateCode === UWB_CAL_STATES.SAMPLING;
  const isStep2Bit = !isSampling && (rawProgressOrErr & 0x80) !== 0;
  const errSubcode = isError ? (rawProgressOrErr & 0x7F) : 0;
  const yawQuantized = !isSampling && !isError ? (rawProgressOrErr & 0x7F) : null;
  const skyRoomYawOffsetDeg = yawQuantized != null && yawQuantized <= 120 ? yawQuantized * 3 : null;
  const errLabelMap = isStep2Bit ? UWB_CAL_STEP2_ERR_LABELS : UWB_CAL_ERR_LABELS;
  const xMm = view.getInt16(4, true);
  const yMm = view.getInt16(6, true);
  const zMm = view.getInt16(8, true);
  const rmseMm = view.getUint16(10, true);
  const nearestAnchorId = view.getUint8(16);
  const nearestRawMm = view.getUint16(18, true);

  return {
    isUwbStatus: true,
    flags,
    valid: (flags & 0x01) !== 0,
    sideNeg: (flags & 0x02) !== 0,
    side: (flags & 0x02) !== 0 ? -1 : 1,
    uartOnline: (flags & 0x04) !== 0,
    calibrated: (flags & 0x08) !== 0,
    aux6High: (flags & 0x80) !== 0,
    calStateCode,
    calState,
    calStateLabel: UWB_CAL_STATE_LABELS[calState] || calState,
    anchorCount: view.getUint8(3),
    xMm,
    yMm,
    zMm,
    xM: xMm / 1000,
    yM: yMm / 1000,
    zM: zMm / 1000,
    rmseMm,
    rmseCm: rmseMm / 10,
    onlineMask: view.getUint16(12, true),
    calStep: view.getUint8(14),
    calSessionStep: isStep2Bit ? 2 : 1,
    calProgressPct: isSampling ? rawProgressOrErr : 0,
    skyRoomYawOffsetDeg,
    calErrCode: errSubcode,
    calErrLabel: isError ? (errLabelMap[errSubcode] || UWB_CAL_ERR_LABELS[errSubcode] || `错误码 ${errSubcode}`) : '',
    nearestAnchorId: nearestAnchorId === 0xFF ? null : nearestAnchorId,
    seq: view.getUint8(17),
    nearestRawMm,
    nearestRawCm: nearestRawMm / 10
  };
}

// Decode 0xFD 0x09 — Paged UWB Anchor Coordinate Table (Rev 3: <BBBB + count * <Bhh + optional 3B trailer)
export function decodeUwbAnchorsPayload(payload) {
  if (!payload || payload.length < 4) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (view.getUint8(0) !== 0xFD || view.getUint8(1) !== 0x09) return null;
  const count = view.getUint8(2);
  const seq = view.getUint8(3);
  if (count > 8 || payload.length < 4 + count * 5) return null;

  const trailerOff = 4 + count * 5;
  const hasTrailer = payload.length >= trailerOff + 3;
  const totalCount = hasTrailer ? view.getUint8(trailerOff) : count;
  const pageStart = hasTrailer ? view.getUint8(trailerOff + 1) : 0;
  const chunkOnlineMask = hasTrailer ? view.getUint8(trailerOff + 2) : null;

  const anchors = [];
  for (let i = 0; i < count; i++) {
    const off = 4 + i * 5;
    const id = view.getUint8(off);
    const xMm = view.getInt16(off + 1, true);
    const yMm = view.getInt16(off + 3, true);
    anchors.push({
      slot: pageStart + i,
      id,
      xMm,
      yMm,
      xM: xMm / 1000,
      yM: yMm / 1000,
      online: chunkOnlineMask != null ? (chunkOnlineMask & (1 << i)) !== 0 : null
    });
  }
  return {
    isUwbAnchors: true,
    count,
    seq,
    hasTrailer,
    totalCount,
    pageStart,
    chunkOnlineMask,
    anchors
  };
}

// Pure stateful page reassembler for 0xFD 0x09 Rev 3 (supports 2..250 anchors across pages)
export function createAnchorPageReassembler() {
  let activeSeq = null;
  let totalCount = 0;
  const slots = new Map(); // slotIndex -> anchor

  return {
    push(pkt) {
      if (!pkt || !pkt.isUwbAnchors) return null;
      const nextTotal = pkt.hasTrailer ? pkt.totalCount : pkt.count;
      const start = pkt.hasTrailer ? pkt.pageStart : 0;
      if (nextTotal === 0 || (pkt.count === 0 && start === 0)) {
        activeSeq = pkt.seq;
        totalCount = 0;
        slots.clear();
        return {
          seq: activeSeq,
          totalCount: 0,
          receivedCount: 0,
          complete: true,
          pageStart: 0,
          anchors: []
        };
      }
      if (activeSeq !== pkt.seq || nextTotal < totalCount) {
        activeSeq = pkt.seq;
        slots.clear();
      }
      totalCount = nextTotal;
      for (const a of pkt.anchors || []) {
        slots.set(a.slot, a);
      }
      // Trim any stale slots beyond totalCount
      for (const k of Array.from(slots.keys())) {
        if (k >= totalCount) slots.delete(k);
      }
      const list = Array.from(slots.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v);
      return {
        seq: activeSeq,
        totalCount,
        receivedCount: list.length,
        complete: totalCount === 0 || list.length >= totalCount,
        pageStart: start,
        anchors: list
      };
    },
    reset() {
      activeSeq = null;
      totalCount = 0;
      slots.clear();
    }
  };
}

// Decode 0xFD 0x0A — 3D INS Fused Telemetry (20B LE, <BBBBhhhhhhHh)
// flags: bit0=ins_valid, bit1=uwb_pos_ok, bit2=uwb_spd_ok, bit3=rangefinder_ok, bit4=world_frame, bit5=armed
export function decodeIns3dStatusPayload(payload) {
  if (!payload || payload.length < 20) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (view.getUint8(0) !== 0xFD || view.getUint8(1) !== 0x0A) return null;

  const flags = view.getUint8(2);
  const seq = view.getUint8(3);
  const posXMm = view.getInt16(4, true);
  const posYMm = view.getInt16(6, true);
  const posZMm = view.getInt16(8, true);
  const velXCms = view.getInt16(10, true);
  const velYCms = view.getInt16(12, true);
  const velZCms = view.getInt16(14, true);
  const rawRangeMm = view.getUint16(16, true);
  const baroAglMm = view.getInt16(18, true);

  return {
    isIns3dStatus: true,
    flags,
    insValid: (flags & 0x01) !== 0,
    uwbPosOk: (flags & 0x02) !== 0,
    uwbSpdOk: (flags & 0x04) !== 0,
    rangefinderOk: (flags & 0x08) !== 0,
    worldFrame: (flags & 0x10) !== 0,
    armed: (flags & 0x20) !== 0,
    insEnabled: (flags & 0x40) !== 0,
    seq,
    posXMm,
    posYMm,
    posZMm,
    posXM: posXMm / 1000,
    posYM: posYMm / 1000,
    posZM: posZMm / 1000,
    velXCms,
    velYCms,
    velZCms,
    velXMps: velXCms / 100,
    velYMps: velYCms / 100,
    velZMps: velZCms / 100,
    rangefinderMm: rawRangeMm === 0xFFFF ? null : rawRangeMm,
    rangefinderM: rawRangeMm === 0xFFFF ? null : rawRangeMm / 1000,
    baroAglMm,
    baroAglM: baroAglMm / 1000
  };
}

// Strict orthogonal Body FLU -> Room ENU transform (Contract: uwb-ins-3d-cmd31-v1 Rev 2)
// Body FLU: +X Forward, +Y Left; Room ENU: +X East/Right, +Y North/Forward
export function bodyFluToRoomEnu(bx, by, yawDeg = 0, roomYawOffsetDeg = 0) {
  const psi = ((Number(yawDeg) || 0) - (Number(roomYawOffsetDeg) || 0)) * (Math.PI / 180);
  const s = Math.sin(psi);
  const c = Math.cos(psi);
  return {
    xEnu: bx * s - by * c,
    yEnu: bx * c + by * s
  };
}

// Strict orthogonal Room ENU -> Body FLU transform (inverse of bodyFluToRoomEnu)
export function roomEnuToBodyFlu(xEnu, yEnu, yawDeg = 0, roomYawOffsetDeg = 0) {
  const psi = ((Number(yawDeg) || 0) - (Number(roomYawOffsetDeg) || 0)) * (Math.PI / 180);
  const s = Math.sin(psi);
  const c = Math.cos(psi);
  return {
    bx: yEnu * c + xEnu * s,
    by: yEnu * s - xEnu * c
  };
}

// Compute room_yaw_offset_deg (in [0, 360)) so the aircraft's current nose aligns directly toward room origin (0, 0)
export function computeOriginAlignYawOffsetDeg(currentYawDeg, uwbXM, uwbYM) {
  const x = Number(uwbXM);
  const y = Number(uwbYM);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) < 0.05) return null;
  const psiToOriginDeg = Math.atan2(-x, -y) * (180 / Math.PI);
  const rawOffset = (Number(currentYawDeg) || 0) - psiToOriginDeg;
  const wrapped = ((rawOffset % 360) + 360) % 360;
  return Number(wrapped.toFixed(1));
}

const wrapDeg360 = (deg) => (((Number(deg) || 0) % 360) + 360) % 360;
const wrapDeg180 = (deg) => {
  const w = wrapDeg360(deg);
  return w > 180 ? w - 360 : w;
};

// Single-anchor daily heading align: aircraft at (uwbXM, uwbYM) pointing nose directly at anchor (anchorXM, anchorYM)
export function computePointToAnchorYawOffsetDeg(currentYawDeg, uwbXM, uwbYM, anchorXM, anchorYM) {
  const dx = Number(anchorXM) - Number(uwbXM);
  const dy = Number(anchorYM) - Number(uwbYM);
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || Math.hypot(dx, dy) < 0.05) return null;
  const alphaDeg = Math.atan2(dx, dy) * (180 / Math.PI);
  return Number(wrapDeg360((Number(currentYawDeg) || 0) - alphaDeg).toFixed(1));
}

// Frontend collinearity pre-check for 3+ anchors (matches sky-side h < 0.45m or minAngle < 15 deg)
export function checkAnchorsCollinear(anchors) {
  if (!Array.isArray(anchors) || anchors.length < 3) {
    return { collinear: false, heightM: null, minAngleDeg: null, message: '' };
  }
  const pts = anchors.slice(0, 3).map((a) => ({
    x: a.xM != null ? Number(a.xM) : (Number(a.xMm) || 0) / 1000,
    y: a.yM != null ? Number(a.yM) : (Number(a.yMm) || 0) / 1000
  }));
  const d01 = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
  const d12 = Math.hypot(pts[2].x - pts[1].x, pts[2].y - pts[1].y);
  const d20 = Math.hypot(pts[0].x - pts[2].x, pts[0].y - pts[2].y);
  const maxSide = Math.max(d01, d12, d20);
  if (maxSide < 0.05) {
    return {
      collinear: true,
      heightM: 0,
      minAngleDeg: 0,
      message: UWB_CAL_ERR_LABELS[7]
    };
  }
  const area2 = Math.abs((pts[1].x - pts[0].x) * (pts[2].y - pts[0].y) - (pts[2].x - pts[0].x) * (pts[1].y - pts[0].y));
  const heightM = area2 / maxSide;
  const angle = (a, b, c) => {
    if (b < 1e-6 || c < 1e-6) return 0;
    const cosV = Math.max(-1, Math.min(1, (b * b + c * c - a * a) / (2 * b * c)));
    return Math.acos(cosV) * (180 / Math.PI);
  };
  const minAngleDeg = Math.min(angle(d12, d01, d20), angle(d20, d01, d12), angle(d01, d12, d20));
  const collinear = heightM < 0.45 || minAngleDeg < 15.0;
  return {
    collinear,
    heightM: Number(heightM.toFixed(3)),
    minAngleDeg: Number(minAngleDeg.toFixed(1)),
    message: collinear ? UWB_CAL_ERR_LABELS[7] : ''
  };
}

// In-place pointing calibration (Hub #252):
// User stands in place, points drone nose sequentially at >=2 known anchors and records { anchorId, uwbXM, uwbYM, yawDeg }.
// Automatically detects mirror-flipped left-handed anchor maps (y_k -> -y_k) and solves exact room_yaw_offset_deg!
export function solveInPlacePointingCalibration(samples, anchors) {
  if (!Array.isArray(samples) || samples.length < 2 || !Array.isArray(anchors) || anchors.length < 2) {
    return { ok: false, reason: 'INSUFFICIENT_SAMPLES', message: '⚠️ 至少需要对准 2 个不同基站采样' };
  }
  const ancById = new Map(anchors.map((a) => [Number(a.id), a]));
  const valid = [];
  const seenIds = new Set();
  for (const s of samples) {
    const id = Number(s?.anchorId);
    const anc = ancById.get(id);
    if (!anc || seenIds.has(id)) continue;
    const ax = anc.xM != null ? Number(anc.xM) : (Number(anc.xMm) || 0) / 1000;
    const ay = anc.yM != null ? Number(anc.yM) : (Number(anc.yMm) || 0) / 1000;
    const ux = Number(s.uwbXM);
    const uy = Number(s.uwbYM);
    const yawDeg = Number(s.yawDeg);
    if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(ux) || !Number.isFinite(uy) || !Number.isFinite(yawDeg)) continue;
    const dx = ax - ux;
    const dy = ay - uy;
    if (Math.hypot(dx, dy) < 0.05) continue;
    seenIds.add(id);
    valid.push({ id, dx, dy, yawDeg, alphaPosDeg: Math.atan2(dx, dy) * (180 / Math.PI) });
  }
  if (valid.length < 2) {
    return { ok: false, reason: 'INSUFFICIENT_SAMPLES', message: '⚠️ 有效采样不足 2 个不同基站（或距离信标过近 <5cm）' };
  }

  // 1. Narrow-angle / collinearity guard (< 25 deg across all sampled pairs)
  let maxEffAngle = 0;
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const diff = Math.abs(wrapDeg180(valid[j].alphaPosDeg - valid[i].alphaPosDeg));
      const eff = Math.min(diff, 180 - diff);
      if (eff > maxEffAngle) maxEffAngle = eff;
    }
  }
  if (maxEffAngle < 25.0) {
    return {
      ok: false,
      reason: 'NARROW_ANGLE',
      maxAngleDeg: Number(maxEffAngle.toFixed(1)),
      message: '⚠️ 当前位置看信标夹角过窄或共线（<25°），请补指第 3 个信标或将飞机挪近一点再试'
    };
  }

  // 2. Evaluate s=+1 (keep y) vs s=-1 (mirror y -> -y) circular resultant R
  const evalSign = (sign) => {
    let sumCos = 0;
    let sumSin = 0;
    for (const v of valid) {
      const alphaDeg = Math.atan2(v.dx, sign * v.dy) * (180 / Math.PI);
      const phiRad = wrapDeg180(v.yawDeg - alphaDeg) * (Math.PI / 180);
      sumCos += Math.cos(phiRad);
      sumSin += Math.sin(phiRad);
    }
    const R = Math.hypot(sumCos, sumSin) / valid.length;
    const offsetDeg = Number(wrapDeg360(Math.atan2(sumSin, sumCos) * (180 / Math.PI)).toFixed(1));
    return { R, offsetDeg };
  };

  const posRes = evalSign(1);
  const negRes = evalSign(-1);
  if (Math.max(posRes.R, negRes.R) < 0.70) {
    return {
      ok: false,
      reason: 'GEOMETRY_MISMATCH',
      rPos: Number(posRes.R.toFixed(3)),
      rNeg: Number(negRes.R.toFixed(3)),
      message: '⚠️ 两次瞄准转角与基站几何不匹配，请确认瞄准的基站编号无误'
    };
  }

  if (negRes.R > posRes.R) {
    const flippedAnchors = anchors.map((a) => {
      const xMm = a.xMm != null ? Math.round(Number(a.xMm)) : Math.round((Number(a.xM) || 0) * 1000);
      const yMm = -(a.yMm != null ? Math.round(Number(a.yMm)) : Math.round((Number(a.yM) || 0) * 1000));
      return {
        ...a,
        xMm,
        yMm,
        xM: xMm / 1000,
        yM: yMm / 1000
      };
    });
    return {
      ok: true,
      mirrored: true,
      rPos: Number(posRes.R.toFixed(3)),
      rNeg: Number(negRes.R.toFixed(3)),
      roomYawOffsetDeg: negRes.offsetDeg,
      anchors: flippedAnchors,
      message: `✅ 检测到基站地图为镜像反面，已自动翻正为右手系并锁定航向 (${negRes.offsetDeg}°)！`
    };
  }

  return {
    ok: true,
    mirrored: false,
    rPos: Number(posRes.R.toFixed(3)),
    rNeg: Number(negRes.R.toFixed(3)),
    roomYawOffsetDeg: posRes.offsetDeg,
    anchors,
    message: `✅ 地图正反面正确，已锁定房间航向 (${posRes.offsetDeg}°)！`
  };
}

// --- UWB Anchor Backup / Restore & JSON Import/Export (Reflash Protection) ---
export const UWB_BACKUP_STORAGE_KEY = 'ru_uwb_anchors_backup_v1';

const parseAnchorId = (rawId) => {
  if (typeof rawId === 'number' && Number.isFinite(rawId)) return Math.round(rawId);
  const str = String(rawId ?? '').trim();
  const m = str.match(/(\d+)/);
  return m ? Number.parseInt(m[1], 10) : NaN;
};

export function hasValidAnchorCoords(anchors) {
  if (!Array.isArray(anchors) || anchors.length < 2) return false;
  return anchors.some((a) => Math.hypot(Number(a?.xMm) || (Number(a?.xM) || 0) * 1000, Number(a?.yMm) || (Number(a?.yM) || 0) * 1000) >= 50);
}

export function normalizeUwbBackup(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let anchorEntries = [];
  if (Array.isArray(raw.anchors)) {
    anchorEntries = raw.anchors;
  } else if (raw.anchors && typeof raw.anchors === 'object') {
    anchorEntries = Object.entries(raw.anchors).map(([k, v]) => ({ id: k, ...(v || {}) }));
  }
  const byId = new Map();
  for (const item of anchorEntries) {
    const id = parseAnchorId(item?.id ?? item?.anchor_id ?? item?.name);
    if (!Number.isFinite(id) || id < 0 || id > 255) continue;
    const xMm = item?.xMm != null ? Math.round(Number(item.xMm)) : Math.round((Number(item?.xM ?? item?.x) || 0) * 1000);
    const yMm = item?.yMm != null ? Math.round(Number(item.yMm)) : Math.round((Number(item?.yM ?? item?.y) || 0) * 1000);
    const zMm = item?.zMm != null ? Math.round(Number(item.zMm)) : Math.round((Number(item?.zM ?? item?.z) || 0) * 1000);
    const offsetMm = item?.offsetMm != null ? Math.round(Number(item.offsetMm)) : Math.round((Number(item?.offsetM ?? item?.offset) || 0) * 1000);
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    byId.set(id, {
      id,
      xMm,
      yMm,
      zMm: Number.isFinite(zMm) ? zMm : 0,
      offsetMm: Number.isFinite(offsetMm) ? offsetMm : 0,
      xM: xMm / 1000,
      yM: yMm / 1000,
      zM: (Number.isFinite(zMm) ? zMm : 0) / 1000,
      offsetM: (Number.isFinite(offsetMm) ? offsetMm : 0) / 1000
    });
  }
  const anchors = Array.from(byId.values()).sort((a, b) => a.id - b.id);
  if (!hasValidAnchorCoords(anchors)) return null;

  const yawVal = raw.roomYawOffsetDeg ?? raw.room_yaw_offset_deg;
  const sideVal = raw.side ?? raw.two_anchor_side;
  return {
    version: 1,
    savedAt: raw.savedAt || raw.saved_at || new Date().toISOString(),
    roomYawOffsetDeg: Number.isFinite(Number(yawVal)) ? Number(yawVal) : 0,
    side: Number(sideVal) < 0 ? -1 : 1,
    anchors
  };
}

export function anchorBackupSignature(backup) {
  if (!backup || !Array.isArray(backup.anchors)) return '';
  const list = backup.anchors.map((a) => `${a.id}:${a.xMm},${a.yMm},${a.zMm || 0},${a.offsetMm || 0}`).join('|');
  return `${list}|yaw=${Number(backup.roomYawOffsetDeg || 0).toFixed(1)}|side=${backup.side < 0 ? -1 : 1}`;
}

export function exportUwbBackupJson(backup) {
  const norm = normalizeUwbBackup(backup);
  if (!norm) return '';
  const anchorsObj = {};
  for (const a of norm.anchors) {
    anchorsObj[`a${a.id}`] = {
      x: Number(a.xM.toFixed(4)),
      y: Number(a.yM.toFixed(4)),
      z: Number((a.zM || 0).toFixed(4)),
      offset: Number((a.offsetM || 0).toFixed(4))
    };
  }
  return JSON.stringify({
    version: norm.version,
    saved_at: norm.savedAt,
    room_yaw_offset_deg: norm.roomYawOffsetDeg,
    two_anchor_side: norm.side,
    anchors: anchorsObj
  }, null, 2);
}

export function buildUwbRestoreCommands(backup) {
  const norm = normalizeUwbBackup(backup);
  if (!norm) return [];
  const cmds = [];
  for (const a of norm.anchors) {
    cmds.push({
      payload: buildUwbSetAnchorPosPayload(a.id, a.xMm, a.yMm),
      label: `恢复基站 a${a.id} XY (${a.xM.toFixed(3)}, ${a.yM.toFixed(3)})m (DC 09)`
    });
    if ((a.offsetMm || 0) !== 0 || (a.zMm || 0) !== 0) {
      cmds.push({
        payload: buildUwbSetAnchorMetaPayload(a.id, a.offsetMm || 0, a.zMm || 0),
        label: `恢复基站 a${a.id} 零偏/高度 (${a.offsetMm || 0}mm, ${a.zMm || 0}mm) (DC 0B)`
      });
    }
  }
  cmds.push({
    payload: buildUwbSetSidePayload(norm.side),
    label: `恢复 2基站翻边 side=${norm.side > 0 ? '+1' : '-1'} (DC 06)`
  });
  cmds.push({
    payload: buildUwbSetRoomYawOffsetPayload(norm.roomYawOffsetDeg),
    label: `恢复房间航向零偏 ${norm.roomYawOffsetDeg.toFixed(1)}° (DC 08)`
  });
  cmds.push({
    payload: buildUwbSaveAnchorConfigPayload(true),
    label: '保存基站配置落盘并重载 (DC 0A)'
  });
  return cmds;
}

export function loadUwbBackupFromStorage() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(UWB_BACKUP_STORAGE_KEY);
    if (!raw) return null;
    return normalizeUwbBackup(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveUwbBackupToStorage(backup) {
  try {
    const norm = normalizeUwbBackup(backup);
    if (!norm || typeof window === 'undefined' || !window.localStorage) return null;
    window.localStorage.setItem(UWB_BACKUP_STORAGE_KEY, JSON.stringify(norm));
    return norm;
  } catch {
    return null;
  }
}
