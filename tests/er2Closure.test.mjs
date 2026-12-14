import assert from 'node:assert/strict';
import { MSP_COMMANDS, decodeMSPPayload } from '../src/utils/mspProtocol.js';
import {
  ER2_FAULT_FLAGS,
  ER2_VERDICTS,
  toHex
} from '../src/utils/er2Protocol.js';
import {
  Er2ActionWaiter,
  executeEr2ToolCall
} from '../src/utils/er2AgentCore.js';
import { lumaDiff } from '../src/utils/er2ActionVerifier.js';

// Helper: build 20B v2 Rev 2 0xFD 0x07 payload (<BBBBhhhhBBhhh)
function makeV2ReceiptBuf({
  skillId = 0xD9,
  stateCode = 2,
  armed = true,
  lowAgl = false,
  dwellVerified = true,
  remX = 4,
  remY = -2,
  remZ = 1,
  remYawDdeg = 5,
  actionSeq = 1,
  faultFlags = 0x00,
  vxBodyCms = 6,
  vyBodyCms = -3,
  vzBodyCms = 2
} = {}) {
  const buf = new ArrayBuffer(20);
  const v = new DataView(buf);
  let flags = (stateCode & 0x0F) | 0x80; // EXT_V2_PRESENT
  if (armed) flags |= 0x10;
  if (lowAgl) flags |= 0x20;
  if (dwellVerified) flags |= 0x40;
  v.setUint8(0, 0xFD);
  v.setUint8(1, 0x07);
  v.setUint8(2, skillId);
  v.setUint8(3, flags);
  v.setInt16(4, remX, true);
  v.setInt16(6, remY, true);
  v.setInt16(8, remZ, true);
  v.setInt16(10, remYawDdeg, true);
  v.setUint8(12, actionSeq);
  v.setUint8(13, faultFlags);
  v.setInt16(14, vxBodyCms, true);
  v.setInt16(16, vyBodyCms, true);
  v.setInt16(18, vzBodyCms, true);
  return new Uint8Array(buf);
}

// Helper: synthetic textured 64x36 grayscale grid shifted by (dx, dy)
function makeTexturedGrid(shiftX = 0, shiftY = 0, w = 64, h = 36) {
  const grid = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = x - shiftX;
      const sy = y - shiftY;
      // Rich multi-frequency stripes + checkerboard pattern
      const val =
        128 +
        55 * Math.sin(sx * 0.42) * Math.cos(sy * 0.35) +
        35 * Math.cos((sx + sy) * 0.6);
      grid[y * w + x] = Math.max(0, Math.min(255, Math.round(val)));
    }
  }
  return grid;
}

function makeBlankWallGrid(val = 210, w = 64, h = 36) {
  const grid = new Uint8Array(w * h);
  grid.fill(val);
  return grid;
}

const fastThresholds = {
  postVerifyDelayMs: 25,
  maxPostTiltDeg: 6.0,
  maxPostVarioCms: 18,
  maxCompensationRetries: 2,
  minTextureStdDev: 8.0,
  minSceneDiffScore: 0.016,
  maxPostStillDiffScore: 0.055,
  maxPostStillShiftPx: 1.5,
  minSignificantMoveCm: 40,
  minSignificantYawDeg: 15,
  minSignificantAltCm: 25
};

// 1. Decode 20B v2 Rev 2 0xFD 0x07 & body-frame signed XYZ velocities + fault_flags polarity (0=OK, bit=1=fault)
{
  const raw = makeV2ReceiptBuf({
    skillId: 0xD9,
    stateCode: 6, // STALLED_BLOCKED
    faultFlags: ER2_FAULT_FLAGS.ATT_TILTED | ER2_FAULT_FLAGS.POS_STALLED,
    actionSeq: 42,
    vxBodyCms: -18,
    vyBodyCms: 24,
    vzBodyCms: -5
  });
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.protocolVersion, 2);
  assert.equal(dec.state, 'STALLED_BLOCKED');
  assert.equal(dec.actionSeq, 42);
  assert.equal(dec.faultFlags, 0x30);
  assert.equal(dec.vxBodyCms, -18);
  assert.equal(dec.vyBodyCms, 24);
  assert.equal(dec.vzBodyCms, -5);
}

// 2. Visual helper sanity checks (fused lumaDiff)
{
  const g0 = makeTexturedGrid(0, 0);
  const gShift = makeTexturedGrid(-3, 0);
  const gBlank = makeBlankWallGrid(200);
  assert.equal(lumaDiff(g0, gShift).lowTex, false);
  assert.equal(lumaDiff(g0, gShift).mad > 0.05, true);
  assert.equal(lumaDiff(gBlank, gBlank).lowTex, true);
  assert.equal(lumaDiff(gShift, gShift).mad, 0);
}

// 3. Stale ARRIVED filtered by v2 action_seq; accepts fresh seq=8 & passes all cross-modal gates -> VERIFIED_ARRIVED
{
  const waiter = new Er2ActionWaiter();
  let snap = {
    armed: 'ARMED',
    roll_deg: 0.8,
    pitch_deg: -1.1,
    yaw_deg: 10,
    altitude_m: 1.2,
    vario_cms: 2,
    er2_action: { action_seq: 7 }
  };
  let frameStep = 0;
  const frames = [
    { lumaGrid: makeTexturedGrid(0, 0), videoCurrentTime: 1.0 },
    { lumaGrid: makeTexturedGrid(-4, 0), videoCurrentTime: 2.0 },
    { lumaGrid: makeTexturedGrid(-4, 0), videoCurrentTime: 2.2 }
  ];
  const res = await executeEr2ToolCall({
    call: { name: 'yaw_turn', args: { mode: 'relative', angle_deg: 30, max_rate_dps: 45 } },
    sendCmd31: () => {
      // Immediately inject STALE ARRIVED from old seq=7 (must be ignored!)
      setTimeout(() => {
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xD7, stateCode: 2, actionSeq: 7
        })));
      }, 5);
      // Then fresh seq=8 RUNNING -> ARRIVED with IMU yaw moved to 39 deg
      setTimeout(() => {
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xD7, stateCode: 1, actionSeq: 8
        })));
        snap = { ...snap, yaw_deg: 39, er2_action: { action_seq: 8 } };
        setTimeout(() => {
          waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
            skillId: 0xD7, stateCode: 2, actionSeq: 8, remYawDdeg: 8, vxBodyCms: 1, vyBodyCms: 0, vzBodyCms: 0
          })));
        }, 15);
      }, 20);
      return true;
    },
    waiter,
    getSnapshot: () => snap,
    captureFrame: () => frames[Math.min(frameStep++, frames.length - 1)],
    thresholds: fastThresholds
  });
  assert.equal(res.ok, true);
  assert.equal(res.verdict, ER2_VERDICTS.VERIFIED_ARRIVED);
  assert.equal(res.skyV2.action_seq, 8);
  assert.equal(res.gates.skyReceipt, true);
  assert.equal(res.gates.imuStable, true);
  assert.equal(res.gates.telemetryMatch, true);
  assert.equal(res.gates.visualCheck, true);
}

// 4. Correlated Estimator Lie A: sky reports ARRIVED on +100cm forward, but textured scene didn't change -> VISUAL_UNVERIFIED
{
  const waiter = new Er2ActionWaiter();
  const snap = { armed: 'ARMED', roll_deg: 0.5, pitch_deg: 0.4, yaw_deg: 0, altitude_m: 1.2, vario_cms: 0, er2_action: { action_seq: 10 } };
  const sameGrid = makeTexturedGrid(0, 0);
  let t = 1.0;
  const res = await executeEr2ToolCall({
    call: { name: 'move_relative_4d', args: { forward_cm: 100 } },
    sendCmd31: () => {
      setTimeout(() => {
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xD9, stateCode: 2, actionSeq: 11, remX: 0
        })));
      }, 15);
      return true;
    },
    waiter,
    getSnapshot: () => snap,
    captureFrame: () => ({ lumaGrid: sameGrid, videoCurrentTime: (t += 0.25) }),
    thresholds: fastThresholds
  });
  assert.equal(res.ok, false);
  assert.equal(res.verdict, ER2_VERDICTS.VISUAL_UNVERIFIED);
  assert.equal(res.autoBraked, false);
}

// 5. Correlated Estimator Lie B: sky reports ARRIVED, but post-arrival frames are still sliding -> POST_ARRIVAL_DRIFT + auto 0xCF 01!
{
  const waiter = new Er2ActionWaiter();
  const sent = [];
  const snap = { armed: 'ARMED', roll_deg: 0.5, pitch_deg: 0.5, yaw_deg: 0, altitude_m: 1.2, vario_cms: 0, er2_action: { action_seq: 20 } };
  let idx = 0;
  const frames = [
    { lumaGrid: makeTexturedGrid(0, 0), videoCurrentTime: 1.0 },
    { lumaGrid: makeTexturedGrid(2, 0), videoCurrentTime: 2.0 },
    { lumaGrid: makeTexturedGrid(5, 0), videoCurrentTime: 2.22 } // still sliding +3px in 220ms!
  ];
  const res = await executeEr2ToolCall({
    call: { name: 'move_relative_4d', args: { forward_cm: 60 } },
    sendCmd31: (payload) => {
      sent.push(toHex(payload));
      if (payload[0] === 0xD9) {
        setTimeout(() => {
          waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
            skillId: 0xD9, stateCode: 2, actionSeq: 21
          })));
        }, 15);
      }
      return true;
    },
    waiter,
    getSnapshot: () => snap,
    captureFrame: () => frames[Math.min(idx++, frames.length - 1)],
    thresholds: fastThresholds
  });
  assert.equal(res.ok, false);
  assert.equal(res.verdict, ER2_VERDICTS.POST_ARRIVAL_DRIFT);
  assert.equal(res.autoBraked, true);
  assert.equal(res.isSafetyFault, true);
  assert.equal(sent.includes('CF 01'), true);
}

// 6. TELEMETRY_MISMATCH: yaw +45° commanded, sky claims ARRIVED, but IMU only turned +2°
{
  const waiter = new Er2ActionWaiter();
  const snap = { armed: 'ARMED', roll_deg: 0, pitch_deg: 0, yaw_deg: 100, altitude_m: 1.2, vario_cms: 0, er2_action: { action_seq: 30 } };
  const res = await executeEr2ToolCall({
    call: { name: 'yaw_turn', args: { mode: 'relative', angle_deg: 45 } },
    sendCmd31: () => {
      setTimeout(() => {
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xD7, stateCode: 2, actionSeq: 31
        })));
      }, 15);
      return true;
    },
    waiter,
    getSnapshot: () => ({ ...snap, yaw_deg: 102 }),
    captureFrame: () => null,
    thresholds: fastThresholds
  });
  assert.equal(res.ok, false);
  assert.equal(res.verdict, ER2_VERDICTS.TELEMETRY_MISMATCH);
  assert.equal(res.gates.telemetryMatch, false);
}

// 7. Sky v2 explicit terminal states: SETTLED_RESIDUAL(5) & SENSOR_DEGRADED(7)
{
  const waiter = new Er2ActionWaiter();
  const snap = { armed: 'ARMED', er2_action: { action_seq: 40 } };
  const resSettled = await executeEr2ToolCall({
    call: { name: 'move_relative_4d', args: { forward_cm: 80 } },
    sendCmd31: () => {
      setTimeout(() => {
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xD9, stateCode: 5, actionSeq: 41, remX: 16, dwellVerified: false
        })));
      }, 10);
      return true;
    },
    waiter,
    getSnapshot: () => snap,
    thresholds: fastThresholds
  });
  assert.equal(resSettled.ok, false);
  assert.equal(resSettled.verdict, ER2_VERDICTS.SETTLED_RESIDUAL);
  assert.equal(resSettled.residual.rem_x_cm, 16);
  assert.equal(resSettled.isSafetyFault, false);

  const resDegraded = await executeEr2ToolCall({
    call: { name: 'move_relative_4d', args: { forward_cm: 80 } },
    sendCmd31: () => {
      setTimeout(() => {
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xD9, stateCode: 7, actionSeq: 42, faultFlags: ER2_FAULT_FLAGS.ACCEL_CLIPPED
        })));
      }, 10);
      return true;
    },
    waiter,
    getSnapshot: () => ({ armed: 'ARMED', er2_action: { action_seq: 41 } }),
    thresholds: fastThresholds
  });
  assert.equal(resDegraded.ok, false);
  assert.equal(resDegraded.verdict, ER2_VERDICTS.SENSOR_DEGRADED);
  assert.equal(resDegraded.isSafetyFault, true);
  assert.deepEqual(resDegraded.skyV2.faults, ['ACCEL_CLIPPED']);
  assert.equal(resDegraded.reason.includes('光流'), false);
  assert.equal(resDegraded.reason.includes('ACCEL_CLIPPED'), true);
}

// 7b. Landing (0xB0) passing <25cm AGL (lowAglGuard=true) must NOT abort prematurely; waits for ARRIVED
{
  const waiter = new Er2ActionWaiter();
  const snap = { armed: 'ARMED', er2_action: { action_seq: 42 } };
  const resLand = await executeEr2ToolCall({
    call: { name: 'land', args: { cancel: false } },
    sendCmd31: () => {
      setTimeout(() => {
        // Descending at 18cm AGL with lowAglGuard=true -> must continue waiting
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xB0, stateCode: 1, actionSeq: 43, lowAgl: true, remZ: 18, vzBodyCms: -56
        })));
        setTimeout(() => {
          waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
            skillId: 0xB0, stateCode: 2, actionSeq: 43, lowAgl: true, remZ: 0, vzBodyCms: 0
          })));
        }, 15);
      }, 10);
      return true;
    },
    waiter,
    getSnapshot: () => snap,
    thresholds: fastThresholds
  });
  assert.equal(resLand.ok, true);
  assert.equal(resLand.verdict, ER2_VERDICTS.VERIFIED_ARRIVED);
}

// 8. Low-texture blank wall does NOT cause false VISUAL_UNVERIFIED
{
  const waiter = new Er2ActionWaiter();
  const snap = { armed: 'ARMED', roll_deg: 0.4, pitch_deg: 0.3, yaw_deg: 0, altitude_m: 1.2, vario_cms: 0, er2_action: { action_seq: 50 } };
  const blank = makeBlankWallGrid(210);
  let t = 1.0;
  const res = await executeEr2ToolCall({
    call: { name: 'move_relative_4d', args: { forward_cm: 80 } },
    sendCmd31: () => {
      setTimeout(() => {
        waiter.onActionStatus(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, makeV2ReceiptBuf({
          skillId: 0xD9, stateCode: 2, actionSeq: 51
        })));
      }, 15);
      return true;
    },
    waiter,
    getSnapshot: () => snap,
    captureFrame: () => ({ lumaGrid: blank, videoCurrentTime: (t += 0.25) }),
    thresholds: fastThresholds
  });
  assert.equal(res.ok, true);
  assert.equal(res.verdict, ER2_VERDICTS.VERIFIED_ARRIVED);
  assert.equal(res.visualCheck.low_texture, true);
}

console.log('ALL_ER2_CLOSURE_TESTS_PASSED');
