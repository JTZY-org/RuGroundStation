// Pure (React-independent) ER 2 embodied control state machine core.
// Handles Tool Call -> CMD 31 dispatch, 0xFD 0x07 ARRIVED/STOPPED/REJECTED awaiting,
// coordinate annotations extraction, E-Stop (0xCF), and Pilot Override preemption.

import {
  ER2_ACTION_STATES,
  ER2_CLOSURE_THRESHOLDS,
  ER2_SYSTEM_INSTRUCTION,
  ER2_TOOL_DECLARATIONS,
  ER2_VERDICTS,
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
  toHex
} from './er2Protocol.js';
import { runVerifiedMotionAction } from './er2ActionVerifier.js';
import {
  DEFAULT_ER2_BASE_URL,
  DEFAULT_ER2_REST_MODEL,
  generateEr2Content
} from './geminiEr2Client.js';

export const AGENT_PHASES = {
  IDLE: 'IDLE',
  THINKING: 'THINKING',
  EXECUTING: 'EXECUTING',
  WAITING_ARRIVAL: 'WAITING_ARRIVAL',
  OBSERVING: 'OBSERVING',
  COMPLETED: 'COMPLETED',
  STOPPED: 'STOPPED',
  ERROR: 'ERROR'
};

// Waiter manager for 0xFD 0x07 action receipts
export class Er2ActionWaiter {
  constructor() {
    this.pending = null;
  }

  waitForReceipt({
    expectedSkillId = null,
    timeoutMs = 15000,
    signal = null,
    preActionSeq = null,
    requireFreshEpoch = false,
    minArrivalElapsedMs = 0
  } = {}) {
    this.cancel('superseded');
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let settled = false;
      let sawRunning = false;
      let sawFreshSeq = false;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        if (this.pending?.finish === finish) this.pending = null;
        resolve({ ...outcome, elapsedMs: Date.now() - startedAt });
      };

      const onAbort = () => {
        finish({ status: 'ABORTED', reason: 'aborted_by_pilot_or_estop' });
      };

      const timer = setTimeout(() => {
        finish({ status: 'TIMEOUT', reason: `等待 0xFD 0x07 回执超时 (${timeoutMs}ms)` });
      }, timeoutMs);

      if (signal) {
        if (signal.aborted) {
          finish({ status: 'ABORTED', reason: 'aborted_before_wait' });
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending = {
        expectedSkillId,
        finish,
        onReceipt: (receipt) => {
          if (!receipt || !receipt.isEr2ActionStatus) return;

          // v2 action_seq epoch filter: ignore stale packets belonging to the previous command
          if (receipt.protocolVersion === 2 && receipt.actionSeq != null && preActionSeq != null) {
            if (receipt.actionSeq === preActionSeq) {
              if (receipt.stateCode !== ER2_ACTION_STATES.STOPPED && receipt.stateCode !== ER2_ACTION_STATES.REJECTED) {
                return;
              }
            } else {
              sawFreshSeq = true;
            }
          }

          if (expectedSkillId != null && receipt.skillId !== expectedSkillId && receipt.skillId !== 0) {
            // Allow safety/preemption terminal states from any skill (e.g. 0xCF override)
            if (
              receipt.stateCode !== ER2_ACTION_STATES.STOPPED &&
              receipt.stateCode !== ER2_ACTION_STATES.REJECTED &&
              receipt.stateCode !== ER2_ACTION_STATES.SENSOR_DEGRADED &&
              receipt.stateCode !== ER2_ACTION_STATES.DIVERGING
            ) {
              return;
            }
          }

          if (receipt.lowAglGuard && expectedSkillId !== 0xB0 && expectedSkillId !== 0xCB) {
            finish({ status: 'LOW_AGL_GUARD', receipt, reason: '超声波近地保护 (<25cm) 触发' });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.RUNNING) {
            sawRunning = true;
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.ARRIVED) {
            const elapsed = Date.now() - startedAt;
            // v1 stale ARRIVED guard: if no v2 fresh seq and no RUNNING seen yet within minArrivalElapsedMs, ignore stale burst
            if (requireFreshEpoch && !sawFreshSeq && !sawRunning && elapsed < minArrivalElapsedMs) {
              return;
            }
            finish({ status: 'ARRIVED', receipt });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.SETTLED_RESIDUAL) {
            finish({ status: 'SETTLED_RESIDUAL', receipt, reason: '机端稳态残差收敛退出 (SETTLED_RESIDUAL)' });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.STALLED_BLOCKED) {
            finish({ status: 'STALLED_BLOCKED', receipt, reason: '机端检测到受阻停滞并已刹停 (STALLED_BLOCKED)' });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.SENSOR_DEGRADED) {
            const flagNames = [];
            const ff = receipt.faultFlags ?? 0;
            if (ff & 0x02) flagNames.push('FAILSAFE_OR_DISARM');
            if (ff & 0x04) flagNames.push('ACCEL_CLIPPED');
            if (ff & 0x80) flagNames.push('SONAR_LOW_AGL');
            const detail = flagNames.length ? flagNames.join('/') : 'UNKNOWN';
            finish({ status: 'SENSOR_DEGRADED', receipt, reason: `机端硬熔断已刹停 (SENSOR_DEGRADED: ${detail})` });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.DIVERGING) {
            finish({ status: 'DIVERGING', receipt, reason: '机端检测到误差发散并已刹停 (DIVERGING)' });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.TIMED_OUT) {
            finish({ status: 'TIMED_OUT', receipt, reason: '机端动态动作超时并已刹停 (TIMED_OUT)' });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.STOPPED) {
            finish({ status: 'STOPPED', receipt, reason: '机端动作已急停 (STOPPED)' });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.REJECTED) {
            finish({ status: 'REJECTED', receipt, reason: '机端拒绝执行该动作 (REJECTED)' });
            return;
          }

          if (receipt.stateCode === ER2_ACTION_STATES.IDLE && sawRunning) {
            finish({ status: 'ARRIVED', receipt, reason: '动作已回归 IDLE' });
          }
        }
      };
    });
  }

  onActionStatus(receipt) {
    if (this.pending) {
      this.pending.onReceipt(receipt);
    }
  }

  cancel(reason = 'cancelled') {
    if (this.pending) {
      this.pending.finish({ status: 'ABORTED', reason });
    }
  }
}

// Strip old inlineData images from prior turns so we never re-upload stale JPEGs
export function stripInlineImagesFromHistory(contents = []) {
  return (contents || []).map((turn) => {
    if (!turn || !Array.isArray(turn.parts)) return turn;
    const filtered = turn.parts.filter((p) => !p?.inlineData);
    return {
      ...turn,
      parts: filtered.length > 0 ? filtered : [{ text: '[previous frame omitted]' }]
    };
  });
}

// Parse optional JSON point/box_2d annotations from model text or look_at_point / annotate_objects calls
export function extractEr2Annotations({ text = '', functionCalls = [] }) {
  const points = [];
  const boxes = [];

  for (const call of functionCalls || []) {
    if (call?.name === 'annotate_objects' && Array.isArray(call.args?.items)) {
      for (const item of call.args.items) {
        if (Array.isArray(item?.point) && item.point.length >= 2) {
          points.push({
            y: Number(item.point[0]),
            x: Number(item.point[1]),
            label: item.label || '目标'
          });
        }
        if (Array.isArray(item?.box_2d) && item.box_2d.length >= 4) {
          boxes.push({
            box_2d: item.box_2d.slice(0, 4).map(Number),
            label: item.label || '目标区域'
          });
        }
      }
    }
    if (call?.name === 'look_at_point' && Array.isArray(call.args?.point) && call.args.point.length >= 2) {
      points.push({
        y: Number(call.args.point[0]),
        x: Number(call.args.point[1]),
        label: call.args.label || `瞄准 (${call.args.mode || 'approach'})`
      });
      if (Array.isArray(call.args?.box_2d) && call.args.box_2d.length >= 4) {
        boxes.push({
          box_2d: call.args.box_2d.slice(0, 4).map(Number),
          label: call.args.label || '目标区域'
        });
      }
    }
  }

  // Also scan JSON blocks in text for {"point":[y,x],"label":...} or {"box_2d":[...],"label":...}
  if (typeof text === 'string' && (text.includes('"point"') || text.includes('"box_2d"'))) {
    const jsonBlocks = text.match(/```json\s*([\s\S]*?)```/gi) || [text];
    for (const block of jsonBlocks) {
      const cleaned = block.replace(/^```json\s*/i, '').replace(/```$/, '').trim();
      try {
        const parsed = JSON.parse(cleaned);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of list) {
          if (Array.isArray(item?.point) && item.point.length >= 2) {
            points.push({ y: Number(item.point[0]), x: Number(item.point[1]), label: item.label || 'ER2 点位' });
          }
          if (Array.isArray(item?.box_2d) && item.box_2d.length >= 4) {
            boxes.push({ box_2d: item.box_2d.slice(0, 4).map(Number), label: item.label || 'ER2 框选' });
          }
        }
      } catch {
        // Ignore non-JSON prose
      }
    }
  }

  return { points, boxes };
}

export async function executeEr2ToolCall({
  call,
  sendCmd31,
  waiter,
  getSnapshot,
  captureFrame,
  allowAiTakeoff = false,
  onAnnotation,
  onVerification,
  onPhaseChange,
  signal,
  thresholds = ER2_CLOSURE_THRESHOLDS
}) {
  const name = call?.name;
  const args = call?.args || {};
  const snapshot = getSnapshot ? getSnapshot() : {};

  const runVerified = async ({ expectedSkillId, payload, cmdLabel }) => {
    if (onPhaseChange) onPhaseChange(AGENT_PHASES.WAITING_ARRIVAL, expectedSkillId);
    const verified = await runVerifiedMotionAction({
      toolName: name,
      args,
      expectedSkillId,
      payload,
      cmdLabel,
      sendCmd31,
      waiter,
      getSnapshot,
      captureFrame,
      signal,
      thresholds
    });
    const out = { cmdHex: toHex(payload), ...verified };
    if (onVerification) {
      onVerification({ toolName: name, skillId: expectedSkillId, updatedAt: Date.now(), ...out });
    }
    return out;
  };

  if (name === 'annotate_objects') {
    const items = Array.isArray(args.items) ? args.items : [];
    const points = [];
    const boxes = [];
    for (const item of items) {
      if (Array.isArray(item?.point) && item.point.length >= 2) {
        points.push({ y: Number(item.point[0]), x: Number(item.point[1]), label: item.label || '目标' });
      }
      if (Array.isArray(item?.box_2d) && item.box_2d.length >= 4) {
        boxes.push({ box_2d: item.box_2d.slice(0, 4).map(Number), label: item.label || '目标区域' });
      }
    }
    if (onAnnotation && (points.length > 0 || boxes.length > 0)) {
      onAnnotation({ points, boxes, updatedAt: Date.now() });
    }
    return { ok: true, status: 'ANNOTATED', count: points.length, skipReobserve: true };
  }

  if (name === 'get_drone_state') {
    const frame = captureFrame ? captureFrame() : null;
    return {
      ok: true,
      telemetry: snapshot,
      hasFrame: Boolean(frame?.base64),
      frame
    };
  }

  if (name === 'hover_stop') {
    const clearLock = Boolean(args.clear_target_lock);
    const payload = buildHoverStopPayload(clearLock);
    const sent = sendCmd31(payload, clearLock ? 'ER2 急停悬停并清锁 (CF 02)' : 'ER2 急停悬停 (CF 01)');
    return { ok: sent, cmdHex: toHex(payload), status: sent ? 'STOPPED_TO_HOVER' : 'SEND_FAILED' };
  }

  if (name === 'takeoff_hover') {
    if (!allowAiTakeoff) {
      return {
        ok: false,
        status: 'PERMISSION_DENIED',
        reason: '飞手尚未在设置中开启「允许 AI 自动起飞」开关，已拦截 0xCB 01 指令。'
      };
    }
    const payload = buildEr2TakeoffPayload(true);
    return runVerified({ expectedSkillId: 0xCB, payload, cmdLabel: 'ER2 自动解锁起飞悬停 (CB 01)' });
  }

  if (name === 'land') {
    const cancel = Boolean(args.cancel);
    const payload = buildEr2LandPayload(!cancel);
    if (cancel) {
      const sent = sendCmd31(payload, 'ER2 取消降落 (B0 00)');
      return { ok: sent, cmdHex: toHex(payload), status: sent ? 'LAND_CANCELLED' : 'SEND_FAILED' };
    }
    return runVerified({ expectedSkillId: 0xB0, payload, cmdLabel: 'ER2 自主降落 (B0 01)' });
  }

  if (name === 'move_relative_4d') {
    const payload = buildPoseRel4dPayload(args);
    return runVerified({
      expectedSkillId: 0xD9,
      payload,
      cmdLabel: `ER2 4D位移 fwd=${args.forward_cm || 0} left=${args.left_cm || 0} up=${args.up_cm || 0} yaw=${args.yaw_cw_deg || 0}° (D9)`
    });
  }

  if (name === 'set_altitude') {
    const payload = buildSetAltitudePayload(args.alt_cm);
    return runVerified({ expectedSkillId: 0xD2, payload, cmdLabel: `ER2 目标定高 ${args.alt_cm}cm (D2)` });
  }

  if (name === 'yaw_turn') {
    const payload = buildYawTurnPayload(args.mode, args.angle_deg, args.max_rate_dps);
    if (args.mode === 'stop') {
      const sent = sendCmd31(payload, 'ER2 停止偏航转向 (D7 00)');
      return { ok: sent, cmdHex: toHex(payload), status: sent ? 'YAW_STOPPED' : 'SEND_FAILED' };
    }
    return runVerified({
      expectedSkillId: 0xD7,
      payload,
      cmdLabel: `ER2 偏航转向 ${args.mode} ${args.angle_deg}° (D7)`
    });
  }

  if (name === 'timed_velocity') {
    const payload = buildTimedVelocityPayload(args);
    const durMs = Math.max(50, Math.min(3000, Math.round(Number(args.duration_ms) || 500)));
    return runVerified({
      expectedSkillId: 0xD8,
      payload,
      cmdLabel: `ER2 定时速度 fwd=${args.forward_cms || 0} left=${args.left_cms || 0} up=${args.up_cms || 0} yaw=${args.yaw_cw_dps || 0} ${durMs}ms (D8)`
    });
  }

  if (name === 'look_at_point') {
    const frameFlipped = Boolean(snapshot?.frameFlipped);
    const payload = buildLookAtPointPayload({ ...args, frameFlipped });
    if (onAnnotation && Array.isArray(args.point) && args.point.length >= 2) {
      onAnnotation({
        points: [{ y: Number(args.point[0]), x: Number(args.point[1]), label: args.label || `瞄准 (${args.mode})` }],
        boxes: Array.isArray(args.box_2d) && args.box_2d.length >= 4
          ? [{ box_2d: args.box_2d.slice(0, 4).map(Number), label: args.label || '目标区域' }]
          : [],
        updatedAt: Date.now()
      });
    }
    if (args.mode === 'lock_track') {
      const sent = sendCmd31(payload, `ER2 画面对准 ${args.mode} pt=[${args.point?.[0]},${args.point?.[1]}] (DA)`);
      if (!sent) return { ok: false, status: 'SEND_FAILED' };
      // Lock & track runs continuously on RK3566 at 33Hz/200Hz; return immediately after issuing.
      return { ok: true, cmdHex: toHex(payload), status: 'TRACKING_ENGAGED' };
    }
    return runVerified({
      expectedSkillId: 0xDA,
      payload,
      cmdLabel: `ER2 画面对准 ${args.mode} pt=[${args.point?.[0]},${args.point?.[1]}] (DA)`
    });
  }

  if (name === 'adjust_track_distance') {
    const payload = buildRangeAdjustPayload(args.mode, args.value);
    const sent = sendCmd31(payload, `ER2 跟踪调距 ${args.mode}=${args.value} (D4)`);
    return { ok: sent, cmdHex: toHex(payload), status: sent ? 'APPLIED' : 'SEND_FAILED' };
  }

  if (name === 'control_gimbal') {
    const payload = buildGimbalActionPayload(args);
    const sent = sendCmd31(payload, `ER2 云台 ${args.mode} pitch=${args.pitch_deg || 0}° laser=${args.laser || 'keep'} (DB)`);
    return { ok: sent, cmdHex: toHex(payload), status: sent ? 'APPLIED' : 'SEND_FAILED' };
  }

  return { ok: false, status: 'UNKNOWN_TOOL', reason: `未知工具: ${name}` };
}

// Run one multi-step ReAct task loop against REST gemini-robotics-er-2-preview
export async function runEr2RestTask({
  prompt,
  history = [],
  config,
  sendCmd31,
  waiter,
  getSnapshot,
  captureFrame,
  onEvent,
  onAnnotation,
  onVerification,
  onPhaseChange,
  signal,
  maxSteps = 8,
  thresholds = ER2_CLOSURE_THRESHOLDS,
  fetchImpl = globalThis.fetch
}) {
  const contents = stripInlineImagesFromHistory(history);
  const capStart = performance.now();
  const initialFrame = captureFrame ? captureFrame() : null;
  const captureMs = Math.round(performance.now() - capStart);
  const frameKb = initialFrame?.base64 ? Math.round((initialFrame.base64.length * 3) / 4 / 1024) : 0;
  const initialSnap = getSnapshot ? getSnapshot() : {};

  const userParts = [
    {
      text: `${prompt}\n\n[Current Telemetry]\n${JSON.stringify(initialSnap)}`
    }
  ];
  if (initialFrame?.base64) {
    userParts.push({
      inlineData: {
        mimeType: initialFrame.mimeType || 'image/jpeg',
        data: initialFrame.base64
      }
    });
  }
  contents.push({ role: 'user', parts: userParts });

  let finalReply = '';
  let compensationRetriesUsed = 0;
  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) {
      if (onPhaseChange) onPhaseChange(AGENT_PHASES.STOPPED, 0);
      return { status: 'STOPPED', contents, finalReply };
    }

    if (onPhaseChange) onPhaseChange(AGENT_PHASES.THINKING, 0);
    const res = await generateEr2Content({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl || DEFAULT_ER2_BASE_URL,
      model: config.model || DEFAULT_ER2_REST_MODEL,
      contents,
      systemInstruction: ER2_SYSTEM_INSTRUCTION,
      toolDeclarations: ER2_TOOL_DECLARATIONS,
      thinkingBudget: config.thinkingBudget,
      signal,
      fetchImpl
    });

    if (signal?.aborted) {
      if (onPhaseChange) onPhaseChange(AGENT_PHASES.STOPPED, 0);
      return { status: 'STOPPED', contents, finalReply };
    }

    // Preserve exact model content (including thoughtSignature)
    contents.push(res.modelContent);

    const ann = extractEr2Annotations({ text: res.text, functionCalls: res.functionCalls });
    if ((ann.points.length > 0 || ann.boxes.length > 0) && onAnnotation) {
      onAnnotation({ ...ann, updatedAt: Date.now() });
    }

    if (res.text) {
      finalReply = res.text;
      if (onEvent) {
        onEvent({
          kind: 'assistant',
          text: res.text,
          step: step + 1,
          metrics: {
            apiMs: res.apiMs,
            captureMs: step === 0 ? captureMs : undefined,
            frameKb: step === 0 ? frameKb : undefined,
            thoughtsTokens: res.usage?.thoughtsTokenCount ?? 0,
            totalTokens: res.usage?.totalTokenCount ?? 0
          }
        });
      }
    }

    if (!res.functionCalls.length) {
      if (onPhaseChange) onPhaseChange(AGENT_PHASES.COMPLETED, 0);
      return { status: 'COMPLETED', contents, finalReply };
    }

    const responseParts = [];
    let shouldHalt = false;
    let haltReason = '';
    let allSkipReobserve = true;

    for (const call of res.functionCalls) {
      if (signal?.aborted) {
        shouldHalt = true;
        haltReason = 'aborted';
        break;
      }
      if (onPhaseChange) onPhaseChange(AGENT_PHASES.EXECUTING, 0);
      if (onEvent) {
        onEvent({
          kind: 'tool_call',
          name: call.name,
          args: call.args || {},
          step: step + 1,
          metrics: {
            apiMs: res.apiMs,
            captureMs: step === 0 ? captureMs : undefined,
            frameKb: step === 0 ? frameKb : undefined,
            thoughtsTokens: res.usage?.thoughtsTokenCount ?? 0
          }
        });
      }

      const toolResult = await executeEr2ToolCall({
        call,
        sendCmd31,
        waiter,
        getSnapshot,
        captureFrame,
        allowAiTakeoff: Boolean(config.allowAiTakeoff),
        onAnnotation,
        onVerification,
        onPhaseChange,
        signal,
        thresholds
      });

      const { frame: explicitFrame, skipReobserve, ...cleanResult } = toolResult;
      if (!skipReobserve) allSkipReobserve = false;

      // Track bounded compensation retry budget for soft non-arrivals
      const isSoftRetryable =
        toolResult.verdict === ER2_VERDICTS.SETTLED_RESIDUAL ||
        toolResult.verdict === ER2_VERDICTS.VISUAL_UNVERIFIED ||
        toolResult.verdict === ER2_VERDICTS.TELEMETRY_MISMATCH;
      if (isSoftRetryable) {
        compensationRetriesUsed += 1;
        if (compensationRetriesUsed > (thresholds.maxCompensationRetries ?? 2)) {
          cleanResult.retry_budget_exhausted = true;
          cleanResult.actionHint = 'ABORT_AND_NOTIFY_PILOT';
        }
      } else if (toolResult.verdict === ER2_VERDICTS.VERIFIED_ARRIVED) {
        compensationRetriesUsed = 0;
      }

      if (onEvent) onEvent({ kind: 'tool_result', name: call.name, result: cleanResult, step: step + 1 });

      responseParts.push({
        functionResponse: {
          name: call.name,
          response: cleanResult
        }
      });

      if (toolResult.status === 'ABORTED') {
        shouldHalt = true;
        haltReason = toolResult.reason || 'aborted';
        break;
      }
      if (toolResult.isSafetyFault) {
        // Stop remaining queued tool calls in this turn so ER 2 can immediately report the safety fault
        break;
      }
    }

    if (shouldHalt || signal?.aborted) {
      if (onPhaseChange) onPhaseChange(AGENT_PHASES.STOPPED, 0);
      return { status: 'STOPPED', reason: haltReason, contents, finalReply };
    }

    if (allSkipReobserve) {
      // Pure visual annotation completed; no physical motion occurred, so skip re-uploading another JPEG!
      contents.push({ role: 'user', parts: responseParts });
      continue;
    }

    // Observe fresh frame + telemetry after executing physical tools so ER 2 sees the physical result
    // Strip stale images from earlier turns before attaching the fresh post-action frame
    for (let i = 0; i < contents.length; i++) {
      if (Array.isArray(contents[i]?.parts)) {
        const noImg = contents[i].parts.filter((p) => !p?.inlineData);
        contents[i] = { ...contents[i], parts: noImg.length ? noImg : [{ text: '[previous frame omitted]' }] };
      }
    }
    if (onPhaseChange) onPhaseChange(AGENT_PHASES.OBSERVING, 0);
    const freshFrame = captureFrame ? captureFrame() : null;
    const freshSnap = getSnapshot ? getSnapshot() : {};
    responseParts.push({
      text: `[Post-Action Telemetry]\n${JSON.stringify(freshSnap)}`
    });
    if (freshFrame?.base64) {
      responseParts.push({
        inlineData: {
          mimeType: freshFrame.mimeType || 'image/jpeg',
          data: freshFrame.base64
        }
      });
    }

    contents.push({ role: 'user', parts: responseParts });
  }

  if (onPhaseChange) onPhaseChange(AGENT_PHASES.COMPLETED, 0);
  return { status: 'MAX_STEPS_REACHED', contents, finalReply };
}
