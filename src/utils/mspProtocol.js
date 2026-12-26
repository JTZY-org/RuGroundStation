// MSP Protocol Constants
import { decodeIns3dStatusPayload, decodeUwbAnchorsPayload, decodeUwbStatusPayload } from './uwbProtocol.js';

export const MSP_PROTOCOL = {
  HEADER: 0x24,        // '$'
  VERSION: 0x4D,       // 'M'
  TYPE_REQUEST: 0x3C,  // '<'
  TYPE_RESPONSE: 0x3E, // '>'
  TYPE_ERROR: 0x21     // '!'
};

// MSP Message IDs
export const MSP_COMMANDS = {
  MSP_API_VERSION: 1,
  MSP_FC_VARIANT: 2,
  MSP_FC_VERSION: 3,
  MSP_BOARD_INFO: 4,
  MSP_BUILD_INFO: 5,
  MSP_SAVE_CONFIG: 6,
  MSP_REBOOT: 68,
  MSP_STATUS: 101,
  MSP_RAW_IMU: 102,
  MSP_SERVO: 103,
  MSP_MOTOR: 104,
  MSP_RC: 105,
  MSP_RAW_GPS: 106,
  MSP_ATTITUDE: 108,
  MSP_ALTITUDE: 109,
  MSP_ANALOG: 110,
  MSP_PID: 112,
  MSP_SET_PID: 202,
  MSP_BOXNAMES: 116,
  MSP_PIDNAMES: 117,
  MSP_SONAR_ALTITUDE: 58,
  MSP_BOXIDS: 119,
  MSP_NAV_STATUS: 121,
  MSP_NAV_CONFIG: 122,
  MSP_MOTOR_CONFIG: 131,
  MSP_UID: 160,
  MSP_SET_MOTOR_CONFIG: 222,
  MSP_SET_MOTOR: 214,  // 0xD6
  MSP_SET_ARMING_DISABLED: 99,
  MSP_DEVICE_CONFIG: 8,
  MSP_SET_DEVICE_CONFIG: 9,
  MSP_DEVICE_PATH: 10,
  MSP_SET_DEVICE_PATH: 11,
  MSP_ESC_CALIBRATION: 12,
  MSP_FULL_REBOOT: 19,
  MSP_RU_VIDEO_INFO: 20,
  MSP_RU_VIDEO_CONFIG: 21,
  MSP_SET_RU_VIDEO_CONFIG: 22,
  MSP_RU_BBOX_ERASE: 30,
  MSP_RU_CUSTOM_MESSAGE: 31,
  MSP_SET_NAV_CONFIG: 215,
  MSP_MODE_RANGES: 34,
  MSP_SET_MODE_RANGE: 35,
  MSP_PID_ADVANCED: 94,
  MSP_MIXER_CONFIG: 42,
  MSP_SET_MIXER_CONFIG: 43,
  MSP_ACC_CALIBRATION: 205,
  MSP_FILTER_CONFIG: 92,
  MSP_SET_FILTER_CONFIG: 93,
  MSP_FAILSAFE_CONFIG: 75,
  MSP_SET_FAILSAFE_CONFIG: 76,
  MSP_RTH_CONFIG: 71,
  MSP_SET_RTH_CONFIG: 72,
  MSP_WP: 118,
  MSP_SET_WP: 209
};

export const RU_VIDEO_CONFIG_LIST = {
  COM_BroadCastWirelessFreq: 0,
  COM_BroadCastWirelessPWRDBm: 1,
  COM_BroadCastWirelessWidth: 2,
  COM_BroadCastWirelessSTBC: 3,
  COM_BroadCastWirelessMCS: 4,
  COM_BroadCastWirelessRate: 5,
  COM_BroadCastWirelessStressTest: 6,
  COM_BroadCastWirelessFECSize: 7,
  COM_BroadCastWirelessSafeMode: 8,
  COM_VID_EncoderLancher: 9,
  COM_BroadCastWirelessLDPC: 10,
  COM_BroadCastWirelessUsingVHT: 11,
  COM_BroadCastWirelessPairingKey: 12,
  COM_BroadCastBitRate: 13,
  COM_BroadCastPFrameSize: 14,
  COM_BroadCastVidQB: 15,
};

export const calculateChecksum = (data) => {
  let checksum = 0;
  for (let i = 0; i < data.length; i++) {
    checksum ^= data[i];
  }
  return checksum;
};

export const createMSPFrame = (command, payload = []) => {
  const payloadSize = payload.length;
  // MSP v1 frame structure: $M<SIZE>CMD[PAYLOAD]CRC
  const frame = new Uint8Array(6 + payloadSize);
  let index = 0;

  frame[index++] = MSP_PROTOCOL.HEADER;    // '$'
  frame[index++] = MSP_PROTOCOL.VERSION;   // 'M'
  frame[index++] = MSP_PROTOCOL.TYPE_REQUEST; // '<'
  frame[index++] = payloadSize;
  frame[index++] = command;

  for (let i = 0; i < payloadSize; i++) {
    frame[index++] = payload[i];
  }

  const checksumData = new Uint8Array(2 + payloadSize);
  checksumData[0] = payloadSize;
  checksumData[1] = command;
  for (let i = 0; i < payloadSize; i++) {
    checksumData[2 + i] = payload[i];
  }

  frame[index] = calculateChecksum(checksumData);
  return frame;
};

export const parseMSPFrame = (data) => {
  if (!data || data.byteLength < 6) {
    if (data && data.byteLength > 0) {
      console.warn(`[MSP] Frame dropped: length too short (${data.byteLength} < 6)`);
    }
    return null;
  }

  const frame = new Uint8Array(data);
  if (frame[0] !== MSP_PROTOCOL.HEADER || frame[1] !== MSP_PROTOCOL.VERSION) {
    console.warn(`[MSP] Frame dropped: invalid header (${String.fromCharCode(frame[0])}, ${String.fromCharCode(frame[1])})`);
    return null;
  }

  const type = frame[2];
  const payloadSize = frame[3];
  const command = frame[4];

  if (frame.byteLength < 6 + payloadSize) {
    console.warn(`[MSP] Frame dropped for cmd ${command} (${getCommandName(command)}): incomplete frame (expected at least ${6 + payloadSize} bytes, got ${frame.byteLength})`);
    return null;
  }

  const payload = frame.slice(5, 5 + payloadSize);
  const receivedChecksum = frame[5 + payloadSize];

  const checksumData = new Uint8Array(2 + payloadSize);
  checksumData[0] = payloadSize;
  checksumData[1] = command;
  for (let i = 0; i < payloadSize; i++) {
    checksumData[2 + i] = payload[i];
  }

  const calculatedChecksum = calculateChecksum(checksumData);
  if (receivedChecksum !== calculatedChecksum) {
    console.warn(`[MSP] Checksum mismatch for cmd ${command} (${getCommandName(command)}): expected 0x${calculatedChecksum.toString(16)}, got 0x${receivedChecksum.toString(16)}. Frame dropped.`);
    return null;
  }

  return { type, command, payload, payloadSize };
};

export const getCommandName = (command) => {
  for (const [name, value] of Object.entries(MSP_COMMANDS)) {
    if (value === command) return name;
  }
  return `UNKNOWN_${command}`;
};

// Decoders for each packet payload based on README specifications
export const decodeMSPPayload = (command, payload) => {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);

  switch (command) {
    case MSP_COMMANDS.MSP_STATUS: {
      if (payload.length < 41) return null;
      // activeSensors ACC=1, BARO=2, MAG=4, GPS=8, RANGE=16, GYRO=32, FLOW=64
      const activeSensorsVal = view.getUint16(4, true);
      const sensors = [];
      if (activeSensorsVal & 1) sensors.push('ACC');
      if (activeSensorsVal & 2) sensors.push('BARO');
      if (activeSensorsVal & 4) sensors.push('MAG');
      if (activeSensorsVal & 8) sensors.push('GPS');
      if (activeSensorsVal & 16) sensors.push('RANGE');
      if (activeSensorsVal & 32) sensors.push('GYRO');
      if (activeSensorsVal & 64) sensors.push('FLOW');

      return {
        cycleTime: view.getUint16(0, true),
        i2cErrorCounter: view.getUint16(2, true),
        activeSensors: sensors.join(', '),
        flightModeFlagsLow: view.getUint32(6, true),
        currentPidProfileIndex: view.getUint8(10),
        averageSystemLoadPercent: view.getUint16(11, true),
        gyroCycleTime: view.getUint16(13, true),
        armingDisableFlags: view.getUint32(32, true),
        isArmed: view.getUint8(40) === 0 ? 'ARMED' : 'DISARMED'
      };
    }

    case MSP_COMMANDS.MSP_RAW_IMU: {
      if (payload.length < 18) return null;
      return {
        accX: view.getInt16(0, true),
        accY: view.getInt16(2, true),
        accZ: view.getInt16(4, true),
        gyroX: view.getInt16(6, true),
        gyroY: view.getInt16(8, true),
        gyroZ: view.getInt16(10, true),
        magX: view.getInt16(12, true),
        magY: view.getInt16(14, true),
        magZ: view.getInt16(16, true)
      };
    }

    case MSP_COMMANDS.MSP_RAW_GPS: {
      if (payload.length < 18) return null;
      const fixEnum = ['No Fix', '2D Fix', '3D Fix'];
      return {
        gpsFix: fixEnum[view.getUint8(0)] || 'Unknown',
        numSat: view.getUint8(1),
        lat: view.getUint32(2, true) / 10000000,
        lon: view.getUint32(6, true) / 10000000,
        alt: view.getUint16(10, true),
        groundSpeed: view.getUint16(12, true),
        groundCourse: view.getUint16(14, true) / 10,
        pdop: view.getUint16(16, true) / 100
      };
    }

    case MSP_COMMANDS.MSP_ATTITUDE: {
      if (payload.length < 6) return null;
      return {
        roll: view.getInt16(0, true) / 10,
        pitch: view.getInt16(2, true) / 10,
        yaw: view.getInt16(4, true)
      };
    }

    case MSP_COMMANDS.MSP_ALTITUDE: {
      if (payload.length < 6) return null;
      return {
        estimatedAltitude: view.getInt32(0, true) / 100, // convert cm to m
        varioSpeed: view.getInt16(4, true) // cm/s
      };
    }

    case MSP_COMMANDS.MSP_ANALOG: {
      if (payload.length < 7) return null;
      return {
        legacyBatteryVoltage: view.getUint8(0) / 10,
        mAhDrawn: view.getUint16(1, true),
        rssi: view.getUint16(3, true),
        amperage: view.getInt16(5, true) / 100,
        batteryVoltage: payload.length >= 9 ? view.getUint16(7, true) / 100 : view.getUint8(0) / 10
      };
    }

    case MSP_COMMANDS.MSP_BUILD_INFO: {
      if (!payload || payload.length === 0) return null;
      let str = '';
      for (let i = 0; i < payload.length; i++) {
        const b = payload[i];
        if (b === 0) break;
        str += String.fromCharCode(b);
      }
      const text = str.trim();
      if (!text) return null;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          return {
            date: String(parsed.date ?? ''),
            hash: String(parsed.hash ?? ''),
            apm: String(parsed.apm ?? ''),
            rc: String(parsed.rc ?? ''),
            imu: String(parsed.imu ?? ''),
            baro: String(parsed.baro ?? ''),
            raw: text
          };
        }
      } catch {
        // Legacy non-JSON MSP_BUILD_INFO fallback
      }
      return { date: text, hash: '', apm: '', rc: '', imu: '', baro: '', raw: text };
    }

    case MSP_COMMANDS.MSP_UID: {
      if (!payload || payload.length === 0) {
        return { deviceSerial: 'UNKNOWN', isUnknown: true };
      }
      let str = '';
      for (let i = 0; i < payload.length; i++) {
        const b = payload[i];
        if (b === 0) break;
        str += String.fromCharCode(b);
      }
      const cleaned = str.replace(/[\r\n\t ]+$/g, '').trim();
      const serial = cleaned || 'UNKNOWN';
      return {
        deviceSerial: serial,
        isUnknown: serial === 'UNKNOWN'
      };
    }

    case MSP_COMMANDS.MSP_RC: {
      if (payload.length < 2) return null;
      const count = Math.floor(payload.length / 2);
      const channels = [];
      for (let i = 0; i < count; i++) {
        channels.push(view.getUint16(i * 2, true));
      }
      const aux6Pwm = channels.length >= 10 ? channels[9] : null;
      return {
        channels,
        aux6Pwm,
        aux6High: aux6Pwm != null ? aux6Pwm >= 1650 : null
      };
    }

    case MSP_COMMANDS.MSP_RU_VIDEO_INFO: {
      if (payload.length < 2) return null;
      return {
        bitrateKbps: view.getUint16(0, true)
      };
    }

    case MSP_COMMANDS.MSP_RU_CUSTOM_MESSAGE: {
      if (payload.length === 0) return { message: "(No message / queue empty)" };

      // 0xFD 0x08 UWB 实时状态、XY 定位与校准进度（契约 uwb-gui-cmd31-v1，20 字节 LE）
      if (payload.length >= 20 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x08) {
        return decodeUwbStatusPayload(payload);
      }

      // 0xFD 0x09 UWB 基站坐标表下行（<BBBB + count * <Bhh，count <= 8）
      if (payload.length >= 4 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x09) {
        return decodeUwbAnchorsPayload(payload);
      }

      // 0xFD 0x0A 飞控 3D 惯导融合估计遥测（20 字节 LE，<BBBBhhhhhhHh，10-15 Hz）
      if (payload.length >= 20 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x0A) {
        return decodeIns3dStatusPayload(payload);
      }

      // 0xFD 0x07 具身控制动作状态回执（契约 er2-embodied-cmd31-v2 Rev 2，向下兼容 v1 12B）：
      // v1 (12B LE): <BBBBhhhh: magic(0xFD), subtype(0x07), skill_id(u8), state_flags(u8),
      //              rem_x(i16 cm), rem_y(i16 cm), rem_z(i16 cm), rem_yaw_ddeg(i16 0.1°)
      // v2 (20B LE, state_flags & 0x80): 追加 <BBhhh:
      //              action_seq(u8), fault_flags(u8, 0=OK),
      //              vx_body_cms(i16 +前/-后), vy_body_cms(i16 +左/-右), vz_body_cms(i16 +上/-下)
      // state = state_flags & 0x0F:
      //   0=IDLE, 1=RUNNING, 2=ARRIVED, 3=STOPPED, 4=REJECTED,
      //   5=SETTLED_RESIDUAL, 6=STALLED_BLOCKED, 7=SENSOR_DEGRADED, 8=DIVERGING, 9=TIMED_OUT
      // flags: 0x10=ARMED, 0x20=LOW_AGL_GUARD, 0x40=DWELL_VERIFIED, 0x80=EXT_V2_PRESENT
      if (payload.length >= 12 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x07) {
        const skillId = view.getUint8(2);
        const stateFlags = view.getUint8(3);
        const stateCode = stateFlags & 0x0F;
        const STATE_NAMES = [
          'IDLE',
          'RUNNING',
          'ARRIVED',
          'STOPPED',
          'REJECTED',
          'SETTLED_RESIDUAL',
          'STALLED_BLOCKED',
          'SENSOR_DEGRADED',
          'DIVERGING',
          'TIMED_OUT'
        ];
        const hasV2 = payload.length >= 20 && (stateFlags & 0x80) !== 0;
        const faultFlags = hasV2 ? view.getUint8(13) : null;
        return {
          isEr2ActionStatus: true,
          protocolVersion: hasV2 ? 2 : 1,
          skillId,
          stateFlags,
          stateCode,
          state: STATE_NAMES[stateCode] || `UNKNOWN_${stateCode}`,
          armed: (stateFlags & 0x10) !== 0,
          lowAglGuard: (stateFlags & 0x20) !== 0 || (faultFlags != null && (faultFlags & 0x80) !== 0),
          dwellVerified: (stateFlags & 0x40) !== 0,
          remXCm: view.getInt16(4, true),
          remYCm: view.getInt16(6, true),
          remZCm: view.getInt16(8, true),
          remYawDdeg: view.getInt16(10, true),
          remYawDeg: view.getInt16(10, true) / 10,
          actionSeq: hasV2 ? view.getUint8(12) : null,
          faultFlags,
          vxBodyCms: hasV2 ? view.getInt16(14, true) : null,
          vyBodyCms: hasV2 ? view.getInt16(16, true) : null,
          vzBodyCms: hasV2 ? view.getInt16(18, true) : null
        };
      }

      // 0xFD 0x06 目标 Track ID 锁定状态回执（契约 target-select-lock-v1 + er2-embodied-cmd31-v1，8 字节 LE）：
      // <BBBBHH: magic(0xFD), subtype(0x06), flags, active_mode, selected_track_id(u16), lost_ms(u16)
      // active_mode: 0=NONE, 1=YAW_TRACK, 2=FLIGHT_FOLLOW, 3=RANGE_HOLD, 4=BOX_MODE,
      //              5=NAV_POS, 6=YAW_TURN, 7=TIMED_VEL, 8=LANDING
      if (payload.length >= 8 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x06) {
        const flags = view.getUint8(2);
        const activeMode = view.getUint8(3);
        const ACTIVE_MODE_NAMES = [
          'NONE',
          'YAW_TRACK',
          'FLIGHT_FOLLOW',
          'RANGE_HOLD',
          'BOX_MODE',
          'NAV_POS',
          'YAW_TURN',
          'TIMED_VEL',
          'LANDING'
        ];
        return {
          isTargetLockStatus: true,
          selected: (flags & 0x01) !== 0,
          visible: (flags & 0x02) !== 0,
          holding: (flags & 0x04) !== 0,
          activeCtrl: (flags & 0x08) !== 0,
          activeMode,
          activeModeName: ACTIVE_MODE_NAMES[activeMode] || `MODE_${activeMode}`,
          selectedTrackId: view.getUint16(4, true),
          lostMs: view.getUint16(6, true)
        };
      }

      // 0xFD 0x05 教学 PID 箱体模式状态回传（18 字节 LE，兼容 v1 与 v2 纯航向契约 box-yaw-track-v2）：
      // v2 (version=2 / flags&0x20): <BBBBhhhhHhh -> targetYaw, actualYaw (0.01 deg), yawRateCmd, actualYawRate (0.01 deg/s), idleThrottleUs, errXPx, yawErr (0.01 deg)
      if (payload.length >= 18 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x05) {
        const flags = view.getUint8(2);
        const version = view.getUint8(3);
        const yawOnly = version >= 2 || (flags & 0x20) !== 0;
        const base = {
          isBoxModeStatus: true,
          version,
          yawOnly,
          boxOn: (flags & 0x01) !== 0,
          armed: (flags & 0x02) !== 0,
          hasVisualTarget: (flags & 0x04) !== 0,
          manualYawMode: (flags & 0x08) !== 0,
          manualXyMode: (flags & 0x08) !== 0,
          pidApplied: (flags & 0x10) !== 0,
          idleThrottleUs: view.getUint16(12, true),
          errXPx: view.getInt16(14, true)
        };
        if (yawOnly) {
          return {
            ...base,
            targetYawDeg: view.getInt16(4, true) / 100,
            actualYawDeg: view.getInt16(6, true) / 100,
            yawRateCmdDps: view.getInt16(8, true) / 100,
            actualYawRateDps: view.getInt16(10, true) / 100,
            yawErrDeg: view.getInt16(16, true) / 100
          };
        }
        return {
          ...base,
          targetRollDeg: view.getInt16(4, true) / 100,
          targetPitchDeg: view.getInt16(6, true) / 100,
          actualRollDeg: view.getInt16(8, true) / 100,
          actualPitchDeg: view.getInt16(10, true) / 100,
          errYPx: view.getInt16(16, true)
        };
      }

      // 0xFD 0x04 实时电机状态回传（契约 cmd31-motor-telemetry v2）：
      // 4 字节头 + N * uint16 LE (ESC PWM μs，0xFFFF 表示该通道不可用)
      // flags: bit0=armed (1=已解锁), bit1=data_valid (1=有效)
      if (payload.length >= 4 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x04) {
        const flags = view.getUint8(2);
        const motorCount = view.getUint8(3);
        if (motorCount <= 16 && payload.length >= 4 + motorCount * 2) {
          const motors = [];
          for (let i = 0; i < motorCount; i++) {
            const pwm = view.getUint16(4 + i * 2, true);
            motors.push(pwm === 0xFFFF ? null : pwm);
          }
          return {
            isMotorStatus: true,
            armed: (flags & 0x01) !== 0,
            valid: (flags & 0x02) !== 0,
            motorCount,
            motors
          };
        }
      }

      // 机端跟踪判断：0xFD 0x01 是偏航跟踪。不是 YOLO（0xFE），也不是文本。
      // flags bit0=开关 bit1=有行人 bit2=本拍已调用 APMControllerSpeed
      // turn：人在画面右侧 +1，左侧 -1，死区 0
      // axis：0=水平 x cm/s，1=水平 y cm/s，2=偏航速率 deg/s（speed 字段同一位置）
      if (payload.length >= 11 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x03) {
        const flags = view.getUint8(2);
        return {
          isRangeHoldStatus: true,
          enabled: (flags & 0x01) !== 0,
          fresh: (flags & 0x02) !== 0,
          commanded: (flags & 0x04) !== 0,
          hasRef: (flags & 0x08) !== 0,
          speedXCmS: view.getInt16(3, true),
          sizeErrPx: view.getInt16(5, true),
          refPx: view.getUint16(7, true),
          curPx: view.getUint16(9, true)
        };
      }

      // 0xFD 0x02 是平移跟踪，17 字节：左右/上下、y/z 速度、两轴像素偏差、宽高。
      if (payload.length >= 17 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x02) {
        const flags = view.getUint8(2);
        return {
          isFlightTrackStatus: true,
          enabled: (flags & 0x01) !== 0,
          fresh: (flags & 0x02) !== 0,
          commanded: (flags & 0x04) !== 0,
          pan: view.getInt8(3),
          vert: view.getInt8(4),
          speedYCmS: view.getInt16(5, true),
          speedZCmS: view.getInt16(7, true),
          errorXPx: view.getInt16(9, true),
          errorYPx: view.getInt16(11, true),
          frameWidth: view.getUint16(13, true),
          frameHeight: view.getUint16(15, true)
        };
      }

      if (payload.length >= 11 && view.getUint8(0) === 0xFD && view.getUint8(1) === 0x01) {
        const flags = view.getUint8(2);
        return {
          isTrackStatus: true,
          enabled: (flags & 0x01) !== 0,
          fresh: (flags & 0x02) !== 0,
          commanded: (flags & 0x04) !== 0,
          turn: view.getInt8(3),
          speedCmS: view.getInt16(4, true),
          axis: view.getUint8(6),
          errorPx: view.getInt16(7, true),
          frameWidth: view.getUint16(9, true)
        };
      }

      // Helper to parse YOLO targets from a buffer starting at offset
      const parseYoloTargets = (startOffset) => {
        const targets = [];
        let curr = startOffset;
        while (curr + 15 <= payload.length) {
          if (view.getUint8(curr) !== 0xFE) break;
          // Determine if 17-byte (with trackId) or 15-byte target
          const hasTrackId = (curr + 17 <= payload.length) && (curr + 17 === payload.length || view.getUint8(curr + 17) === 0xFE || curr + 32 <= payload.length || curr + 34 <= payload.length);
          const targetId = view.getUint16(curr + 1, true);
          const classId = view.getUint16(curr + 3, true);
          const confidence = view.getUint16(curr + 5, true);
          const x1 = view.getUint16(curr + 7, true);
          const y1 = view.getUint16(curr + 9, true);
          const x2 = view.getUint16(curr + 11, true);
          const y2 = view.getUint16(curr + 13, true);
          const trackId = hasTrackId ? view.getUint16(curr + 15, true) : targetId;

          targets.push({
            isYolo: true,
            id: targetId,
            targetId,
            classId,
            confidence,
            x1,
            y1,
            x2,
            y2,
            trackId
          });

          curr += hasTrackId ? 17 : 15;
        }
        return targets;
      };

      // Check if payload starts directly with 0xFE or with a length byte followed by 0xFE
      if (payload.length >= 15 && view.getUint8(0) === 0xFE) {
        const targets = parseYoloTargets(0);
        if (targets.length > 0) {
          return targets.length === 1 ? targets[0] : targets;
        }
      } else if (payload.length >= 16 && view.getUint8(1) === 0xFE) {
        const targets = parseYoloTargets(1);
        if (targets.length > 0) {
          return targets.length === 1 ? targets[0] : targets;
        }
      }

      const length = view.getUint8(0);
      const textDecoder = new TextDecoder();
      const stringData = textDecoder.decode(payload.slice(1, 1 + length));
      const rawHex = Array.from(payload).map(b => b.toString(16).padStart(2, '0')).join(' ');
      console.log(`[CMD31] Non-YOLO payload (len=${payload.length}): ${rawHex}`);
      return {
        length,
        message: stringData,
        rawHex
      };
    }

    default:
      return null;
  }
};
