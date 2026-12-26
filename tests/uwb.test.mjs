import assert from 'node:assert/strict';
import { MSP_COMMANDS, createMSPFrame, parseMSPFrame, decodeMSPPayload } from '../src/utils/mspProtocol.js';
import {
  UWB_CAL_STATES,
  bodyFluToRoomEnu,
  buildUwbGuidedCancelPayload,
  buildUwbGuidedCapturePayload,
  buildUwbGuidedSolvePayload,
  buildUwbHeadingCancelPayload,
  buildUwbHeadingCapturePayload,
  buildUwbHeadingSolvePayload,
  buildUwbRefCalPayload,
  buildUwbResetOffsetsPayload,
  buildUwbRestoreCommands,
  buildUwbSaveAnchorConfigPayload,
  buildUwbSetAnchorMetaPayload,
  buildUwbSetAnchorPosPayload,
  buildUwbSetInsConfigPayload,
  buildUwbSetRoomYawOffsetPayload,
  buildUwbSetSidePayload,
  checkAnchorsCollinear,
  computeOriginAlignYawOffsetDeg,
  computePointToAnchorYawOffsetDeg,
  createAnchorPageReassembler,
  exportUwbBackupJson,
  hasValidAnchorCoords,
  normalizeUwbBackup,
  solveInPlacePointingCalibration
} from '../src/utils/uwbProtocol.js';

const toHex = (bytes) => bytes.map((b) => (b & 0xff).toString(16).toUpperCase().padStart(2, '0')).join(' ');
const fromHex = (str) => new Uint8Array(str.trim().split(/\s+/).map((h) => parseInt(h, 16)));

// Benchmark C: Exact Wire-Byte Hex Vectors from uwb-gui-cmd31-v1
// 1. Downlink 0xFD 0x08 (20B)
{
  const raw = fromHex('FD 08 15 02 D5 FF B5 01 00 00 0C 00 05 00 01 3C 05 07 D5 00');
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.isUwbStatus, true);
  assert.equal(dec.flags, 0x15);
  assert.equal(dec.valid, true);
  assert.equal(dec.sideNeg, false);
  assert.equal(dec.side, 1);
  assert.equal(dec.uartOnline, true);
  assert.equal(dec.calibrated, false);
  assert.equal(dec.calStateCode, UWB_CAL_STATES.SAMPLING);
  assert.equal(dec.calState, 'SAMPLING');
  assert.equal(dec.anchorCount, 2);
  assert.equal(dec.xMm, -43);
  assert.equal(dec.yMm, 437);
  assert.equal(dec.zMm, 0);
  assert.equal(dec.rmseMm, 12);
  assert.equal(dec.onlineMask, 0x0005);
  assert.equal(dec.calStep, 1);
  assert.equal(dec.calProgressPct, 60);
  assert.equal(dec.calErrCode, 0);
  assert.equal(dec.nearestAnchorId, 5);
  assert.equal(dec.seq, 7);
  assert.equal(dec.nearestRawMm, 213);
}

// 2. Uplink 0xDC 0x01 (8B): ref=(200mm, 300mm, 0mm)
assert.equal(toHex(buildUwbRefCalPayload(200, 300, 0)), 'DC 01 C8 00 2C 01 00 00');

// 3. Uplink 0xDC 0x02 (8B): hover_h=200mm, 0, sample_ms=2500
assert.equal(toHex(buildUwbGuidedCapturePayload(200, 2500)), 'DC 02 C8 00 00 00 C4 09');

// 4. Uplink 0xDC 0x06 (8B): side=-1
assert.equal(toHex(buildUwbSetSidePayload(-1)), 'DC 06 FF FF 00 00 00 00');
assert.equal(toHex(buildUwbSetSidePayload(1)), 'DC 06 01 00 00 00 00 00');

// 5. Remaining subcmds 0x03 / 0x04 / 0x05
assert.equal(toHex(buildUwbGuidedSolvePayload()), 'DC 03 00 00 00 00 00 00');
assert.equal(toHex(buildUwbGuidedCancelPayload()), 'DC 04 00 00 00 00 00 00');
assert.equal(toHex(buildUwbResetOffsetsPayload()), 'DC 05 00 00 00 00 00 00');

// 6. Error state decoding (cal_state=4 ERR_INSUFFICIENT, subcode=3 TOO_FEW_STOPS, nearest=0xFF -> null)
{
  const raw = fromHex('FD 08 46 01 00 00 00 00 00 00 00 00 01 00 01 03 FF 08 00 00');
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.calState, 'ERR_INSUFFICIENT');
  assert.equal(dec.side, -1);
  assert.equal(dec.calErrCode, 3);
  assert.equal(dec.calProgressPct, 0);
  assert.equal(dec.nearestAnchorId, null);
}

// 7. Benchmark E: Downlink 0xFD 0x09 Anchor Coordinate Table (19B, a5=(0,0), a8=(420,0), a6=(210,500), seq=1)
{
  const raw = fromHex('FD 09 03 01 05 00 00 00 00 08 A4 01 00 00 06 D2 00 F4 01');
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.isUwbAnchors, true);
  assert.equal(dec.count, 3);
  assert.equal(dec.seq, 1);
  assert.equal(dec.anchors.length, 3);
  assert.deepEqual(dec.anchors.map((a) => [a.slot, a.id, a.xMm, a.yMm]), [
    [0, 5, 0, 0],
    [1, 8, 420, 0],
    [2, 6, 210, 500]
  ]);
}

// 8. Wire Hex Benchmark from uwb-ins-3d-cmd31-v1 Rev 2 (world_frame=0 -> flags=0x0F)
{
  const raw = fromHex('FD 0A 0F 0C 20 03 DC 05 A4 01 0F 00 E8 FF 03 00 A2 01 B3 01');
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.isIns3dStatus, true);
  assert.equal(dec.insValid, true);
  assert.equal(dec.uwbPosOk, true);
  assert.equal(dec.uwbSpdOk, true);
  assert.equal(dec.rangefinderOk, true);
  assert.equal(dec.worldFrame, false);
  assert.equal(dec.seq, 12);
  assert.equal(dec.posXMm, 800);
  assert.equal(dec.posYMm, 1500);
  assert.equal(dec.posZMm, 420);
  assert.equal(dec.velXCms, 15);
  assert.equal(dec.velYCms, -24);
  assert.equal(dec.velZCms, 3);
  assert.equal(dec.rangefinderMm, 418);
  assert.equal(dec.baroAglMm, 435);
}

// 8b. Benchmark S3 from uwb-ins-3d-cmd31-v1 Rev 4 (world_frame=1 -> flags=0x1F / 0x5F)
{
  const raw = fromHex('FD 0A 5F 0C 20 03 DC 05 A4 01 0F 00 E8 FF 03 00 A2 01 B3 01');
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.isIns3dStatus, true);
  assert.equal(dec.worldFrame, true);
  assert.equal(dec.insEnabled, true);
  assert.equal(dec.uwbPosOk, true);
  assert.equal(dec.uwbSpdOk, true);
  assert.equal(dec.posXMm, 800);
  assert.equal(dec.posYMm, 1500);
  assert.equal(dec.posZMm, 420);
  assert.equal(dec.velXCms, 15);
  assert.equal(dec.velYCms, -24);
  assert.equal(dec.velZCms, 3);
  assert.equal(dec.rangefinderMm, 418);
  assert.equal(dec.baroAglMm, 435);
}

// 9. Rotation Benchmarks R1/R2/R3 (Body FLU -> Room ENU, tolerance <= 1e-3 m)
{
  const r1 = bodyFluToRoomEnu(1.2, -0.5, 0, 0);
  assert.ok(Math.abs(r1.xEnu - 0.5) < 1e-3 && Math.abs(r1.yEnu - 1.2) < 1e-3);
  const r2 = bodyFluToRoomEnu(0.5, 1.2, 90, 0);
  assert.ok(Math.abs(r2.xEnu - 0.5) < 1e-3 && Math.abs(r2.yEnu - 1.2) < 1e-3);
  const r3 = bodyFluToRoomEnu(1.679405, 0.263814, 37, 0);
  assert.ok(Math.abs(r3.xEnu - 0.8) < 1e-3 && Math.abs(r3.yEnu - 1.5) < 1e-3);
}

// 10. Uplink 0xDC 0x07 SET_INS_CONFIG & 0xDC 0x08 SET_ROOM_YAW_OFFSET (Rev 3 Hex Vector)
assert.equal(toHex(buildUwbSetInsConfigPayload({ enable: true, useSpeed: true, beta: 1.0, betaSpeed: 2.0 })), 'DC 07 03 00 64 00 C8 00');
assert.equal(toHex(buildUwbSetInsConfigPayload({ enable: false, useSpeed: false, beta: 0, betaSpeed: 0 })), 'DC 07 00 00 00 00 00 00');
assert.equal(toHex(buildUwbSetRoomYawOffsetPayload(229.0)), 'DC 08 F2 08 00 00 00 00');
assert.equal(toHex(buildUwbSetRoomYawOffsetPayload(null)), 'DC 08 FF 7F 00 00 00 00');

// Anchor Backup / Restore & Reflash Protection (0xDC 0x09 / 0x0B / 0x0A)
assert.equal(toHex(buildUwbSetAnchorPosPayload(5, 1650, -320)), 'DC 09 05 00 72 06 C0 FE');
assert.equal(toHex(buildUwbSetAnchorMetaPayload(5, -100, 1200)), 'DC 0B 05 00 9C FF B0 04');
assert.equal(toHex(buildUwbSaveAnchorConfigPayload(true)), 'DC 0A 01 00 00 00 00 00');
assert.equal(toHex(buildUwbSaveAnchorConfigPayload(false)), 'DC 0A 00 00 00 00 00 00');
assert.equal(hasValidAnchorCoords([{ id: 5, xMm: 0, yMm: 0 }, { id: 6, xMm: 0, yMm: 0 }]), false);
assert.equal(hasValidAnchorCoords([{ id: 5, xMm: 1650, yMm: 0 }]), false);
assert.equal(hasValidAnchorCoords([{ id: 5, xMm: 1650, yMm: 0 }, { id: 6, xMm: 0, yMm: 0 }]), true);

{
  // Parse raw /etc/rknn/uwb_anchors.json dict format + round-trip export/import
  const rawSkyJson = {
    room_yaw_offset_deg: 229.0,
    two_anchor_side: -1,
    anchors: {
      a6: { x: 0.0, y: 0.0, z: 0.0, offset: 0.0 },
      a5: { x: 1.65, y: 0.0, z: 1.2, offset: -0.1 },
      a8: { x: 0.42, y: 0.35, z: 0.0, offset: 0.0 }
    }
  };
  const norm = normalizeUwbBackup(rawSkyJson);
  assert.ok(norm);
  assert.equal(norm.anchors.length, 3);
  assert.deepEqual(norm.anchors.map((a) => a.id), [5, 6, 8]);
  assert.equal(norm.anchors[0].xMm, 1650);
  assert.equal(norm.anchors[0].zMm, 1200);
  assert.equal(norm.anchors[0].offsetMm, -100);
  assert.equal(norm.roomYawOffsetDeg, 229.0);
  assert.equal(norm.side, -1);

  const exported = exportUwbBackupJson(norm);
  const reimported = normalizeUwbBackup(JSON.parse(exported));
  assert.deepEqual(reimported.anchors, norm.anchors);
  assert.equal(reimported.roomYawOffsetDeg, 229.0);
  assert.equal(reimported.side, -1);

  const cmds = buildUwbRestoreCommands(reimported);
  assert.equal(cmds.length, 7); // 3 XY + 1 meta (a5) + side + yaw + save
  assert.equal(toHex(cmds[0].payload), 'DC 09 05 00 72 06 00 00');
  assert.equal(toHex(cmds[1].payload), 'DC 0B 05 00 9C FF B0 04');
  assert.equal(toHex(cmds[4].payload), 'DC 06 FF FF 00 00 00 00');
  assert.equal(toHex(cmds[5].payload), 'DC 08 F2 08 00 00 00 00');
  assert.equal(toHex(cmds[6].payload), 'DC 0A 01 00 00 00 00 00');
}

// Origin-align heading offset calculation (🎯 机头对准原点对齐)
// At (+1, +1) looking toward (0,0) -> psi_to_origin = atan2(-1,-1) = -135 deg (225 deg); if raw yaw=350 -> offset = 125.0
assert.equal(computeOriginAlignYawOffsetDeg(350, 1.0, 1.0), 125.0);
// At (+1, 0) looking toward (0,0) -> psi_to_origin = -90 deg (270 deg); if raw yaw=0 -> offset = 90.0
assert.equal(computeOriginAlignYawOffsetDeg(0, 1.0, 0.0), 90.0);
// Too close to origin (<5cm) -> null
assert.equal(computeOriginAlignYawOffsetDeg(100, 0.01, 0.01), null);

// Hub #252/#254: ERR_COLLINEAR (7), AUX6 bit7 (0x80), MSP_RC ch10, collinearity guard & in-place pointing calibration
{
  // 0xFD 0x08 with flags = 0xF5 (bit7=AUX6_HIGH, cal_state=7 ERR_COLLINEAR, uartOnline=1, valid=1)
  const raw = fromHex('FD 08 F5 03 00 00 00 00 00 00 0A 00 07 00 03 07 05 09 64 00');
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.aux6High, true);
  assert.equal(dec.calStateCode, UWB_CAL_STATES.ERR_COLLINEAR);
  assert.equal(dec.calState, 'ERR_COLLINEAR');
  assert.ok(dec.calErrLabel.includes('共线'));
}

{
  // MSP_RC (105) decoding of AUX6 = channels[9]
  const buf = new Uint8Array(20);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < 10; i++) dv.setUint16(i * 2, i === 9 ? 1900 : 1500, true);
  const rc = decodeMSPPayload(MSP_COMMANDS.MSP_RC, buf);
  assert.equal(rc.aux6Pwm, 1900);
  assert.equal(rc.aux6High, true);
  dv.setUint16(18, 1100, true);
  const rcLow = decodeMSPPayload(MSP_COMMANDS.MSP_RC, buf);
  assert.equal(rcLow.aux6High, false);
}

// Collinearity pre-check
assert.equal(checkAnchorsCollinear([{ xM: 0, yM: 0 }, { xM: 2, yM: 0 }, { xM: 1, yM: 0.2 }]).collinear, true);
assert.equal(checkAnchorsCollinear([{ xM: 0, yM: 0 }, { xM: 2, yM: 0 }, { xM: 1, yM: 1.5 }]).collinear, false);

// Single-anchor daily heading align
assert.equal(computePointToAnchorYawOffsetDeg(120, 0, 0, 1, 0), 30.0);

{
  // In-place pointing calibration:
  // True physical room has a6=(0,0), a8=(3,0), a5=(1,2) (right-handed), true yaw offset = 125.0 deg.
  // Suppose FC mistakenly stored mirrored map: a5_mirrored=(1,-2)!
  const mirroredAnchors = [
    { id: 6, xM: 0, yM: 0, xMm: 0, yMm: 0 },
    { id: 8, xM: 3, yM: 0, xMm: 3000, yMm: 0 },
    { id: 5, xM: 1, yM: -2, xMm: 1000, yMm: -2000 }
  ];
  // User stands at true (1.2, 0.8), which in mirrored map reads as uwb=(1.2, -0.8)
  const trueOffset = 125.0;
  const trueUwb = { x: 1.2, y: 0.8 };
  const trueAnchors = { 6: { x: 0, y: 0 }, 8: { x: 3, y: 0 }, 5: { x: 1, y: 2 } };
  const mkSample = (id) => {
    const alpha = Math.atan2(trueAnchors[id].x - trueUwb.x, trueAnchors[id].y - trueUwb.y) * (180 / Math.PI);
    return { anchorId: id, uwbXM: 1.2, uwbYM: -0.8, yawDeg: (alpha + trueOffset + 360) % 360 };
  };
  const resMirror = solveInPlacePointingCalibration([mkSample(6), mkSample(8), mkSample(5)], mirroredAnchors);
  assert.equal(resMirror.ok, true);
  assert.equal(resMirror.mirrored, true);
  assert.ok(Math.abs(resMirror.roomYawOffsetDeg - 125.0) < 0.2);
  assert.equal(resMirror.anchors.find((a) => a.id === 5).yMm, 2000);

  // Right-handed map (outside nearby at (1.5, -1.0)) -> mirrored: false
  const goodAnchors = resMirror.anchors;
  const outUwb = { x: 1.5, y: -1.0 };
  const mkGood = (id) => {
    const alpha = Math.atan2(trueAnchors[id].x - outUwb.x, trueAnchors[id].y - outUwb.y) * (180 / Math.PI);
    return { anchorId: id, uwbXM: outUwb.x, uwbYM: outUwb.y, yawDeg: (alpha + 210.0 + 360) % 360 };
  };
  const resGood = solveInPlacePointingCalibration([mkGood(6), mkGood(8), mkGood(5)], goodAnchors);
  assert.equal(resGood.ok, true);
  assert.equal(resGood.mirrored, false);
  assert.ok(Math.abs(resGood.roomYawOffsetDeg - 210.0) < 0.2);

  // Far away narrow-angle guard (< 25 deg)
  const farUwb = { x: 1.5, y: -20.0 };
  const mkFar = (id) => ({ anchorId: id, uwbXM: farUwb.x, uwbYM: farUwb.y, yawDeg: 0 });
  const resFar = solveInPlacePointingCalibration([mkFar(6), mkFar(8), mkFar(5)], goodAnchors);
  assert.equal(resFar.ok, false);
  assert.equal(resFar.reason, 'NARROW_ANGLE');
}

// Rev 3 Uplink 0xDC 0x0C / 0x0D / 0x0E & 0xFD 0x08 Step 2 / Error Subcode 8
assert.equal(toHex(buildUwbHeadingCapturePayload(8, 600)), 'DC 0C 08 00 58 02 00 00');
assert.equal(toHex(buildUwbHeadingSolvePayload()), 'DC 0D 00 00 00 00 00 00');
assert.equal(toHex(buildUwbHeadingCancelPayload()), 'DC 0E 00 00 00 00 00 00');
{
  // 0xFD 0x08 Step 2 DONE_SAVED (cal_state=3 -> flags=0x35), cal_step=2, byte15=0x80 | 40 (40*3 = 120 deg)
  const raw = fromHex('FD 08 35 03 00 00 00 00 00 00 0A 00 07 00 02 A8 05 09 64 00');
  const dec = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, raw);
  assert.equal(dec.calStateCode, UWB_CAL_STATES.DONE_SAVED);
  assert.equal(dec.calSessionStep, 2);
  assert.equal(dec.calStep, 2);
  assert.equal(dec.skyRoomYawOffsetDeg, 120);

  // Error subcode 8 (Step 2 TOO_CLOSE_TO_ANCHOR: 0x80 | 8 = 0x88)
  const rawErr8 = fromHex('FD 08 55 03 00 00 00 00 00 00 0A 00 07 00 01 88 05 0A 1E 00');
  const decErr8 = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, rawErr8);
  assert.equal(decErr8.calSessionStep, 2);
  assert.equal(decErr8.calErrCode, 8);
  assert.ok(decErr8.calErrLabel.includes('35cm'));

  // Error subcode 7 Step 2 (0x80 | 7 = 0x87 -> narrow sightline angle) vs Step 1 (0x07 -> collinear)
  const rawErr7Step2 = fromHex('FD 08 75 03 00 00 00 00 00 00 0A 00 07 00 02 87 05 0B 1E 00');
  const decErr7Step2 = decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, rawErr7Step2);
  assert.equal(decErr7Step2.calSessionStep, 2);
  assert.equal(decErr7Step2.calErrCode, 7);
  assert.ok(decErr7Step2.calErrLabel.includes('视线夹角过窄'));
}

// Benchmark P1: 0xFD 0x09 2-Page Wire Framing for 10 Anchors (47B Page 0 + 17B Page 1)
{
  const buildPage = (seq, totalCount, pageStart, entries, chunkOnlineMask) => {
    const buf = new Uint8Array(4 + entries.length * 5 + 3);
    const dv = new DataView(buf.buffer);
    dv.setUint8(0, 0xFD);
    dv.setUint8(1, 0x09);
    dv.setUint8(2, entries.length);
    dv.setUint8(3, seq);
    entries.forEach((e, i) => {
      const off = 4 + i * 5;
      dv.setUint8(off, e.id);
      dv.setInt16(off + 1, e.xMm, true);
      dv.setInt16(off + 3, e.yMm, true);
    });
    const tOff = 4 + entries.length * 5;
    dv.setUint8(tOff, totalCount);
    dv.setUint8(tOff + 1, pageStart);
    dv.setUint8(tOff + 2, chunkOnlineMask);
    return buf;
  };
  const page0Raw = buildPage(7, 10, 0, [
    { id: 1, xMm: 0, yMm: 0 },
    { id: 2, xMm: 4000, yMm: 0 },
    { id: 3, xMm: 4000, yMm: 3000 },
    { id: 4, xMm: 0, yMm: 3000 },
    { id: 5, xMm: 8000, yMm: 0 },
    { id: 6, xMm: 8000, yMm: 3000 },
    { id: 7, xMm: 12000, yMm: 0 },
    { id: 8, xMm: 12000, yMm: 3000 }
  ], 0b10101011);
  assert.equal(page0Raw.length, 47);

  const page1Raw = buildPage(7, 10, 8, [
    { id: 9, xMm: 16000, yMm: 0 },
    { id: 10, xMm: 16000, yMm: 3000 }
  ], 0b00000010);
  assert.equal(page1Raw.length, 17);

  const reassembler = createAnchorPageReassembler();
  const r0 = reassembler.push(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, page0Raw));
  assert.equal(r0.complete, false);
  assert.equal(r0.receivedCount, 8);
  const r1 = reassembler.push(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, page1Raw));
  assert.equal(r1.complete, true);
  assert.equal(r1.totalCount, 10);
  assert.equal(r1.anchors.length, 10);
  assert.equal(r1.anchors[0].online, true);
  assert.equal(r1.anchors[2].online, false);
  assert.equal(r1.anchors[8].id, 9);
  assert.equal(r1.anchors[8].online, false);
  assert.equal(r1.anchors[9].id, 10);
  assert.equal(r1.anchors[9].online, true);
  assert.equal(r1.anchors[9].xM, 16.0);

  // Rev 3.1 (#285): Empty 0-anchor 7B table (FD 09 00 08 00 00 00) immediately clears all old anchors
  const emptyRaw = fromHex('FD 09 00 08 00 00 00');
  const rEmpty = reassembler.push(decodeMSPPayload(MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE, emptyRaw));
  assert.equal(rEmpty.totalCount, 0);
  assert.equal(rEmpty.anchors.length, 0);
  assert.equal(rEmpty.complete, true);
}

// Contract msp-device-serial-v1: MSP_UID (160 / 0xA0)
{
  const req = createMSPFrame(MSP_COMMANDS.MSP_UID);
  assert.equal(toHex(Array.from(req)), '24 4D 3C 00 A0 A0');

  const serialStr = '3EB1BD439947EB76';
  const payload = Uint8Array.from(serialStr, (ch) => ch.charCodeAt(0));
  let crc = payload.length ^ MSP_COMMANDS.MSP_UID;
  for (const b of payload) crc ^= b;
  const resp = new Uint8Array([0x24, 0x4D, 0x3E, payload.length, MSP_COMMANDS.MSP_UID, ...payload, crc]);
  const parsed = parseMSPFrame(resp);
  assert.ok(parsed);
  assert.equal(parsed.command, MSP_COMMANDS.MSP_UID);
  const dec = decodeMSPPayload(parsed.command, parsed.payload);
  assert.equal(dec.deviceSerial, serialStr);
  assert.equal(dec.isUnknown, false);

  const unkPayload = Uint8Array.from('UNKNOWN', (ch) => ch.charCodeAt(0));
  const decUnk = decodeMSPPayload(MSP_COMMANDS.MSP_UID, unkPayload);
  assert.equal(decUnk.deviceSerial, 'UNKNOWN');
  assert.equal(decUnk.isUnknown, true);
}

// Contract msp-build-info-v1: MSP_BUILD_INFO (5 / 0x05)
{
  const req = createMSPFrame(MSP_COMMANDS.MSP_BUILD_INFO);
  assert.equal(toHex(Array.from(req)), '24 4D 3C 00 05 05');

  const jsonStr = JSON.stringify({
    date: 'Thu Dec 24 09:48:33 CST 2026',
    hash: '15d2057',
    apm: 'a1b2c3d',
    rc: 'e4f5a6b',
    imu: '1234567',
    baro: '89abcde'
  });
  const payload = Uint8Array.from(jsonStr, (ch) => ch.charCodeAt(0));
  let crc = payload.length ^ MSP_COMMANDS.MSP_BUILD_INFO;
  for (const b of payload) crc ^= b;
  const resp = new Uint8Array([0x24, 0x4D, 0x3E, payload.length, MSP_COMMANDS.MSP_BUILD_INFO, ...payload, crc]);
  const parsed = parseMSPFrame(resp);
  assert.ok(parsed);
  assert.equal(parsed.command, MSP_COMMANDS.MSP_BUILD_INFO);
  const dec = decodeMSPPayload(parsed.command, parsed.payload);
  assert.equal(dec.hash, '15d2057');
  assert.equal(dec.apm, 'a1b2c3d');
  assert.equal(dec.rc, 'e4f5a6b');
  assert.equal(dec.imu, '1234567');
  assert.equal(dec.baro, '89abcde');
  assert.equal(dec.date, 'Thu Dec 24 09:48:33 CST 2026');
}

console.log('ALL_UWB_UNIT_TESTS_PASSED');
