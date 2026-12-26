import React, { useRef, useState, useEffect, useCallback } from 'react';
import {
  UWB_CAL_STATES,
  buildUwbGuidedCancelPayload,
  buildUwbGuidedCapturePayload,
  buildUwbGuidedSolvePayload,
  buildUwbResetOffsetsPayload,
  buildUwbSetInsConfigPayload,
  buildUwbSetRoomYawOffsetPayload,
  buildUwbSetSidePayload,
  checkAnchorsCollinear
} from '../utils/uwbProtocol';
import './Ins3dView.css';

const DEG2RAD = Math.PI / 180;
const SPAN_PRESETS = [1.5, 3, 5, 10];
const MAX_RENDER_TRAIL = 48; // ~4-6s smooth fading ribbon (no spaghetti clutter)

const VIEW_PRESETS = {
  iso: { label: '3D 沙盘', azim: -24, elev: 32, zoom: 1.0 },
  top: { label: '2D 俯视', azim: 0, elev: 90, zoom: 1.08 },
  sideX: { label: '侧视 XZ', azim: 0, elev: 5, zoom: 1.0 },
  sideY: { label: '正视 YZ', azim: -90, elev: 5, zoom: 1.0 }
};

// Rotate body-frame point (bx, by, bz) by Euler (roll, pitch, yaw) in degrees into ENU world frame
function rotateBodyToWorld(bx, by, bz, rollDeg, pitchDeg, yawDeg) {
  const r = (Number(rollDeg) || 0) * DEG2RAD;
  const p = (Number(pitchDeg) || 0) * DEG2RAD;
  const y = -(Number(yawDeg) || 0) * DEG2RAD; // CW yaw -> right-handed Z rotation
  const cr = Math.cos(r), sr = Math.sin(r);
  const cp = Math.cos(p), sp = Math.sin(p);
  const cy = Math.cos(y), sy = Math.sin(y);
  const x1 = cr * bx + sr * bz;
  const y1 = by;
  const z1 = -sr * bx + cr * bz;
  const x2 = x1;
  const y2 = cp * y1 - sp * z1;
  const z2 = sp * y1 + cp * z1;
  return [cy * x2 - sy * y2, sy * x2 + cy * y2, z2];
}

export function Ins3dView({
  telemetry,
  ins3d,
  insTrail = [],
  uwbStatus,
  uwbTrail = [],
  uwbAnchors = [],
  roomYawOffsetDeg = 0,
  onChangeRoomYawOffsetDeg,
  sideTab = 'monitor',
  onChangeSideTab,
  lastCalCard = 1,
  onStep1Capture,
  onStep1Reset,
  aux6State,
  selectedAnchorId = null,
  onSelectAnchorId,
  recordedHeadingIds = [],
  inPlaceNotice = '',
  onRecordInPlaceAnchor,
  onSolveInPlaceCalibration,
  onClearInPlaceSamples,
  uwbBackup,
  uwbRestoreNotice,
  onRestoreUwbBackup,
  onExportUwbBackup,
  onImportUwbBackup,
  insTareActive = false,
  onTareInsToUwb,
  onClearInsTare,
  onSendCmd31,
  onClearTrails
}) {
  const canvasRef = useRef(null);
  const dragRef = useRef(null);
  const anchorHitsRef = useRef([]);
  const importFileRef = useRef(null);
  const [cam, setCam] = useState({ azim: -24, elev: 32, zoom: 1.0 });
  const [spanM, setSpanM] = useState(3);
  const [viewFrame, setViewFrame] = useState('room'); // 'room' (Room ENU) | 'ego' (Body Ego)
  const [showUwb, setShowUwb] = useState(true);
  const [showVel, setShowVel] = useState(true);
  const [insBeta, setInsBeta] = useState('1.0');
  const [insBetaSpd, setInsBetaSpd] = useState('2.0');
  const [hoverCm, setHoverCm] = useState('20');

  const isTop2d = cam.elev >= 88;

  const dataRef = useRef({
    telemetry, ins3d, insTrail, uwbStatus, uwbTrail, uwbAnchors,
    cam, spanM, viewFrame, showUwb, showVel, roomYawOffsetDeg,
    selectedAnchorId, recordedHeadingIds
  });
  dataRef.current = {
    telemetry, ins3d, insTrail, uwbStatus, uwbTrail, uwbAnchors,
    cam, spanM, viewFrame, showUwb, showVel, roomYawOffsetDeg,
    selectedAnchorId, recordedHeadingIds
  };

  const applyPreset = useCallback((key) => {
    const p = VIEW_PRESETS[key];
    if (p) setCam({ azim: p.azim, elev: p.elev, zoom: p.zoom });
  }, []);

  const handlePointerDown = (e) => {
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = { x: e.clientX, y: e.clientY, azim: cam.azim, elev: cam.elev, moved: false };
  };

  const handlePointerMove = (e) => {
    const start = dragRef.current;
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (Math.hypot(dx, dy) >= 5) start.moved = true;
    const nextAzim = start.azim - dx * 0.4;
    const nextElev = Math.max(5, Math.min(90, start.elev + dy * 0.38));
    setCam((prev) => ({ ...prev, azim: nextAzim, elev: nextElev }));
  };

  const handlePointerUp = (e) => {
    const start = dragRef.current;
    dragRef.current = null;
    if (!start || start.moved || !canvasRef.current || !onSelectAnchorId) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const dpr = canvasRef.current.width / Math.max(1, rect.width);
    const px = (e.clientX - rect.left) * dpr;
    const py = (e.clientY - rect.top) * dpr;
    let bestId = null;
    let bestDist = 26 * dpr;
    for (const h of anchorHitsRef.current) {
      const dist = Math.hypot(px - h.x, py - h.y);
      if (dist < bestDist) {
        bestDist = dist;
        bestId = h.id;
      }
    }
    if (bestId != null) {
      onSelectAnchorId(bestId);
    }
  };

  // Attach non-passive wheel listener so preventDefault() never triggers passive listener errors
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 0.9 : 1.11;
      setCam((prev) => ({ ...prev, zoom: Math.max(0.5, Math.min(3.0, prev.zoom * factor)) }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    let rafId = null;
    const render = () => {
      const canvas = canvasRef.current;
      if (canvas) {
        const rect = canvas.getBoundingClientRect();
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const targetW = Math.max(320, Math.round(rect.width * dpr));
        const targetH = Math.max(260, Math.round(rect.height * dpr));
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const {
            telemetry: t,
            ins3d: ins,
            insTrail: iTrailAll,
            uwbStatus: uwb,
            uwbTrail: uTrailAll,
            uwbAnchors: ancs,
            cam: c,
            spanM: R,
            viewFrame: vf,
            showUwb: drawUwb,
            showVel: drawVel,
            roomYawOffsetDeg: yawOff,
            selectedAnchorId: selAncId,
            recordedHeadingIds: recHeadIds
          } = dataRef.current;

          const iTrail = iTrailAll.slice(-MAX_RENDER_TRAIL);
          const uTrail = uTrailAll.slice(-MAX_RENDER_TRAIL);

          const hasIns = Boolean(ins?.insValid);
          const insX = ins?.enuPosXM ?? ins?.posXM ?? 0;
          const insY = ins?.enuPosYM ?? ins?.posYM ?? 0;
          const insZ = ins?.enuPosZM ?? Math.max(0, ins?.posZM || 0);
          const droneX = hasIns ? insX : (uwb?.valid ? uwb.xM : 0);
          const droneY = hasIns ? insY : (uwb?.valid ? uwb.yM : 0);
          const droneZ = hasIns ? Math.max(0, insZ) : Math.max(0, Number(t?.altitudeM) || 0);
          const yaw = Number(t?.yaw) || 0;
          const roomPsiDeg = yaw - (Number(yawOff) || 0);
          const isEgo = vf === 'ego';
          const egoPsi = roomPsiDeg * DEG2RAD;
          const cosEgo = Math.cos(egoPsi);
          const sinEgo = Math.sin(egoPsi);

          const toScene = (wx, wy, wz) => {
            if (!isEgo) return [wx, wy, wz];
            const rx = wx - droneX;
            const ry = wy - droneY;
            return [rx * cosEgo - ry * sinEgo, rx * sinEgo + ry * cosEgo, wz];
          };

          const W = canvas.width;
          const H = canvas.height;
          // Soft dark slate studio backdrop (no harsh void)
          const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
          bgGrad.addColorStop(0, '#09111f');
          bgGrad.addColorStop(1, '#050a14');
          ctx.fillStyle = bgGrad;
          ctx.fillRect(0, 0, W, H);

          // Orthographic turntable projection: zero distortion, zero horizon roll!
          // azim=0: +X right, +Y up/away into screen, +Z strictly vertical up.
          const az = c.azim * DEG2RAD;
          const el = c.elev * DEG2RAD;
          const cosA = Math.cos(az), sinA = Math.sin(az);
          const cosE = Math.cos(el), sinE = Math.sin(el);
          const pxPerM = (Math.min(W, H) * 0.36 * c.zoom) / R;
          const cx = W * 0.5;
          const cy = c.elev >= 85 ? H * 0.5 : H * 0.57;

          const project = (wx, wy, wz) => {
            const [sx, sy, sz] = toScene(wx, wy, wz);
            const x1 = cosA * sx - sinA * sy;
            const y1 = sinA * sx + cosA * sy;
            return {
              x: cx + x1 * pxPerM,
              y: cy - (y1 * sinE + sz * cosE) * pxPerM
            };
          };

          const drawSeg = (a, b, stroke, width = 1, dash = null) => {
            const pa = project(a[0], a[1], a[2]);
            const pb = project(b[0], b[1], b[2]);
            ctx.save();
            ctx.strokeStyle = stroke;
            ctx.lineWidth = width * dpr;
            if (dash) ctx.setLineDash(dash.map((v) => v * dpr));
            ctx.beginPath();
            ctx.moveTo(pa.x, pa.y);
            ctx.lineTo(pb.x, pb.y);
            ctx.stroke();
            ctx.restore();
          };

          const drawFadingRibbon = (pts, rgbStr, baseWidth, zOverride = null) => {
            if (pts.length < 2) return;
            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            for (let i = 1; i < pts.length; i++) {
              const frac = i / (pts.length - 1);
              const alpha = 0.08 + 0.84 * frac * frac;
              const p0 = pts[i - 1];
              const p1 = pts[i];
              const a = project(p0.x, p0.y, zOverride != null ? zOverride : (p0.z || 0));
              const b = project(p1.x, p1.y, zOverride != null ? zOverride : (p1.z || 0));
              ctx.strokeStyle = `rgba(${rgbStr}, ${alpha.toFixed(3)})`;
              ctx.lineWidth = (baseWidth * (0.55 + 0.45 * frac)) * dpr;
              ctx.beginPath();
              ctx.moveTo(a.x, a.y);
              ctx.lineTo(b.x, b.y);
              ctx.stroke();
            }
            ctx.restore();
          };

          // 1. Physical tabletop floor slab [-R, +R] x [-R, +R] with subtle thickness skirt
          const corners = [
            [-R, -R, 0],
            [R, -R, 0],
            [R, R, 0],
            [-R, R, 0]
          ];
          const pCorners = corners.map((p) => project(p[0], p[1], p[2]));

          // 3D beveled slab thickness (visible when not flat 2D)
          if (c.elev < 86) {
            const skirt = Math.max(0.08, R * 0.035);
            const pBot = corners.map((p) => project(p[0], p[1], -skirt));
            const faces = [[0, 1], [1, 2], [2, 3], [3, 0]];
            for (const [i0, i1] of faces) {
              // Draw front-facing slab skirts
              if (pCorners[i0].y + pCorners[i1].y >= cy * 1.85) {
                ctx.beginPath();
                ctx.moveTo(pCorners[i0].x, pCorners[i0].y);
                ctx.lineTo(pCorners[i1].x, pCorners[i1].y);
                ctx.lineTo(pBot[i1].x, pBot[i1].y);
                ctx.lineTo(pBot[i0].x, pBot[i0].y);
                ctx.closePath();
                ctx.fillStyle = '#0b1526';
                ctx.fill();
                ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
                ctx.lineWidth = 1 * dpr;
                ctx.stroke();
              }
            }
          }

          // Tabletop top surface fill
          ctx.beginPath();
          ctx.moveTo(pCorners[0].x, pCorners[0].y);
          for (let i = 1; i < 4; i++) ctx.lineTo(pCorners[i].x, pCorners[i].y);
          ctx.closePath();
          ctx.fillStyle = '#111c2d';
          ctx.fill();
          ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
          ctx.lineWidth = 1.6 * dpr;
          ctx.stroke();

          // 2. Major & minor floor grid + edge meter tick labels
          const minorStep = R <= 1.5 ? 0.5 : (R <= 3 ? 0.5 : (R <= 5 ? 1.0 : 2.0));
          const majorStep = R <= 1.5 ? 0.5 : (R <= 3 ? 1.0 : (R <= 5 ? 1.0 : 2.0));
          ctx.font = `600 ${9.5 * dpr}px monospace`;
          for (let g = -R; g <= R + 1e-6; g += minorStep) {
            const gv = Number(g.toFixed(2));
            const isZero = Math.abs(gv) < 1e-3;
            const isMajor = Math.abs(gv / majorStep - Math.round(gv / majorStep)) < 1e-3;
            const col = isZero
              ? 'rgba(56, 189, 248, 0.45)'
              : (isMajor ? 'rgba(148, 163, 184, 0.22)' : 'rgba(148, 163, 184, 0.09)');
            drawSeg([gv, -R, 0], [gv, R, 0], col, isZero ? 1.4 : (isMajor ? 1.0 : 0.7));
            drawSeg([-R, gv, 0], [R, gv, 0], col, isZero ? 1.4 : (isMajor ? 1.0 : 0.7));

            if (isMajor && Math.abs(gv) <= R - 1e-3) {
              const pTickX = project(gv, -R - R * 0.06, 0);
              ctx.fillStyle = isZero ? '#7dd3fc' : '#64748b';
              ctx.textAlign = 'center';
              ctx.fillText(`${gv}m`, pTickX.x, pTickX.y + 3 * dpr);

              const pTickY = project(-R - R * 0.07, gv, 0);
              ctx.textAlign = 'right';
              ctx.fillText(`${gv}m`, pTickY.x, pTickY.y + 3 * dpr);
            }
          }
          ctx.textAlign = 'left';

          // 3. World ENU axes (+X East/Right red, +Y North/Forward green, +Z Up blue)
          const axLen = R * 0.42;
          drawSeg([0, 0, 0], [axLen, 0, 0], '#f87171', 2.2);
          drawSeg([0, 0, 0], [0, axLen, 0], '#4ade80', 2.2);
          if (c.elev < 86) drawSeg([0, 0, 0], [0, 0, axLen * 0.8], '#60a5fa', 2.2);
          ctx.font = `700 ${10.5 * dpr}px monospace`;
          const lblX = project(axLen + R * 0.05, 0, 0);
          ctx.fillStyle = '#f87171'; ctx.fillText('+X(东/右)', lblX.x, lblX.y + 3 * dpr);
          const lblY = project(0, axLen + R * 0.05, 0);
          ctx.fillStyle = '#4ade80'; ctx.fillText('+Y(北/前)', lblY.x, lblY.y);
          if (c.elev < 86) {
            const lblZ = project(0, 0, axLen * 0.8 + R * 0.05);
            ctx.fillStyle = '#60a5fa'; ctx.fillText('+Z(上)', lblZ.x, lblZ.y);
          }

          // 4. 3D Anchor beacons (0xFD 0x09 Rev 3: supports unlimited 2..250 anchors + click selection)
          const onlineMask = uwb?.onlineMask ?? 0;
          const nextHits = [];
          ancs.forEach((a, idx) => {
            const online = a.online != null ? a.online : ((onlineMask & (1 << (a.slot ?? idx))) !== 0);
            const isSel = selAncId != null && Number(a.id) === Number(selAncId);
            const isRec = Array.isArray(recHeadIds) && recHeadIds.includes(a.id);
            const base = project(a.xM, a.yM, 0);
            const tip = project(a.xM, a.yM, 0.22);
            nextHits.push({ id: a.id, x: tip.x, y: tip.y });
            // Ground base ring
            ctx.beginPath();
            ctx.ellipse(base.x, base.y, (isSel ? 9 : 6) * dpr, Math.max(3, (isSel ? 9 : 6) * sinE) * dpr, 0, 0, Math.PI * 2);
            ctx.fillStyle = isSel
              ? 'rgba(34, 211, 238, 0.35)'
              : (online ? 'rgba(251, 191, 36, 0.22)' : 'rgba(100, 116, 139, 0.15)');
            ctx.fill();
            if (c.elev < 86) drawSeg([a.xM, a.yM, 0], [a.xM, a.yM, 0.22], isSel ? '#22d3ee' : (online ? '#f59e0b' : '#475569'), isSel ? 2.8 : 2.2);
            if (isSel) {
              ctx.beginPath();
              ctx.arc(tip.x, tip.y, 9 * dpr, 0, Math.PI * 2);
              ctx.strokeStyle = '#22d3ee';
              ctx.lineWidth = 1.8 * dpr;
              ctx.stroke();
            }
            ctx.beginPath();
            ctx.arc(tip.x, tip.y, (isSel ? 5.5 : 4.5) * dpr, 0, Math.PI * 2);
            ctx.fillStyle = isRec ? '#4ade80' : (isSel ? '#22d3ee' : (online ? '#fbbf24' : '#64748b'));
            ctx.fill();
            ctx.fillStyle = isSel ? '#67e8f9' : (isRec ? '#86efac' : (online ? '#fde68a' : '#94a3b8'));
            ctx.font = `700 ${(isSel ? 11 : 9.5) * dpr}px monospace`;
            ctx.fillText(`a${a.id}${isRec ? '✓' : ''}`, tip.x + 7 * dpr, tip.y - 2 * dpr);
          });
          anchorHitsRef.current = nextHits;

          // 5. UWB Raw Smooth Fading Floor Trail & Marker (0xFD 0x08)
          if (drawUwb && uTrail.length >= 2) {
            drawFadingRibbon(uTrail, '34, 211, 238', 1.8, 0.01);
          }

          if (drawUwb && uwb?.valid) {
            const uZ = Number.isFinite(uwb.zM) ? Math.max(0, uwb.zM) : 0;
            const pu = project(uwb.xM, uwb.yM, uZ);
            if (uZ > 0.03 && c.elev < 86) {
              drawSeg([uwb.xM, uwb.yM, 0], [uwb.xM, uwb.yM, uZ], 'rgba(34, 211, 238, 0.45)', 1.2, [3, 2]);
            }
            const s = 6 * dpr;
            ctx.save();
            ctx.fillStyle = '#22d3ee';
            ctx.strokeStyle = '#083344';
            ctx.lineWidth = 1.4 * dpr;
            ctx.beginPath();
            ctx.moveTo(pu.x, pu.y - s);
            ctx.lineTo(pu.x + s, pu.y);
            ctx.lineTo(pu.x, pu.y + s);
            ctx.lineTo(pu.x - s, pu.y);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = '#67e8f9';
            ctx.font = `700 ${9.5 * dpr}px monospace`;
            ctx.fillText(`UWB (${uwb.xM.toFixed(2)},${uwb.yM.toFixed(2)})`, pu.x + 8 * dpr, pu.y + 3 * dpr);
            ctx.restore();
          }

          // 6. INS Ground-Projected Trail (Z=0) + 3D Fused Smooth Fading Trail
          if (iTrail.length >= 2) {
            if (c.elev < 86) drawFadingRibbon(iTrail, '148, 163, 184', 1.2, 0);
            drawFadingRibbon(iTrail, '56, 189, 248', 2.4, null);
          }

          // 7. INS Fused 3D Quadcopter + Ground Shadow + Drop-line
          const dx = droneX;
          const dy = droneY;
          const dz = droneZ;
          const roll = Number(t?.roll) || 0;
          const pitch = Number(t?.pitch) || 0;

          // Error bridge between INS and UWB
          if (drawUwb && hasIns && uwb?.valid) {
            drawSeg([dx, dy, dz], [uwb.xM, uwb.yM, Math.max(0, uwb.zM || 0)], 'rgba(251, 191, 36, 0.72)', 1.4, [4, 3]);
          }

          // Grounded shadow disc on Z=0 tabletop + crisp vertical drop-line
          const pShadow = project(dx, dy, 0);
          ctx.beginPath();
          ctx.ellipse(pShadow.x, pShadow.y, 13 * dpr, Math.max(4, 13 * sinE) * dpr, 0, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(2, 6, 23, 0.55)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
          ctx.lineWidth = 1 * dpr;
          ctx.stroke();
          if (dz > 0.02 && c.elev < 86) {
            drawSeg([dx, dy, 0], [dx, dy, dz], 'rgba(56, 189, 248, 0.65)', 1.4, [3, 3]);
          }

          // Quadcopter X-arms rotated by live 80Hz attitude (yaw minus roomYawOffsetDeg -> Room ENU heading!)
          const arm = Math.max(0.15, R * 0.065);
          const bodyPts = [
            [arm, arm, 0],
            [-arm, -arm, 0],
            [-arm, arm, 0],
            [arm, -arm, 0],
            [0, arm * 1.55, 0] // nose pointer (+Y body forward)
          ].map(([bx, by, bz]) => {
            const [rx, ry, rz] = rotateBodyToWorld(bx, by, bz, roll, pitch, roomPsiDeg);
            return [dx + rx, dy + ry, dz + rz];
          });

          drawSeg(bodyPts[0], bodyPts[1], '#f1f5f9', 3.0);
          drawSeg(bodyPts[2], bodyPts[3], '#f1f5f9', 3.0);
          drawSeg([dx, dy, dz], bodyPts[4], '#22c55e', 3.2);

          for (let i = 0; i < 4; i++) {
            const pr = project(bodyPts[i][0], bodyPts[i][1], bodyPts[i][2]);
            const isFront = i === 0 || i === 2;
            ctx.beginPath();
            ctx.arc(pr.x, pr.y, 5.5 * dpr, 0, Math.PI * 2);
            ctx.fillStyle = isFront ? 'rgba(34, 197, 94, 0.9)' : 'rgba(56, 189, 248, 0.85)';
            ctx.fill();
            ctx.strokeStyle = '#0f172a';
            ctx.lineWidth = 1.2 * dpr;
            ctx.stroke();
          }

          // 3D Velocity vector arrow
          if (drawVel && hasIns) {
            const vx = ins.enuVelXMps ?? ins.velXMps ?? 0;
            const vy = ins.enuVelYMps ?? ins.velYMps ?? 0;
            const vz = ins.enuVelZMps ?? ins.velZMps ?? 0;
            if (Math.hypot(vx, vy, vz) > 0.04) {
              const vScale = 0.7;
              drawSeg([dx, dy, dz], [dx + vx * vScale, dy + vy * vScale, dz + vz * vScale], '#f472b6', 2.8);
            }
          }
        }
      }
      rafId = requestAnimationFrame(render);
    };
    rafId = requestAnimationFrame(render);
    return () => { if (rafId) cancelAnimationFrame(rafId); };
  }, []);

  const hasIns = Boolean(ins3d?.insValid);
  const dispX = ins3d?.enuPosXM ?? ins3d?.posXM ?? 0;
  const dispY = ins3d?.enuPosYM ?? ins3d?.posYM ?? 0;
  const dispZ = ins3d?.enuPosZM ?? ins3d?.posZM ?? 0;
  const dispVx = ins3d?.enuVelXMps ?? ins3d?.velXMps ?? 0;
  const dispVy = ins3d?.enuVelYMps ?? ins3d?.velYMps ?? 0;
  const dispVz = ins3d?.enuVelZMps ?? ins3d?.velZMps ?? 0;
  const deltaXyCm = hasIns && uwbStatus?.valid
    ? (Math.hypot(dispX - uwbStatus.xM, dispY - uwbStatus.yM) * 100).toFixed(1)
    : null;

  return (
    <div className="ins3d-page">
      <div className="ins3d-stage-card">
        <div className="ins3d-toolbar">
          <div className="ins3d-toolbar-left">
            <span className="ins3d-title">3D 惯导沙盘与 UWB 融合视图</span>
            <button
              type="button"
              className={`ins3d-btn ${!isTop2d ? 'active' : ''}`}
              onClick={() => applyPreset(isTop2d ? 'iso' : 'top')}
            >
              {isTop2d ? '🧊 切回 3D 沙盘' : '🗺️ 一键 2D 俯视'}
            </button>
            <span className={`ins3d-live-pill ${hasIns ? 'online' : 'wait'}`}>
              {hasIns ? `0xFD 0x0A 实时 (#${ins3d.seq})` : '等待 0xFD 0x0A（当前显示姿态 + UWB）'}
            </span>
          </div>
          <div className="ins3d-toolbar-right">
            <button
              type="button"
              className={`ins3d-btn ${viewFrame === 'room' ? 'active' : ''}`}
              onClick={() => setViewFrame('room')}
            >
              房间系 ENU
            </button>
            <button
              type="button"
              className={`ins3d-btn ${viewFrame === 'ego' ? 'active' : ''}`}
              onClick={() => setViewFrame('ego')}
            >
              随动机身系
            </button>
            <span className="ins3d-sep" />
            {Object.entries(VIEW_PRESETS).map(([k, p]) => (
              <button key={k} type="button" className="ins3d-btn" onClick={() => applyPreset(k)}>
                {p.label}
              </button>
            ))}
            <span className="ins3d-sep" />
            {SPAN_PRESETS.map((s) => (
              <button
                key={s}
                type="button"
                className={`ins3d-btn ${spanM === s ? 'active' : ''}`}
                onClick={() => setSpanM(s)}
              >
                ±{s}m
              </button>
            ))}
            <span className="ins3d-sep" />
            <label className="ins3d-check">
              <input type="checkbox" checked={showUwb} onChange={(e) => setShowUwb(e.target.checked)} />
              <span>UWB</span>
            </label>
            <label className="ins3d-check">
              <input type="checkbox" checked={showVel} onChange={(e) => setShowVel(e.target.checked)} />
              <span>速度</span>
            </label>
            <button type="button" className="ins3d-btn warn" onClick={onClearTrails}>
              清空轨迹
            </button>
          </div>
        </div>

        <div className="ins3d-canvas-host">
          <canvas
            ref={canvasRef}
            className="ins3d-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerLeave={handlePointerUp}
            onDoubleClick={() => applyPreset('iso')}
          />
          <div className="ins3d-legend">
            <span><i className="dot ins" /> 飞控 3D 融合轨迹 (近5s)</span>
            <span><i className="dot uwb" /> UWB 原始参考</span>
            <span><i className="dot anc" /> UWB 基站 (点击可选中)</span>
            <span><i className="dot vel" /> 3D 速度矢量</span>
            <span className="hint">正交沙盘 · 点击基站选中 · 左键转盘 · 滚轮缩放 · 双击复位</span>
          </div>
        </div>
      </div>

      <aside className="ins3d-sidebar">
        <div className="ins3d-side-tabs">
          <button
            type="button"
            className={`ins3d-side-tab ${sideTab === 'monitor' ? 'active' : ''}`}
            onClick={() => onChangeSideTab?.('monitor')}
          >
            📊 状态与融合
          </button>
          <button
            type="button"
            className={`ins3d-side-tab ${sideTab === 'cal' ? 'active' : ''}`}
            onClick={() => onChangeSideTab?.('cal')}
          >
            🎯 基站校准 ({uwbAnchors.length}站)
          </button>
        </div>

        {sideTab === 'monitor' ? (
          <div className="ins3d-side-body">
            <div className="ins3d-card">
              <div className="ins3d-card-head">
                <h3>融合状态门灯</h3>
                <span className={`ins3d-gate ${aux6State?.high ? 'on' : ''}`}>
                  🎮 AUX6: {aux6State?.high ? 'HIGH' : 'LOW'}
                </span>
              </div>
              <div className="ins3d-pills">
                <span className={`ins3d-gate ${ins3d?.insValid ? 'on' : ''}`}>INS 有效</span>
                <span className={`ins3d-gate ${ins3d?.uwbPosOk ? 'on' : ''}`}>PosOK</span>
                <span className={`ins3d-gate ${ins3d?.uwbSpdOk ? 'on' : ''}`}>SpdOK</span>
                <span className={`ins3d-gate ${ins3d?.rangefinderOk ? 'on' : ''}`}>定高</span>
                <span className={`ins3d-gate ${ins3d?.worldFrame ? 'on' : ''}`}>
                  {ins3d?.worldFrame ? '1kHz ENU' : 'Body FLU'}
                </span>
                <span className={`ins3d-gate ${(ins3d?.armed || telemetry?.armed === 'ARMED') ? 'warn' : ''}`}>
                  {(ins3d?.armed || telemetry?.armed === 'ARMED') ? '已解锁' : '已上锁'}
                </span>
              </div>
            </div>

            <div className="ins3d-card">
              <h3>飞控 3D 惯导估计 ({ins3d?.worldFrame ? 'NPU 1kHz 世界 ENU' : 'Body FLU → 前端 ENU'})</h3>
              <div className="ins3d-kv-grid">
                <div><label>Pos X</label><strong>{hasIns ? `${dispX.toFixed(3)} m` : '—'}</strong></div>
                <div><label>Pos Y</label><strong>{hasIns ? `${dispY.toFixed(3)} m` : '—'}</strong></div>
                <div><label>Pos Z</label><strong>{hasIns ? `${dispZ.toFixed(3)} m` : `${(telemetry?.altitudeM || 0).toFixed(2)} m`}</strong></div>
                <div><label>Vel X</label><strong>{hasIns ? `${dispVx.toFixed(2)} m/s` : '—'}</strong></div>
                <div><label>Vel Y</label><strong>{hasIns ? `${dispVy.toFixed(2)} m/s` : '—'}</strong></div>
                <div><label>Vel Z</label><strong>{hasIns ? `${dispVz.toFixed(2)} m/s` : '—'}</strong></div>
              </div>
              <div className="ins3d-att-row">
                Roll {(telemetry?.roll || 0).toFixed(1)}° · Pitch {(telemetry?.pitch || 0).toFixed(1)}° · Yaw {(telemetry?.yaw || 0).toFixed(0)}° · 房间 ψ {((((Number(telemetry?.yaw) || 0) - (Number(roomYawOffsetDeg) || 0)) % 360) + 360) % 360 | 0}°
              </div>
              <div className="ins3d-pills">
                <button
                  type="button"
                  className="ins3d-btn active"
                  title="把当前机头朝向设为房间 +Y 方向，同时下发 0xDC 0x08 同步给天空端"
                  onClick={() => {
                    const curYaw = Number((Number(telemetry?.yaw) || 0).toFixed(1));
                    onChangeRoomYawOffsetDeg?.(curYaw);
                    onSendCmd31?.(buildUwbSetRoomYawOffsetPayload(curYaw), `对齐机头到房间 +Y (${curYaw}°) (DC 08)`);
                  }}
                >
                  🧭 对齐 +Y
                </button>
                <button
                  type="button"
                  className={`ins3d-btn ${insTareActive ? 'active' : ''}`}
                  disabled={!ins3d}
                  onClick={() => onTareInsToUwb?.()}
                >
                  📍 归零 INS
                </button>
                {insTareActive && (
                  <button type="button" className="ins3d-btn" onClick={() => onClearInsTare?.()}>
                    恢复原始
                  </button>
                )}
              </div>
            </div>

            <div className="ins3d-card">
              <h3>UWB 原始参考 & 三源高度对比</h3>
              <div className="ins3d-kv-grid">
                <div><label>UWB X</label><strong>{uwbStatus?.valid ? `${uwbStatus.xM.toFixed(3)} m` : '—'}</strong></div>
                <div><label>UWB Y</label><strong>{uwbStatus?.valid ? `${uwbStatus.yM.toFixed(3)} m` : '—'}</strong></div>
                <div><label>ΔXY 偏差</label><strong className="accent">{deltaXyCm != null ? `${deltaXyCm} cm` : '—'}</strong></div>
                <div><label>RMSE / 站</label><strong>{uwbStatus ? `${uwbStatus.valid ? uwbStatus.rmseCm.toFixed(1) : '—'}cm · ${uwbStatus.anchorCount}站` : '—'}</strong></div>
                <div><label>测距仪 AGL</label><strong>{ins3d?.rangefinderM != null ? `${ins3d.rangefinderM.toFixed(3)} m` : '—'}</strong></div>
                <div><label>气压计 AGL</label><strong>{ins3d ? `${ins3d.baroAglM.toFixed(3)} m` : '—'}</strong></div>
              </div>
            </div>

            <div className="ins3d-card">
              <h3>速度融合 + NPU 二次位置惯导 (0xDC 0x07)</h3>
              <div className="ins3d-pills">
                <button
                  type="button"
                  className={`ins3d-btn ${ins3d && !ins3d.insEnabled ? 'active' : ''}`}
                  disabled={!onSendCmd31}
                  onClick={() => onSendCmd31?.(buildUwbSetInsConfigPayload({ enable: false, useSpeed: false, beta: 0, betaSpeed: 0 }), 'UWB→INS 关闭融合 (DC 07)')}
                >
                  关闭融合
                </button>
                <button
                  type="button"
                  className={`ins3d-btn ${ins3d?.insEnabled ? 'active' : ''}`}
                  disabled={!onSendCmd31}
                  onClick={() => onSendCmd31?.(buildUwbSetInsConfigPayload({ enable: true, useSpeed: true, beta: Number(insBeta) || 1.0, betaSpeed: Number(insBetaSpd) || 2.0 }), `开启速度融合+NPU位置惯导 β=${insBeta}/${insBetaSpd} (DC 07)`)}
                >
                  开启融合 (应用)
                </button>
              </div>
              <div className="ins3d-beta-row">
                <label title="NPU 外层位置互补收敛增益">β_pos</label>
                <input type="number" step="0.1" min="0.1" max="5" value={insBeta} onChange={(e) => setInsBeta(e.target.value)} />
                <label title="飞控速度阻尼增益">β_spd</label>
                <input type="number" step="0.1" min="0.1" max="10" value={insBetaSpd} onChange={(e) => setInsBetaSpd(e.target.value)} />
              </div>
            </div>
          </div>
        ) : (
          <div className="ins3d-side-body">
            {/* 第一步：无上限基站建图（只管测距，不管机头） */}
            {(() => {
              const u = uwbStatus;
              const isSampling = u?.calStateCode === UWB_CAL_STATES.SAMPLING;
              const isCalErr = u != null && u.calStateCode >= UWB_CAL_STATES.ERR_INSUFFICIENT;
              const isStep1Err = isCalErr && (u.calSessionStep === 1 && lastCalCard !== 2);
              const isStep1Sampling = isSampling && lastCalCard !== 2;
              const isStep1Done = u?.calStateCode === UWB_CAL_STATES.DONE_SAVED && u?.calSessionStep === 1;
              const isSatWarn = u?.nearestAnchorId != null && u.nearestRawMm > 0 && u.nearestRawMm < 50;
              const step1Count = u?.calSessionStep === 1 ? (u?.calStep || 0) : 0;
              const colCheck = checkAnchorsCollinear(uwbAnchors);
              return (
                <div className="ins3d-card">
                  <div className="ins3d-card-head">
                    <h3>① 无上限基站建图 (只管测距)</h3>
                    <span className={`ins3d-gate ${aux6State?.high ? 'on' : ''}`}>
                      🎮 AUX6: {aux6State?.high ? 'HIGH' : 'LOW'}
                    </span>
                  </div>
                  <div className="ins3d-kv-grid">
                    <div>
                      <label>最近基站</label>
                      <strong>{u?.nearestAnchorId != null ? `a${u.nearestAnchorId}` : '—'}</strong>
                    </div>
                    <div>
                      <label>原始测距</label>
                      <strong className={isSatWarn ? 'accent' : ''}>
                        {u?.nearestAnchorId != null ? `${u.nearestRawCm.toFixed(1)} cm` : '—'}
                      </strong>
                    </div>
                    <div>
                      <label>已采站数</label>
                      <strong>{step1Count} 站 (2…N)</strong>
                    </div>
                  </div>
                  {(isStep1Sampling || isStep1Err || isStep1Done || colCheck.collinear) && (
                    <div className={`ins3d-cal-banner ${isStep1Err || colCheck.collinear ? 'err' : (isStep1Done ? 'ok' : '')}`}>
                      {isStep1Err
                        ? u.calErrLabel
                        : colCheck.collinear
                          ? colCheck.message
                          : `${u.calStateLabel}${isStep1Sampling ? ` · ${u.calProgressPct}%` : ''}`}
                      {isStep1Sampling && (
                        <div className="ins3d-progress-track">
                          <div className="ins3d-progress-fill" style={{ width: `${Math.min(100, u.calProgressPct)}%` }} />
                        </div>
                      )}
                    </div>
                  )}
                  <div className="ins3d-beta-row">
                    <label>悬高(cm)</label>
                    <input type="number" min="5" max="200" step="5" value={hoverCm} onChange={(e) => setHoverCm(e.target.value)} />
                    <button
                      type="button"
                      className="ins3d-btn active"
                      disabled={!onSendCmd31 || isSampling}
                      title="新一轮首站采集将立即清空旧基站重头开始，支持连续采 2..N 站"
                      onClick={() => onStep1Capture?.(hoverCm)}
                    >
                      采集当前站
                    </button>
                    <button
                      type="button"
                      className="ins3d-btn success"
                      disabled={!onSendCmd31 || isSampling || step1Count < 2}
                      title="全局 MDS+LM 解算并分页推送全部 N 个基站坐标"
                      onClick={() => onSendCmd31?.(buildUwbGuidedSolvePayload(), '完成建图 MDS+LM 解算落盘 (DC 03)')}
                    >
                      完成建图
                    </button>
                    <button
                      type="button"
                      className="ins3d-btn"
                      disabled={!onSendCmd31}
                      onClick={() => onStep1Reset?.()}
                    >
                      重置
                    </button>
                  </div>
                </div>
              );
            })()}

            {/* 第二步：原地指基站（同时兼容首次翻正+对航向 & 日常单点快对航向） */}
            {(() => {
              const step2Count = Math.max(
                recordedHeadingIds.length,
                uwbStatus?.calSessionStep === 2 ? (uwbStatus?.calStep || 0) : 0
              );
              const isSampling = uwbStatus?.calStateCode === UWB_CAL_STATES.SAMPLING;
              const isCalErr = uwbStatus != null && uwbStatus.calStateCode >= UWB_CAL_STATES.ERR_INSUFFICIENT;
              const isStep2Err = isCalErr && (uwbStatus.calSessionStep === 2 || lastCalCard === 2);
              const isStep2Sampling = isSampling && lastCalCard === 2;
              return (
                <div className="ins3d-card">
                  <div className="ins3d-card-head">
                    <h3>② 原地指基站 (翻正镜像 + 锁航向)</h3>
                    <span className="ins3d-gate on">已录 {step2Count} 站</span>
                  </div>
                  <div className="ins3d-att-row">
                    点击左侧地图或下方基站选中目标，机头对准它后点击记录（1站=快对航向，≥2站=自动判正反面并锁航向）：
                  </div>
                  {uwbAnchors.length > 0 ? (
                    <div className="ins3d-pills">
                      {uwbAnchors.map((a) => {
                        const isSel = selectedAnchorId != null && Number(a.id) === Number(selectedAnchorId);
                        const isRec = recordedHeadingIds.includes(a.id);
                        return (
                          <button
                            key={`sel-${a.id}`}
                            type="button"
                            className={`ins3d-anchor-chip ${isSel ? 'selected' : ''} ${isRec ? 'recorded' : ''}`}
                            onClick={() => onSelectAnchorId?.(a.id)}
                          >
                            {isRec ? `✓ a${a.id}` : `a${a.id}`}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="ins3d-att-row">当前 0 个基站，请先完成第一步建图或恢复缓存。</div>
                  )}
                  <div className="ins3d-pills">
                    <button
                      type="button"
                      className="ins3d-btn active"
                      disabled={!onSendCmd31 || isSampling || selectedAnchorId == null}
                      onClick={() => onRecordInPlaceAnchor?.(selectedAnchorId)}
                    >
                      记录指向 {selectedAnchorId != null ? `a${selectedAnchorId}` : 'a?'}
                    </button>
                    <button
                      type="button"
                      className="ins3d-btn success"
                      disabled={!onSendCmd31 || isSampling || step2Count < 1}
                      onClick={() => onSolveInPlaceCalibration?.()}
                    >
                      {step2Count <= 1 ? '单站快对航向' : '判正反面并锁航向'}
                    </button>
                    <button
                      type="button"
                      className="ins3d-btn"
                      disabled={!onSendCmd31 || (step2Count === 0 && !inPlaceNotice)}
                      onClick={() => onClearInPlaceSamples?.()}
                    >
                      清空
                    </button>
                  </div>
                  <div className="ins3d-beta-row">
                    <label>航向零偏(°)</label>
                    <input
                      type="number"
                      step="0.5"
                      value={roomYawOffsetDeg}
                      onChange={(e) => onChangeRoomYawOffsetDeg?.(Number(e.target.value) || 0)}
                    />
                    <button
                      type="button"
                      className="ins3d-btn"
                      disabled={!onSendCmd31}
                      onClick={() => onSendCmd31?.(buildUwbSetRoomYawOffsetPayload(roomYawOffsetDeg), `手动下发航向零偏 ${roomYawOffsetDeg}° (DC 08)`)}
                    >
                      下发
                    </button>
                    {uwbStatus?.skyRoomYawOffsetDeg != null && (
                      <span className="ins3d-att-row">板端≈{uwbStatus.skyRoomYawOffsetDeg}°</span>
                    )}
                  </div>
                  {(isStep2Err || isStep2Sampling) && (
                    <div className={`ins3d-cal-banner ${isStep2Err ? 'err' : ''}`}>
                      {isStep2Err ? uwbStatus.calErrLabel : `采集中… ${uwbStatus.calProgressPct}%`}
                    </div>
                  )}
                  {!isStep2Err && inPlaceNotice && (
                    <div className={`ins3d-cal-banner ${inPlaceNotice.startsWith('⚠️') ? 'warn' : 'ok'}`}>
                      {inPlaceNotice}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* 紧凑工具栏：翻边 / 零偏归零 / 防重刷缓存一键恢复与导入导出 */}
            <div className="ins3d-card">
              <div className="ins3d-card-head">
                <h3>快捷维护 & 防重刷备份</h3>
                <span className="ins3d-att-row">
                  {uwbBackup ? `缓存 ${uwbBackup.anchors.length} 站` : '无缓存'}
                </span>
              </div>
              <div className="ins3d-pills">
                <button
                  type="button"
                  className="ins3d-btn"
                  disabled={!onSendCmd31}
                  onClick={() => {
                    const nextSide = uwbStatus?.side === -1 ? 1 : -1;
                    onSendCmd31?.(buildUwbSetSidePayload(nextSide), `2基站翻边 side=${nextSide > 0 ? '+1' : '-1'} (DC 06)`);
                  }}
                >
                  2站翻边
                </button>
                <button
                  type="button"
                  className="ins3d-btn warn"
                  disabled={!onSendCmd31}
                  onClick={() => onSendCmd31?.(buildUwbResetOffsetsPayload(), '零偏归零 (DC 05)')}
                >
                  零偏归零
                </button>
                <button
                  type="button"
                  className="ins3d-btn active"
                  disabled={!onSendCmd31 || !uwbBackup}
                  onClick={() => onRestoreUwbBackup?.()}
                >
                  📥 恢复缓存
                </button>
                <button
                  type="button"
                  className="ins3d-btn"
                  disabled={!uwbBackup && !(uwbAnchors?.length >= 2)}
                  onClick={() => onExportUwbBackup?.()}
                >
                  导出
                </button>
                <button
                  type="button"
                  className="ins3d-btn"
                  onClick={() => importFileRef.current?.click()}
                >
                  导入
                </button>
                <input
                  ref={importFileRef}
                  type="file"
                  accept=".json,application/json"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) file.text().then((txt) => onImportUwbBackup?.(txt));
                  }}
                />
              </div>
              {uwbRestoreNotice && (
                <div className="ins3d-att-row" style={{ color: '#7dd3fc' }}>
                  {uwbRestoreNotice}
                </div>
              )}
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}
