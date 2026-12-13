// Minimal fused cross-modal action verifier for RuGroundStation.
// Sky-side (RK3566 200Hz) owns the primary 5-gate dwell & trapezoidal deadline ratchet;
// Ground-side only adds: (1) action_seq epoch filter, (2) 200ms post-arrival tilt/visual stillness check,
// (3) pre/post scene-change sanity check, and (4) auto 0xCF 01 brake on drift/timeout.

import {
  ER2_CLOSURE_THRESHOLDS,
  ER2_FAULT_FLAGS,
  ER2_SAFETY_FAULT_VERDICTS,
  ER2_VERDICTS,
  buildHoverStopPayload
} from './er2Protocol.js';

const FAULT_NAMES = [
  [ER2_FAULT_FLAGS.FAILSAFE_OR_DISARM, 'FAILSAFE_OR_DISARM'],
  [ER2_FAULT_FLAGS.ACCEL_CLIPPED, 'ACCEL_CLIPPED'],
  [ER2_FAULT_FLAGS.VEL_HIGH, 'VEL_HIGH'],
  [ER2_FAULT_FLAGS.ATT_TILTED, 'ATT_TILTED'],
  [ER2_FAULT_FLAGS.POS_STALLED, 'POS_STALLED'],
  [ER2_FAULT_FLAGS.POS_DIVERGING, 'POS_DIVERGING'],
  [ER2_FAULT_FLAGS.SONAR_LOW_AGL, 'SONAR_LOW_AGL']
];

export const decodeFaultFlagsList = (flags) =>
  flags == null ? [] : FAULT_NAMES.filter(([bit]) => (flags & bit) !== 0).map(([, name]) => name);

// 10-line visual check: normalized MAD + low-texture guard (stdDev < 8)
export function lumaDiff(a, b, minStd = 8) {
  if (!a || !b || !a.length || a.length !== b.length) return { ok: false, mad: 0, lowTex: false };
  const n = a.length;
  let sumA = 0, sumB = 0, sad = 0;
  for (let i = 0; i < n; i++) { sumA += a[i]; sumB += b[i]; sad += Math.abs(a[i] - b[i]); }
  const meanA = sumA / n, meanB = sumB / n;
  let varA = 0, varB = 0;
  for (let i = 0; i < n; i++) { varA += (a[i] - meanA) ** 2; varB += (b[i] - meanB) ** 2; }
  return {
    ok: true,
    mad: Number((sad / (n * 255)).toFixed(4)),
    lowTex: Math.sqrt(varA / n) < minStd || Math.sqrt(varB / n) < minStd
  };
}

const sleepAbort = (ms, signal) => new Promise((resolve) => {
  if (ms <= 0 || signal?.aborted) return resolve(Boolean(signal?.aborted));
  const onAbort = () => { clearTimeout(t); resolve(true); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(false); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

const grabLuma = (captureFrame) => {
  try {
    const r = captureFrame?.({ lumaOnly: true, lumaWidth: 64, lumaHeight: 36 });
    return r?.lumaGrid ? r : null;
  } catch {
    return null;
  }
};

export async function runVerifiedMotionAction({
  toolName,
  args = {},
  expectedSkillId,
  payload,
  cmdLabel,
  sendCmd31,
  waiter,
  getSnapshot,
  captureFrame,
  signal,
  thresholds = ER2_CLOSURE_THRESHOLDS
}) {
  const preSnap = getSnapshot?.() || {};
  const preLuma = grabLuma(captureFrame);
  const preActionSeq = preSnap?.er2_action?.action_seq ?? null;

  if (!sendCmd31(payload, cmdLabel)) {
    return { ok: false, status: 'SEND_FAILED', verdict: ER2_VERDICTS.ABORTED, reason: '指令发送失败（GCS 链路未连接）' };
  }

  const moveDist = Math.hypot(Number(args.forward_cm) || 0, Number(args.left_cm) || 0);
  const moveYaw = Math.abs(Number(args.angle_deg ?? args.yaw_cw_deg) || 0);
  const isTiny = moveDist <= 10 && Math.abs(Number(args.up_cm) || 0) <= 6 && moveYaw <= 4 && toolName !== 'takeoff_hover' && toolName !== 'land';
  // Sky-side owns trapezoidal deadline; ground timeout is only a link-loss fallback
  const timeoutMs = args.duration_ms ? Math.min(3000, Math.max(50, Number(args.duration_ms))) + 3500 : 27000;

  const waitRes = await waiter.waitForReceipt({
    expectedSkillId,
    timeoutMs,
    signal,
    preActionSeq,
    requireFreshEpoch: !isTiny,
    minArrivalElapsedMs: isTiny ? 0 : 120
  });

  const rc = waitRes.receipt || null;
  const residual = rc ? { rem_x_cm: rc.remXCm ?? 0, rem_y_cm: rc.remYCm ?? 0, rem_z_cm: rc.remZCm ?? 0, rem_yaw_deg: rc.remYawDeg ?? 0 } : null;
  const skyV2 = rc?.protocolVersion === 2
    ? { action_seq: rc.actionSeq, vel_body_cms: [rc.vxBodyCms, rc.vyBodyCms, rc.vzBodyCms], dwell_verified: Boolean(rc.dwellVerified), fault_flags: rc.faultFlags, faults: decodeFaultFlagsList(rc.faultFlags) }
    : null;
  const brake = (why) => { try { return Boolean(sendCmd31(buildHoverStopPayload(false), `安全护栏自动急停: ${why} (CF 01)`)); } catch { return false; } };

  // 1. Non-ARRIVED terminal states pass straight through from sky-side
  if (waitRes.status !== 'ARRIVED') {
    const map = {
      SETTLED_RESIDUAL: ER2_VERDICTS.SETTLED_RESIDUAL,
      STALLED_BLOCKED: ER2_VERDICTS.STALLED_BLOCKED,
      SENSOR_DEGRADED: ER2_VERDICTS.SENSOR_DEGRADED,
      DIVERGING: ER2_VERDICTS.DIVERGING_ABORT,
      LOW_AGL_GUARD: ER2_VERDICTS.LOW_AGL_GUARD,
      TIMEOUT: ER2_VERDICTS.TIMED_OUT,
      TIMED_OUT: ER2_VERDICTS.TIMED_OUT,
      STOPPED: ER2_VERDICTS.STOPPED,
      REJECTED: ER2_VERDICTS.REJECTED
    };
    const verdict = map[waitRes.status] || ER2_VERDICTS.ABORTED;
    return {
      ok: false, status: verdict, verdict, fcStatus: waitRes.status, elapsedMs: waitRes.elapsedMs,
      reason: waitRes.reason, autoBraked: waitRes.status === 'TIMEOUT' ? brake('地面端链路超时') : false,
      residual, skyV2, gates: { skyReceipt: false, imuStable: null, telemetryMatch: null, visualCheck: null },
      isSafetyFault: ER2_SAFETY_FAULT_VERDICTS.has(verdict)
    };
  }

  // 2. Post-ARRIVED fused cross-modal check (220ms dwell: IMU tilt/vario + visual stillness + scene change)
  const s1 = getSnapshot?.() || {};
  const l1 = grabLuma(captureFrame);
  if (toolName !== 'land' && thresholds.postVerifyDelayMs > 0 && await sleepAbort(thresholds.postVerifyDelayMs, signal)) {
    return { ok: false, status: ER2_VERDICTS.ABORTED, verdict: ER2_VERDICTS.ABORTED, fcStatus: 'ARRIVED', elapsedMs: waitRes.elapsedMs, reason: '复验被中断', residual, skyV2, isSafetyFault: false };
  }
  const s2 = getSnapshot?.() || s1;
  const l2 = grabLuma(captureFrame) || l1;

  const maxTilt = Math.max(Math.abs(s1.roll_deg || 0), Math.abs(s1.pitch_deg || 0), Math.abs(s2.roll_deg || 0), Math.abs(s2.pitch_deg || 0));
  const maxVario = Math.max(Math.abs(s1.vario_cms || 0), Math.abs(s2.vario_cms || 0));
  const imuStable = toolName === 'land' || !Number.isFinite(s2.roll_deg) || (maxTilt <= thresholds.maxPostTiltDeg && maxVario <= thresholds.maxPostVarioCms);

  const freshPrePost = preLuma && l2 && (preLuma.videoCurrentTime == null || l2.videoCurrentTime == null || l2.videoCurrentTime !== preLuma.videoCurrentTime);
  const freshPostPair = l1 && l2 && l1 !== l2 && (l1.videoCurrentTime == null || l2.videoCurrentTime == null || l2.videoCurrentTime !== l1.videoCurrentTime);
  const prePost = freshPrePost ? lumaDiff(preLuma.lumaGrid, l2.lumaGrid, thresholds.minTextureStdDev) : { ok: false, mad: 0, lowTex: false };
  const postPair = freshPostPair ? lumaDiff(l1.lumaGrid, l2.lumaGrid, thresholds.minTextureStdDev) : { ok: false, mad: 0, lowTex: false };

  const visualDrifting = postPair.ok && !postPair.lowTex && postPair.mad > thresholds.maxPostStillDiffScore;
  const significantMove = moveDist >= thresholds.minSignificantMoveCm || moveYaw >= thresholds.minSignificantYawDeg;
  const visualUnchanged = significantMove && prePost.ok && !prePost.lowTex && prePost.mad < thresholds.minSceneDiffScore;

  // Independent yaw sanity check when IMU yaw is present
  let yawOk = true;
  if (moveYaw >= thresholds.minSignificantYawDeg && Number.isFinite(preSnap.yaw_deg) && Number.isFinite(s2.yaw_deg)) {
    let dy = (s2.yaw_deg - preSnap.yaw_deg) % 360;
    if (dy > 180) dy -= 360; else if (dy < -180) dy += 360;
    const cmdYaw = Number(args.angle_deg ?? args.yaw_cw_deg) || 0;
    if (args.mode !== 'absolute' && (cmdYaw * dy <= 0 || Math.abs(dy) < Math.abs(cmdYaw) * 0.35)) yawOk = false;
  }

  let verdict = ER2_VERDICTS.VERIFIED_ARRIVED;
  let reason = '机端到位且通过跨模态复验';
  let autoBraked = false;
  if (!imuStable || visualDrifting) {
    verdict = ER2_VERDICTS.POST_ARRIVAL_DRIFT;
    reason = !imuStable ? `到位后姿态未稳 (倾角 ${maxTilt.toFixed(1)}°, vario ${maxVario}cm/s)` : `到位后画面仍滑移 (mad=${postPair.mad})`;
    autoBraked = brake('到位后漂移');
  } else if (!yawOk) {
    verdict = ER2_VERDICTS.TELEMETRY_MISMATCH;
    reason = `指令偏航与飞控实测航向变化矛盾`;
  } else if (visualUnchanged) {
    verdict = ER2_VERDICTS.VISUAL_UNVERIFIED;
    reason = `显著运动后相机画面无明显变化 (mad=${prePost.mad})`;
  }

  return {
    ok: verdict === ER2_VERDICTS.VERIFIED_ARRIVED,
    status: verdict,
    verdict,
    fcStatus: 'ARRIVED',
    elapsedMs: waitRes.elapsedMs,
    reason,
    autoBraked,
    residual,
    skyV2,
    visualCheck: { available: prePost.ok || postPair.ok, low_texture: prePost.lowTex || postPair.lowTex, diff_score: prePost.mad, post_diff: postPair.mad },
    gates: { skyReceipt: true, imuStable, telemetryMatch: yawOk, visualCheck: (prePost.ok || postPair.ok) ? (!visualDrifting && !visualUnchanged) : null },
    isSafetyFault: ER2_SAFETY_FAULT_VERDICTS.has(verdict)
  };
}
