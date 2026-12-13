// ER 2 Embodied Control Protocol (Contract: er2-embodied-cmd31-v2, backward-compatible with v1)
// All payloads are Little-Endian (<) inside MSP CMD 31 (0x1F).

export const ER2_ACTION_STATES = {
  IDLE: 0,
  RUNNING: 1,
  ARRIVED: 2,
  STOPPED: 3,
  REJECTED: 4,
  SETTLED_RESIDUAL: 5,
  STALLED_BLOCKED: 6,
  SENSOR_DEGRADED: 7,
  DIVERGING: 8,
  TIMED_OUT: 9
};

export const ER2_STATE_LABELS = {
  IDLE: '空闲',
  RUNNING: '执行中',
  ARRIVED: '已到位',
  STOPPED: '已急停',
  REJECTED: '被拒绝',
  SETTLED_RESIDUAL: '稳态残差收敛',
  STALLED_BLOCKED: '受阻停滞',
  SENSOR_DEGRADED: '传感器退化',
  DIVERGING: '误差发散',
  TIMED_OUT: '动作超时'
};

// Byte 13 fault_flags bitmap polarity (0x00 = ALL HEALTHY, bit=1 = fault active; bit0 reserved)
export const ER2_FAULT_FLAGS = {
  FAILSAFE_OR_DISARM: 0x02,
  ACCEL_CLIPPED: 0x04,
  VEL_HIGH: 0x08,
  ATT_TILTED: 0x10,
  POS_STALLED: 0x20,
  POS_DIVERGING: 0x40,
  SONAR_LOW_AGL: 0x80
};

export const ER2_VERDICTS = {
  VERIFIED_ARRIVED: 'VERIFIED_ARRIVED',
  SETTLED_RESIDUAL: 'SETTLED_RESIDUAL',
  VISUAL_UNVERIFIED: 'VISUAL_UNVERIFIED',
  TELEMETRY_MISMATCH: 'TELEMETRY_MISMATCH',
  POST_ARRIVAL_DRIFT: 'POST_ARRIVAL_DRIFT',
  STALLED_BLOCKED: 'STALLED_BLOCKED',
  SENSOR_DEGRADED: 'SENSOR_DEGRADED',
  DIVERGING_ABORT: 'DIVERGING_ABORT',
  LOW_AGL_GUARD: 'LOW_AGL_GUARD',
  TIMED_OUT: 'TIMED_OUT',
  STOPPED: 'STOPPED',
  REJECTED: 'REJECTED',
  ABORTED: 'ABORTED'
};

export const ER2_VERDICT_LABELS = {
  VERIFIED_ARRIVED: '已交叉验证到位',
  SETTLED_RESIDUAL: '稳态残差收敛',
  VISUAL_UNVERIFIED: '视觉未证实',
  TELEMETRY_MISMATCH: '遥测位移矛盾',
  POST_ARRIVAL_DRIFT: '到位后漂移急停',
  STALLED_BLOCKED: '受阻停滞急停',
  SENSOR_DEGRADED: '传感器退化急停',
  DIVERGING_ABORT: '误差发散急停',
  LOW_AGL_GUARD: '近地保护触发',
  TIMED_OUT: '动作超时',
  STOPPED: '已急停',
  REJECTED: '机端拒绝',
  ABORTED: '已中断'
};

export const ER2_SAFETY_FAULT_VERDICTS = new Set([
  ER2_VERDICTS.POST_ARRIVAL_DRIFT,
  ER2_VERDICTS.STALLED_BLOCKED,
  ER2_VERDICTS.SENSOR_DEGRADED,
  ER2_VERDICTS.DIVERGING_ABORT,
  ER2_VERDICTS.LOW_AGL_GUARD
]);

export const ER2_CLOSURE_THRESHOLDS = {
  postVerifyDelayMs: 220,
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

export const ER2_SKILL_LABELS = {
  0x00: '无',
  0xB0: '自主降落',
  0xCB: '自动起飞',
  0xCF: '急停悬停',
  0xD1: '水平位移/偏航跟踪',
  0xD2: '目标定高',
  0xD3: '平移视觉跟随',
  0xD4: '定距调节',
  0xD6: '目标锁框',
  0xD7: '航向转向',
  0xD8: '定时速度',
  0xD9: '4D 相对位姿',
  0xDA: '画面点位对准',
  0xDB: '云台俯仰'
};

export const clamp = (val, min, max) => {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
};

export const i16Le = (n) => {
  const v = Math.max(-32768, Math.min(32767, Math.round(n))) & 0xffff;
  return [v & 0xff, (v >> 8) & 0xff];
};

export const u16Le = (n) => {
  const v = Math.max(0, Math.min(65535, Math.round(n))) & 0xffff;
  return [v & 0xff, (v >> 8) & 0xff];
};

export const toHex = (bytes) =>
  bytes.map((b) => (b & 0xff).toString(16).toUpperCase().padStart(2, '0')).join(' ');

// 0xCB (<BB, 2B): 1=解锁自动起飞悬停, 0=紧急上锁
export const buildEr2TakeoffPayload = (takeoff = true) => [0xCB, takeoff ? 0x01 : 0x00];

// 0xB0 (<BB, 2B): 1=50cm/s 自主降落触地 2s 自锁, 0=取消降落并刹停下降
export const buildEr2LandPayload = (start = true) => [0xB0, start ? 0x01 : 0x00];

// 0xCF (<BB, 2B): 1=急停悬停锁 YawHold, 2=急停悬停并解除 0xD6 目标锁定
export const buildHoverStopPayload = (clearTargetLock = false) => [0xCF, clearTargetLock ? 0x02 : 0x01];

// 0xD2 (<Bh, 3B): 目标定高 20..400cm (+Z 上升)
export const buildSetAltitudePayload = (altCm) => {
  const clamped = Math.round(clamp(altCm, 20, 400));
  return [0xD2, ...i16Le(clamped)];
};

// 0xD4 (4B <BBh):
// mode=02 -> ref_px (60..950)
// mode=03 -> delta_pct (-60..+100)
export const buildRangeAdjustPayload = (mode, value) => {
  if (mode === 'ref_px' || mode === 2) {
    const refPx = Math.round(clamp(value, 60, 950));
    return [0xD4, 0x02, ...i16Le(refPx)];
  }
  const deltaPct = Math.round(clamp(value, -60, 100));
  return [0xD4, 0x03, ...i16Le(deltaPct)];
};

// 0xD7 (4B <BBh / 6B <BBhH): YAW_TURN
// mode: 'stop'(0) | 'relative'(1, ±360.0°) | 'absolute'(2, 0..360° or ±180°)
// angle_deg: +CW Right, -CCW Left -> converted to 0.1° (ddeg)
// max_rate_dps: 10..60 (default 45)
export const buildYawTurnPayload = (mode = 'relative', angleDeg = 0, maxRateDps = 45) => {
  let modeByte = 0x01;
  if (mode === 'stop' || mode === 0) modeByte = 0x00;
  else if (mode === 'absolute' || mode === 2) modeByte = 0x02;

  const angleDdeg = modeByte === 0x00
    ? 0
    : Math.round(clamp(angleDeg, -360, 360) * 10);

  if (maxRateDps == null) {
    return [0xD7, modeByte, ...i16Le(angleDdeg)];
  }
  const rate = Math.round(clamp(maxRateDps, 10, 60));
  return [0xD7, modeByte, ...i16Le(angleDdeg), ...u16Le(rate)];
};

// 0xD8 (<BhhhhH, 11B): TIMED_VELOCITY
// Semantic args: forward_cms (+forward), left_cms (+left), up_cms (+up), yaw_cw_dps (+CW right), duration_ms (50..3000)
// IMPORTANT CONTRACT SIGN: 0xD8 vz_cms is +DOWN / -UP (matches APMControllerSpeed), so vz_cms = -up_cms!
export const buildTimedVelocityPayload = ({
  forward_cms = 0,
  left_cms = 0,
  up_cms = 0,
  yaw_cw_dps = 0,
  duration_ms = 500
} = {}) => {
  const vx = Math.round(clamp(forward_cms, -150, 150));
  const vy = Math.round(clamp(left_cms, -150, 150));
  const vz = Math.round(clamp(-Number(up_cms || 0), -100, 100)); // +down, -up
  const yawDdps = Math.round(clamp(yaw_cw_dps, -60, 60) * 10); // 0.1 deg/s
  const durMs = Math.round(clamp(duration_ms, 50, 3000));
  return [0xD8, ...i16Le(vx), ...i16Le(vy), ...i16Le(vz), ...i16Le(yawDdps), ...u16Le(durMs)];
};

// 0xD9 (<Bhhhh, 9B): POSE_REL_4D
// Semantic args: forward_cm (+X), left_cm (+Y), up_cm (+Z), yaw_cw_deg (+CW right)
export const buildPoseRel4dPayload = ({
  forward_cm = 0,
  left_cm = 0,
  up_cm = 0,
  yaw_cw_deg = 0
} = {}) => {
  const dx = Math.round(clamp(forward_cm, -500, 500));
  const dy = Math.round(clamp(left_cm, -500, 500));
  const dz = Math.round(clamp(up_cm, -200, 200));
  const dyawDdeg = Math.round(clamp(yaw_cw_deg, -360, 360) * 10);
  return [0xD9, ...i16Le(dx), ...i16Le(dy), ...i16Le(dz), ...i16Le(dyawDdeg)];
};

// Convert ER 2 normalized point [y, x] (0..1000) -> aircraft 0xDA (x_norm, y_norm) (0..1000).
// If the video frame sent to ER 2 was 180°-flipped, unflip back to aircraft upright coordinates.
export const er2PointToAircraftNorm = (point, frameFlipped = false) => {
  const rawY = Array.isArray(point) ? Number(point[0]) : 500;
  const rawX = Array.isArray(point) ? Number(point[1]) : 500;
  const yClamped = Math.round(clamp(rawY, 0, 1000));
  const xClamped = Math.round(clamp(rawX, 0, 1000));
  if (frameFlipped) {
    return {
      xNorm: 1000 - xClamped,
      yNorm: 1000 - yClamped
    };
  }
  return {
    xNorm: xClamped,
    yNorm: yClamped
  };
};

// 0xDA (<BBhhH, 8B): LOOK_AT_POINT
// mode: 'approach'(1, param=forward_cm 0..500)
//     | 'lock_track'(2, param=track_mask 1=yaw|2=pan|4=range)
//     | 'center_gimbal'(3, param=0)
export const buildLookAtPointPayload = ({
  point = [500, 500],
  mode = 'approach',
  forward_cm = 0,
  track_mask = 7,
  frameFlipped = false
} = {}) => {
  const { xNorm, yNorm } = er2PointToAircraftNorm(point, frameFlipped);
  let modeByte = 0x01;
  let param = 0;

  if (mode === 'lock_track' || mode === 2) {
    modeByte = 0x02;
    param = Math.round(clamp(track_mask, 0, 7));
  } else if (mode === 'center_gimbal' || mode === 3) {
    modeByte = 0x03;
    param = 0;
  } else {
    modeByte = 0x01;
    param = Math.round(clamp(forward_cm, 0, 500));
  }

  return [0xDA, modeByte, ...i16Le(xNorm), ...i16Le(yNorm), ...u16Le(param)];
};

// 0xDB (<BBhh, 6B): GIMBAL_ACTION
// mode: 'center'(0) | 'abs_deg'(1, 0.1°) | 'rel_deg'(2, 0.1°) | 'raw_pwm'(3) | 'rel_pwm'(4)
// laser: 'keep'(0, <800 keeps unchanged) | 'off'(1000) | 'on'(2000)
export const buildGimbalActionPayload = ({
  mode = 'center',
  pitch_deg = 0,
  pitch_pwm = 1500,
  laser = 'keep'
} = {}) => {
  let modeByte = 0x00;
  let pitchParam = 0;

  if (mode === 'abs_deg' || mode === 1) {
    modeByte = 0x01;
    pitchParam = Math.round(clamp(pitch_deg, -90, 90) * 10);
  } else if (mode === 'rel_deg' || mode === 2) {
    modeByte = 0x02;
    pitchParam = Math.round(clamp(pitch_deg, -90, 90) * 10);
  } else if (mode === 'raw_pwm' || mode === 3) {
    modeByte = 0x03;
    pitchParam = Math.round(clamp(pitch_pwm, 800, 2200));
  } else if (mode === 'rel_pwm' || mode === 4) {
    modeByte = 0x04;
    pitchParam = Math.round(clamp(pitch_pwm, -500, 500));
  }

  let laserPwm = 0; // <800 keeps current laser state
  if (laser === 'on') laserPwm = 2000;
  else if (laser === 'off') laserPwm = 1000;

  return [0xDB, modeByte, ...i16Le(pitchParam), ...i16Le(laserPwm)];
};

// Gemini Robotics-ER 2 Function Calling Tool Declarations
export const ER2_TOOL_DECLARATIONS = [
  {
    name: 'annotate_objects',
    description: 'Pure visual perception/highlighting tool (instant, NO drone movement). Use this whenever the pilot asks to identify, locate, or point out objects in the camera view without asking the drone or gimbal to physically move.',
    parameters: {
      type: 'OBJECT',
      properties: {
        items: {
          type: 'ARRAY',
          description: 'List of detected objects to highlight on the pilot HUD.',
          items: {
            type: 'OBJECT',
            properties: {
              label: { type: 'STRING', description: 'Short label for the object.' },
              point: {
                type: 'ARRAY',
                items: { type: 'NUMBER' },
                description: 'Normalized center point [y, x] in 0..1000.'
              },
              box_2d: {
                type: 'ARRAY',
                items: { type: 'NUMBER' },
                description: 'Optional normalized bounding box [ymin, xmin, ymax, xmax] in 0..1000.'
              }
            },
            required: ['label', 'point']
          }
        }
      },
      required: ['items']
    }
  },
  {
    name: 'get_drone_state',
    description: 'Observe the latest drone telemetry (armed, attitude, altitude, battery, active mode, locked track, 0xFD 0x07 action status), onboard YOLO detections, and a fresh 768x432 camera frame.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'hover_stop',
    description: 'Emergency or deliberate hover stop (0xCF). Immediately cancels all motion, turns, tracking, or landing and holds position and yaw.',
    parameters: {
      type: 'OBJECT',
      properties: {
        clear_target_lock: {
          type: 'BOOLEAN',
          description: 'If true, also clears the 0xD6 locked target track ID (sends 0xCF 02 instead of 0xCF 01).'
        }
      }
    }
  },
  {
    name: 'takeoff_hover',
    description: 'Arm and automatically take off to hover (0xCB 01). Only succeeds if the pilot has enabled AI takeoff permission.',
    parameters: {
      type: 'OBJECT',
      properties: {}
    }
  },
  {
    name: 'land',
    description: 'Start autonomous landing at 50cm/s with auto-disarm on touchdown (0xB0 01), or cancel an in-progress landing (0xB0 00).',
    parameters: {
      type: 'OBJECT',
      properties: {
        cancel: {
          type: 'BOOLEAN',
          description: 'Set true to cancel landing and brake descent; false (default) to start landing.'
        }
      }
    }
  },
  {
    name: 'move_relative_4d',
    description: 'Move the drone in body frame (0xD9): Stage 1 moves (forward_cm, left_cm, up_cm), Stage 2 turns yaw_cw_deg. Waits for ARRIVED receipt.',
    parameters: {
      type: 'OBJECT',
      properties: {
        forward_cm: {
          type: 'NUMBER',
          description: 'Forward/backward distance in cm (-500 to +500). Positive = Forward, Negative = Backward.'
        },
        left_cm: {
          type: 'NUMBER',
          description: 'Left/right strafe distance in cm (-500 to +500). Positive = Left, Negative = Right.'
        },
        up_cm: {
          type: 'NUMBER',
          description: 'Relative altitude change in cm (-200 to +200). Positive = Up, Negative = Down.'
        },
        yaw_cw_deg: {
          type: 'NUMBER',
          description: 'Relative yaw turn in degrees (-360 to +360). Positive = Clockwise Right, Negative = Counter-Clockwise Left.'
        }
      }
    }
  },
  {
    name: 'set_altitude',
    description: 'Command target altitude above ground in cm (0xD2, range 20..400 cm). Preempts visual tracking and waits for ARRIVED.',
    parameters: {
      type: 'OBJECT',
      properties: {
        alt_cm: {
          type: 'NUMBER',
          description: 'Target altitude in centimeters (20 to 400).'
        }
      },
      required: ['alt_cm']
    }
  },
  {
    name: 'yaw_turn',
    description: 'Rotate drone yaw smoothly (0xD7). Use mode="relative" with angle_deg=360 for a full panoramic scan.',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: {
          type: 'STRING',
          enum: ['relative', 'absolute', 'stop'],
          description: 'relative: relative turn (±360°); absolute: shortest path to heading; stop: stop turning.'
        },
        angle_deg: {
          type: 'NUMBER',
          description: 'Angle in degrees. Positive = Clockwise Right, Negative = Counter-Clockwise Left.'
        },
        max_rate_dps: {
          type: 'NUMBER',
          description: 'Maximum yaw rate in deg/s (10 to 60, default 45).'
        }
      },
      required: ['mode', 'angle_deg']
    }
  },
  {
    name: 'timed_velocity',
    description: 'Send a hardware-watchdog timed velocity command (0xD8, 50..3000 ms). Automatically brakes to hover when duration expires.',
    parameters: {
      type: 'OBJECT',
      properties: {
        forward_cms: { type: 'NUMBER', description: 'Forward speed in cm/s (-150..+150). Positive = Forward.' },
        left_cms: { type: 'NUMBER', description: 'Left strafe speed in cm/s (-150..+150). Positive = Left, Negative = Right.' },
        up_cms: { type: 'NUMBER', description: 'Vertical speed in cm/s (-100..+100). Positive = Up, Negative = Down.' },
        yaw_cw_dps: { type: 'NUMBER', description: 'Yaw rate in deg/s (-60..+60). Positive = Clockwise Right.' },
        duration_ms: { type: 'NUMBER', description: 'Duration in ms (50..3000).' }
      },
      required: ['duration_ms']
    }
  },
  {
    name: 'look_at_point',
    description: 'Aim the drone (and optionally approach, lock onboard YOLO track, or pitch gimbal) toward a normalized image point [y, x] in 0..1000 coordinates (0xDA).',
    parameters: {
      type: 'OBJECT',
      properties: {
        point: {
          type: 'ARRAY',
          items: { type: 'NUMBER' },
          description: 'Normalized image coordinates [y, x] where y is 0 (top) to 1000 (bottom) and x is 0 (left) to 1000 (right).'
        },
        mode: {
          type: 'STRING',
          enum: ['approach', 'lock_track', 'center_gimbal'],
          description: 'approach: yaw to center then fly forward_cm; lock_track: lock YOLO box at point and track; center_gimbal: yaw + gimbal pitch center.'
        },
        forward_cm: {
          type: 'NUMBER',
          description: 'For mode="approach", distance in cm (0..500) to fly forward after centering.'
        },
        track_mask: {
          type: 'NUMBER',
          description: 'For mode="lock_track", bitmask: 1=yaw, 2=pan, 4=range_hold (default 7).'
        },
        label: {
          type: 'STRING',
          description: 'Short human-readable label for the pointed object to display on the pilot video overlay.'
        },
        box_2d: {
          type: 'ARRAY',
          items: { type: 'NUMBER' },
          description: 'Optional normalized bounding box [ymin, xmin, ymax, xmax] (0..1000) to highlight on the video overlay.'
        }
      },
      required: ['point', 'mode']
    }
  },
  {
    name: 'adjust_track_distance',
    description: 'Adjust target tracking distance while range-hold tracking is active (0xD4 02/03).',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: {
          type: 'STRING',
          enum: ['ref_px', 'delta_pct'],
          description: 'ref_px: target box pixel scale (60..950); delta_pct: relative change (-60..+100, +25 moves closer).'
        },
        value: {
          type: 'NUMBER',
          description: 'Numeric value matching the chosen mode.'
        }
      },
      required: ['mode', 'value']
    }
  },
  {
    name: 'control_gimbal',
    description: 'Control camera gimbal pitch and optional laser pointer (0xDB).',
    parameters: {
      type: 'OBJECT',
      properties: {
        mode: {
          type: 'STRING',
          enum: ['center', 'abs_deg', 'rel_deg'],
          description: 'center: 1500us neutral; abs_deg: absolute pitch angle; rel_deg: relative pitch step.'
        },
        pitch_deg: {
          type: 'NUMBER',
          description: 'Pitch angle in degrees (-90..+90).'
        },
        laser: {
          type: 'STRING',
          enum: ['keep', 'on', 'off'],
          description: 'Laser pointer state (default "keep").'
        }
      },
      required: ['mode']
    }
  }
];

export const ER2_SYSTEM_INSTRUCTION = `You are the embodied flight reasoning agent for a real indoor/outdoor quadcopter (RuAPS / RK3566 NPU) controlled via RuGroundStation.
You receive 768x432 first-person camera images and live drone telemetry, and you control the drone exclusively through the declared tool functions.

Safety & Coordinate Rules:
1. Always inspect the latest image and telemetry before issuing motion commands.
2. Body-frame axes: forward_cm (+Forward/-Backward), left_cm (+Left/-Right), up_cm (+Up/-Down), yaw_cw_deg (+Clockwise Right/-Counter-Clockwise Left).
3. Image coordinates: ALWAYS pass point as [y, x] in 0..1000 (top-left is [0, 0], bottom-right is [1000, 1000]).
   - If the pilot ONLY asks to identify/find/locate objects (e.g. "识别空气净化器", "找一下空调"), call annotate_objects (instant, zero motion) — DO NOT call look_at_point or yaw_turn unless the pilot explicitly asks to aim/turn/fly toward it!
   - When calling look_at_point for physical aiming, include label and optional box_2d [ymin, xmin, ymax, xmax] so the pilot sees your visual anchor on the HUD.
4. Keep single-step motions conservative and safe (typically 30..150 cm per step) and re-observe after ARRIVED before moving further.
5. If an action returns LOW_AGL_GUARD, REJECTED, or STOPPED, do not retry blindly; explain the safety condition concisely to the pilot and hover.
6. Live telemetry is continuously synced into context via [STATE ...] lines and tool responses. Use that synced state directly for spatial estimation and closed-loop correction instead of redundantly calling get_drone_state.
7. During [CONTINUOUS_TICK] loops: refresh visual markers via annotate_objects, recompute distance/offset from the latest frame + [STATE], issue a small conservative correction only if needed (and armed), and reply in one brief sentence.
8. Closed-loop verification rules: every motion tool returns a structured verification report (verdict, residual, observed_delta, visual_check, action_hint).
   - Only treat a physical step as confirmed when verdict is VERIFIED_ARRIVED; still inspect the fresh post-action image to judge whether the semantic goal is reached.
   - On SETTLED_RESIDUAL, inspect residual + fresh image: accept if semantically close enough, otherwise issue at most 1-2 smaller compensation micro-steps (respect retry budget).
   - On VISUAL_UNVERIFIED or TELEMETRY_MISMATCH, NEVER claim the move succeeded blindly; inspect the fresh image carefully and either probe cautiously or report the discrepancy to the pilot.
   - On STALLED_BLOCKED, POST_ARRIVAL_DRIFT, DIVERGING_ABORT, SENSOR_DEGRADED, or LOW_AGL_GUARD, DO NOT retry blindly; explain the physical safety fault to the pilot and stay hovered.
9. Reply concisely in Chinese unless the pilot writes in another language.`;
