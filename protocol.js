export const SERVICE_UUID = '7d4c0001-6e5a-4d27-a6e3-4d2b7b0f3588';
export const CONTROL_UUID = '7d4c0002-6e5a-4d27-a6e3-4d2b7b0f3588';
export const STATE_UUID = '7d4c0003-6e5a-4d27-a6e3-4d2b7b0f3588';
export const INFO_UUID = '7d4c0004-6e5a-4d27-a6e3-4d2b7b0f3588';
export const DIAGNOSTIC_UUID = '7d4c0006-6e5a-4d27-a6e3-4d2b7b0f3588';
export const OP = Object.freeze({ MOVE: 1, STOP: 2, POWER: 3, PWM: 4, PARK: 5, FAULT_RESET: 6, RESTART: 7 });
export const RESULT_MESSAGES = Object.freeze({
  2: '控制请求无效', 3: '板端控制服务不可用', 4: '其他客户端正在控制',
  5: '执行未确认，请重新读取状态', 6: '请求已过期，请重新操作',
});

function view(value) {
  const result = value instanceof DataView ? value : new DataView(
    value.buffer || value, value.byteOffset || 0, value.byteLength);
  if (result.byteLength !== 20 || result.getUint8(0) !== 1) throw new Error('蓝牙控制协议不兼容');
  return result;
}
function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name}超出范围`);
  return value;
}

export function decodeInfo(value) {
  const v = view(value);
  const identity = Array.from({ length: 6 }, (_, i) => v.getUint8(i + 2).toString(16).padStart(2, '0')).join('').toUpperCase();
  if (identity !== '4CA38F7EF732') throw new Error('设备身份不匹配，控制未开放');
  const capabilities = v.getUint8(1);
  if (capabilities & ~7) throw new Error('设备能力格式不兼容');
  const result = { identity, capabilities, vmax: v.getUint16(8, true) / 1000,
    wmax: v.getUint16(10, true) / 1000, defaultVmax: v.getUint16(12, true) / 1000,
    pwmHz: v.getUint16(14, true), windowSeconds: v.getUint16(16, true),
    vmin: v.getUint16(18, true) / 1000 };
  if (result.vmin !== .1 || result.vmax !== .6 || result.wmax !== 1.2 || result.defaultVmax !== .2 || result.pwmHz !== 45) {
    throw new Error('设备控制参数不兼容');
  }
  return Object.freeze(result);
}

export function decodeState(value) {
  const v = view(value);
  const flags = v.getUint8(2);
  const level = v.getUint8(3);
  if (v.getUint8(1) > 6 || (level > 2 && level !== 255)) throw new Error('控制状态格式无效');
  return Object.freeze({ result: v.getUint8(1), healthy: Boolean(flags & 1), owns: Boolean(flags & 2),
    active: Boolean(flags & 4), powerPresent: Boolean(flags & 8), powerOn: Boolean(flags & 16),
    pwmPresent: Boolean(flags & 32), pwmEnabled: Boolean(flags & 64), hasResult: Boolean(flags & 128),
    level: level === 255 ? null : level, token: v.getUint32(4, true), seq: v.getUint16(8, true),
    v: v.getInt16(10, true) / 1000, w: v.getInt16(12, true) / 1000,
    pwmHz: v.getUint16(14, true), challenge: v.getUint32(16, true) });
}

export function decodeDiagnostic(value) {
  const v = view(value), flags = v.getUint8(1);
  const owner = v.getUint8(2), reason = v.getUint8(3), result = v.getUint8(16), action = v.getUint8(17);
  if ((flags & 0x80) || owner > 6 || reason > 7 || result > 6 ||
      (action && ![OP.PARK, OP.FAULT_RESET, OP.RESTART].includes(action)) || v.getUint16(18, true)) {
    throw new Error('车辆诊断状态格式无效');
  }
  const age = v.getUint16(12, true);
  return Object.freeze({fresh:Boolean(flags & 1), parked:Boolean(flags & 2), fault:Boolean(flags & 4),
    estop:Boolean(flags & 8), motionAllowed:Boolean(flags & 16), pwmReady:Boolean(flags & 32),
    managementBusy:Boolean(flags & 64), owner, reason, faultBits:v.getUint32(4, true),
    vRef:v.getInt16(8, true) / 1000, wRef:v.getInt16(10, true) / 1000,
    ageMs:age === 65535 ? null : age, actionSeq:v.getUint16(14, true), actionResult:result, actionOp:action});
}

export function encodeCommand(op, state, payload = {}) {
  if (!state.owns || !state.token) throw new Error('其他客户端正在控制');
  const bytes = new Uint8Array(20);
  const v = new DataView(bytes.buffer);
  v.setUint8(0, 1); v.setUint8(1, op);
  v.setUint16(2, (state.seq % 65535) + 1, true);
  v.setUint32(4, integer(state.token, 1, 0xffffffff, '会话'), true);
  v.setUint32(8, integer(state.challenge, 0, 0xffffffff, '时序'), true);
  if (op === OP.MOVE) {
    const linear = integer(Math.round(payload.v * 1000), -600, 600, '速度');
    const angular = integer(Math.round(payload.w * 1000), -1200, 1200, '转向');
    const mag = integer(Math.round(payload.mag * 1000), 0, 1000, '摇杆');
    const vmax = integer(Math.round(payload.vmax * 1000), 100, 600, '限速');
    if (Math.abs(linear) > vmax) throw new Error('速度超过所选限速');
    v.setInt16(12, linear, true); v.setInt16(14, angular, true);
    v.setUint16(16, mag, true); v.setUint16(18, vmax, true);
  } else if (op === OP.POWER) {
    if (typeof payload.on !== 'boolean') throw new Error('电源设置无效');
    v.setUint8(12, Number(payload.on));
  } else if (op === OP.PWM) {
    v.setUint8(12, integer(payload.level, 0, 2, '亮度档位'));
  } else if (op === OP.PARK) {
    if (typeof payload.on !== 'boolean') throw new Error('停车状态无效');
    v.setUint8(12, Number(payload.on));
  } else if (![OP.STOP, OP.FAULT_RESET, OP.RESTART].includes(op)) throw new Error('未知控制指令');
  return bytes;
}

export function confirmCommand(value, bytes, payload = {}) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if ((!value.healthy && v.getUint8(1) === OP.MOVE) || !value.owns || !value.hasResult || value.result !== 1 ||
      value.token !== v.getUint32(4, true) || value.seq !== v.getUint16(2, true)) return false;
  switch (v.getUint8(1)) {
    case OP.MOVE: return Math.abs(value.v - payload.v) <= .0011 && Math.abs(value.w - payload.w) <= .0011 &&
      (!(payload.v || payload.w) || value.active);
    case OP.STOP: return value.v === 0 && value.w === 0 && !value.active;
    case OP.POWER: return value.powerPresent && value.powerOn === payload.on;
    case OP.PWM: return value.pwmPresent && value.pwmEnabled && value.pwmHz === 45 && value.level === payload.level;
    // Result 1 for a management command is acceptance only. Completion is read separately.
    case OP.PARK:
    case OP.FAULT_RESET:
    case OP.RESTART: return true;
    default: return false;
  }
}
