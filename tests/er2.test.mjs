import assert from 'node:assert/strict';
import {
  MSP_COMMANDS,
  decodeMSPPayload
} from '../src/utils/mspProtocol.js';
import {
  buildEr2LandPayload,
  buildEr2TakeoffPayload,
  buildGimbalActionPayload,
  buildHoverStopPayload,
  buildLookAtPointPayload,
  buildPoseRel4dPayload,
  buildRangeAdjustPayload,
  buildSetAltitudePayload,
  buildTimedVelocityPayload,
  buildYawTurnPayload,
  er2PointToAircraftNorm,
  toHex
} from '../src/utils/er2Protocol.js';
import {
  Er2ActionWaiter,
  executeEr2ToolCall,
  runEr2RestTask
} from '../src/utils/er2AgentCore.js';

// 1. Byte-level uplink payload tests (Contract: er2-embodied-cmd31-v1)
assert.deepEqual(buildEr2TakeoffPayload(true), [0xCB, 0x01]);
assert.deepEqual(buildEr2TakeoffPayload(false), [0xCB, 0x00]);
assert.deepEqual(buildEr2LandPayload(true), [0xB0, 0x01]);
assert.deepEqual(buildEr2LandPayload(false), [0xB0, 0x00]);
assert.deepEqual(buildHoverStopPayload(false), [0xCF, 0x01]);
assert.deepEqual(buildHoverStopPayload(true), [0xCF, 0x02]);

// 0xD2: clamp 20..400cm
assert.deepEqual(buildSetAltitudePayload(150), [0xD2, 0x96, 0x00]);
assert.deepEqual(buildSetAltitudePayload(5), [0xD2, 0x14, 0x00]);
assert.deepEqual(buildSetAltitudePayload(999), [0xD2, 0x90, 0x01]);

// 0xD4 02/03
assert.deepEqual(buildRangeAdjustPayload('ref_px', 320), [0xD4, 0x02, 0x40, 0x01]);
assert.deepEqual(buildRangeAdjustPayload('delta_pct', -25), [0xD4, 0x03, 0xE7, 0xFF]);

// 0xD7 YAW_TURN: +360° relative @ 45 dps -> D7 01 10 0E 2D 00
assert.deepEqual(buildYawTurnPayload('relative', 360, 45), [0xD7, 0x01, 0x10, 0x0E, 0x2D, 0x00]);
// -90° CCW relative @ 30 dps -> -900 = 0xFC7C
assert.deepEqual(buildYawTurnPayload('relative', -90, 30), [0xD7, 0x01, 0x7C, 0xFC, 0x1E, 0x00]);

// 0xD8 TIMED_VELOCITY: forward=+50, left=-30 (right 30), up=+40 (=> vz_cms = -40!), yaw=+15.0 dps (150), 1200ms
const d8 = buildTimedVelocityPayload({ forward_cms: 50, left_cms: -30, up_cms: 40, yaw_cw_dps: 15, duration_ms: 1200 });
assert.equal(d8.length, 11);
const d8View = new DataView(new Uint8Array(d8).buffer);
assert.equal(d8View.getUint8(0), 0xD8);
assert.equal(d8View.getInt16(1, true), 50);
assert.equal(d8View.getInt16(3, true), -30);
assert.equal(d8View.getInt16(5, true), -40); // CRITICAL: +up -> -vz_cms
assert.equal(d8View.getInt16(7, true), 150);
assert.equal(d8View.getUint16(9, true), 1200);

// 0xD9 POSE_REL_4D: forward=+100, left=-50 (right 50cm), up=+30, yaw=-45.5° (-455)
const d9 = buildPoseRel4dPayload({ forward_cm: 100, left_cm: -50, up_cm: 30, yaw_cw_deg: -45.5 });
assert.equal(d9.length, 9);
const d9View = new DataView(new Uint8Array(d9).buffer);
assert.equal(d9View.getUint8(0), 0xD9);
assert.equal(d9View.getInt16(1, true), 100);
assert.equal(d9View.getInt16(3, true), -50);
assert.equal(d9View.getInt16(5, true), 30);
assert.equal(d9View.getInt16(7, true), -455);

// 0xDA LOOK_AT_POINT: ER2 point=[y=250, x=750] -> aircraft (x_norm=750, y_norm=250)
assert.deepEqual(er2PointToAircraftNorm([250, 750], false), { xNorm: 750, yNorm: 250 });
assert.deepEqual(er2PointToAircraftNorm([250, 750], true), { xNorm: 250, yNorm: 750 });
const da = buildLookAtPointPayload({ point: [250, 750], mode: 'approach', forward_cm: 120, frameFlipped: false });
assert.equal(da.length, 8);
const daView = new DataView(new Uint8Array(da).buffer);
assert.equal(daView.getUint8(0), 0xDA);
assert.equal(daView.getUint8(1), 0x01);
assert.equal(daView.getInt16(2, true), 750); // x_norm = point[1]
assert.equal(daView.getInt16(4, true), 250); // y_norm = point[0]
assert.equal(daView.getUint16(6, true), 120);

// 0xDB GIMBAL_ACTION: rel_deg=-15.0° (-150), laser='keep' (0)
const db = buildGimbalActionPayload({ mode: 'rel_deg', pitch_deg: -15, laser: 'keep' });
assert.equal(db.length, 6);
const dbView = new DataView(new Uint8Array(db).buffer);
assert.equal(dbView.getUint8(0), 0xDB);
assert.equal(dbView.getUint8(1), 0x02);
assert.equal(dbView.getInt16(2, true), -150);
assert.equal(dbView.getInt16(4, true), 0);

// 2. MSP 0xFD 0x07 & 0xFD 0x06 decoder tests
const fd07Buf = new ArrayBuffer(12);
const fd07View = new DataView(fd07Buf);
fd07View.setUint8(0, 0xFD);
fd07View.setUint8(1, 0x07);
fd07View.setUint8(2, 0xD9);
fd07View.setUint8(3, 0x31); // ARMED(0x10) | LOW_AGL_GUARD(0x20) | RUNNING(0x01)
fd07View.setInt16(4, -12, true);
fd07View.setInt16(6, 34, true);
fd07View.setInt16(8, -5, true);
fd07View.setInt16(10, -255, true); // -25.5 deg
const decoded07 = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, new Uint8Array(fd07Buf));
assert.equal(decoded07.isEr2ActionStatus, true);
assert.equal(decoded07.skillId, 0xD9);
assert.equal(decoded07.state, 'RUNNING');
assert.equal(decoded07.armed, true);
assert.equal(decoded07.lowAglGuard, true);
assert.equal(decoded07.remXCm, -12);
assert.equal(decoded07.remYCm, 34);
assert.equal(decoded07.remZCm, -5);
assert.equal(decoded07.remYawDeg, -25.5);

const fd06Buf = new Uint8Array([0xFD, 0x06, 0x0B, 0x06, 0x07, 0x00, 0x00, 0x00]);
const decoded06 = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, fd06Buf);
assert.equal(decoded06.isTargetLockStatus, true);
assert.equal(decoded06.activeMode, 6);
assert.equal(decoded06.activeModeName, 'YAW_TURN');

// 3. State machine & safety tests
// 3a. Takeoff blocked when allowAiTakeoff === false
const sentCmds = [];
const waiter = new Er2ActionWaiter();
const takeoffDenied = await executeEr2ToolCall({
  call: { name: 'takeoff_hover', args: {} },
  sendCmd31: (p) => { sentCmds.push(toHex(p)); return true; },
  waiter,
  allowAiTakeoff: false
});
assert.equal(takeoffDenied.ok, false);
assert.equal(takeoffDenied.status, 'PERMISSION_DENIED');
assert.equal(sentCmds.length, 0);

// 3b. Multi-step REST ReAct loop: Step 1 calls look_at_point -> RUNNING -> ARRIVED -> Step 2 completes; preserves thoughtSignature!
let fetchTurn = 0;
let capturedSecondBody = null;
const annotationsSeen = [];
const mockFetch = async (_url, opts) => {
  fetchTurn++;
  const reqBody = JSON.parse(opts.body);
  if (fetchTurn === 1) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        modelVersion: 'gemini-robotics-er-2-preview',
        candidates: [{
          finishReason: 'STOP',
          content: {
            role: 'model',
            parts: [{
              functionCall: {
                name: 'look_at_point',
                args: { point: [400, 600], mode: 'approach', forward_cm: 80, label: '红椅子', box_2d: [300, 500, 500, 700] }
              },
              thoughtSignature: 'SIG_TEST_ER2_001'
            }]
          }
        }]
      })
    };
  }
  capturedSecondBody = reqBody;
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      modelVersion: 'gemini-robotics-er-2-preview',
      candidates: [{
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [{ text: '已对准红椅子并前飞 80cm 到位悬停。' }]
        }
      }]
    })
  };
};

const outcome = await runEr2RestTask({
  prompt: '飞向红椅子',
  config: { apiKey: 'TEST_KEY' },
  sendCmd31: (payload) => {
    sentCmds.push(toHex(payload));
    // Simulate 0xFD 0x07 RUNNING then ARRIVED asynchronously
    setTimeout(() => {
      waiter.onActionStatus({ isEr2ActionStatus: true, skillId: 0xDA, stateCode: 1, state: 'RUNNING', lowAglGuard: false });
      setTimeout(() => {
        waiter.onActionStatus({ isEr2ActionStatus: true, skillId: 0xDA, stateCode: 2, state: 'ARRIVED', lowAglGuard: false });
      }, 15);
    }, 15);
    return true;
  },
  waiter,
  getSnapshot: () => ({ armed: 'ARMED', altitude_m: 1.2, frameFlipped: false }),
  captureFrame: () => ({ base64: 'AAAA', mimeType: 'image/jpeg', flipped: false }),
  onAnnotation: (a) => annotationsSeen.push(a),
  fetchImpl: mockFetch
});

assert.equal(outcome.status, 'COMPLETED');
assert.equal(sentCmds[0], 'DA 01 58 02 90 01 50 00'); // x=600(0x0258), y=400(0x0190), fwd=80(0x0050)
assert.equal(annotationsSeen.length >= 1, true);
assert.equal(annotationsSeen[0].points[0].x, 600);
assert.equal(annotationsSeen[0].points[0].y, 400);
// Verify thoughtSignature was preserved in turn 2 request contents!
assert.equal(capturedSecondBody.contents[1].parts[0].thoughtSignature, 'SIG_TEST_ER2_001');

// 3c. LOW_AGL_GUARD & AbortController preemption
const abortCtrl = new AbortController();
const waitPromise = waiter.waitForReceipt({ expectedSkillId: 0xD8, timeoutMs: 5000, signal: abortCtrl.signal });
setTimeout(() => abortCtrl.abort(), 10);
const abortRes = await waitPromise;
assert.equal(abortRes.status, 'ABORTED');

const aglPromise = waiter.waitForReceipt({ expectedSkillId: 0xD8, timeoutMs: 5000 });
setTimeout(() => {
  waiter.onActionStatus({ isEr2ActionStatus: true, skillId: 0xD8, stateCode: 1, state: 'RUNNING', lowAglGuard: true });
}, 10);
const aglRes = await aglPromise;
assert.equal(aglRes.status, 'LOW_AGL_GUARD');

console.log('ALL_ER2_UNIT_TESTS_PASSED');
