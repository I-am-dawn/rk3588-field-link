import { SERVICE_UUID, CONTROL_UUID, STATE_UUID, INFO_UUID, DIAGNOSTIC_UUID, OP,
  decodeInfo, decodeState, decodeDiagnostic, encodeCommand, confirmCommand, RESULT_MESSAGES } from './protocol.js';

// The shared server lease expires after three seconds. Disable local actions
// earlier if a background suspension or a slow read prevented renewal.
const STATE_TTL_MS = 2000;

export class VehicleControl {
  constructor({ server, valid = () => true, onChange = () => {}, onFatal = () => {}, onProgress = () => {}, timeoutMs = 3000,
    now = () => performance.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = id => clearTimeout(id) }) {
    Object.assign(this, { server, valid, onChange, onFatal, onProgress, timeoutMs, now, setTimer, clearTimer });
    this.closed = false; this.busy = false; this.foreground = true; this.stopRequested = 0;
    this.visibilityGeneration = 0; this.readGeneration = -1; this.stateAt = -Infinity;
    this.pendingOperation = null;
    this.info = null; this.state = null; this.message = ''; this.moving = false;
    this.diagnostic = null; this.diagnosticAt = null; this.diagnosticMode = 'pending';
    this.lastAction = null;
  }
  get available() { return !this.closed && this.valid(); }
  get stateFresh() {
    const age = this.now() - this.stateAt;
    return this.available && this.foreground && this.readGeneration === this.visibilityGeneration &&
      this.state !== null && age >= 0 && age <= STATE_TTL_MS;
  }
  emit() { if (this.available) this.onChange({ info:this.info, state:this.state, busy:this.busy, message:this.message,
    diagnostic:this.diagnostic, diagnosticMode:this.diagnosticMode, diagnosticAt:this.diagnosticAt, lastAction:this.lastAction }); }
  async operation(action, timeoutMs = this.timeoutMs) {
    if (!this.available) throw new Error('蓝牙连接已断开');
    let timer;
    const task = Promise.resolve().then(() => {
      if (!this.available) throw new Error('蓝牙连接已断开');
      return action();
    });
    this.pendingOperation = task;
    const settled = () => { if (this.pendingOperation === task) this.pendingOperation = null; };
    task.then(settled, settled);
    const timeout = new Promise((_, reject) => { timer = this.setTimer(() => {
      this.closed = true;
      this.state = null;
      this.onFatal('蓝牙操作超时，请重新连接', task);
      try { this.server.disconnect(); } catch {}
      reject(new Error('蓝牙操作超时，请重新连接'));
    }, timeoutMs); });
    try {
      const result = await Promise.race([task, timeout]);
      if (!this.available) throw new Error('蓝牙连接已失效');
      return result;
    } finally { this.clearTimer(timer); }
  }
  async initialize() {
    const service = await this.operation(() => this.server.getPrimaryService(SERVICE_UUID));
    this.service = service;
    this.serviceFound = true;
    const info = await this.operation(() => service.getCharacteristic(INFO_UUID));
    this.info = decodeInfo(await this.operation(() => info.readValue()));
    this.stateCharacteristic = await this.operation(() => service.getCharacteristic(STATE_UUID));
    this.commandCharacteristic = await this.operation(() => service.getCharacteristic(CONTROL_UUID));
    if (typeof this.commandCharacteristic.writeValueWithResponse !== 'function') throw new Error('浏览器不支持可靠蓝牙写入，请更新 Google Chrome');
    this.onProgress('请完成系统蓝牙配对或授权');
    if (!await this.refresh({initial:true})) throw this.lastError || new Error('无法读取板端控制状态');
    try {
      this.diagnosticCharacteristic = await this.operation(() => service.getCharacteristic(DIAGNOSTIC_UUID));
      this.diagnosticMode = 'available';
      await this.refreshDiagnostic();
    } catch (error) {
      if (!this.available) throw error;
      // A legacy board has no diagnostic characteristic. Do not infer any
      // management capability or manufacture park/fault state.
      this.diagnosticMode = error?.name === 'NotFoundError' || error?.message === 'unknown characteristic' ? 'absent' : 'error';
      this.diagnostic = null; this.diagnosticAt = null;
    }
    return this;
  }
  async read(timeoutMs) {
    const started = this.now(), generation = this.visibilityGeneration;
    const value = decodeState(await this.operation(() => this.stateCharacteristic.readValue(), timeoutMs));
    if (!value.owns || value.token !== this.state?.token) {
      this.moving = false; this.lastAction = null; this.stopRequested = 0;
    }
    this.state = value;
    this.stateAt = started;
    this.readAt = this.now();
    this.readGeneration = generation;
    return value;
  }
  async refresh({initial = false} = {}) {
    if (!this.available || this.busy || !this.foreground) return false;
    this.busy = true;
    try {
      await this.read(initial ? 30000 : this.timeoutMs);
      this.message = this.state.result === 4 && this.state.owns ? '当前操作繁忙，请查看车辆状态' : '';
      return true;
    }
    catch (error) { this.state = null; this.lastError = error; this.message = error.message; return false; }
    finally { this.busy = false; this.emit(); this.drainStop(); }
  }
  async refreshDiagnostic() {
    if (!this.available || this.busy || !this.foreground || !this.diagnosticCharacteristic) return false;
    this.busy = true;
    try {
      await this.readDiagnostic();
      return true;
    } catch (error) {
      this.diagnostic = null; this.diagnosticAt = null; this.diagnosticMode = 'error';
      this.message = error.message || '车辆状态读取失败';
      return false;
    } finally { this.busy = false; this.emit(); this.drainStop(); }
  }
  async readDiagnostic() {
    const raw = await this.operation(() => this.diagnosticCharacteristic.readValue());
    this.diagnostic = decodeDiagnostic(raw); this.diagnosticAt = this.now();
    this.diagnosticMode = 'available';
  }
  async send(op, payload = {}, queuedStop = 0) {
    // A gesture belongs to the lease displayed when it started. A preflight
    // state read can return a new token; never replay that gesture on it.
    const token = this.state?.token, generation = this.visibilityGeneration;
    const releasing = op === OP.STOP && queuedStop === token;
    if (!this.available || !token || !this.state.owns || (!releasing && !this.stateFresh)) return false;
    if (this.busy) {
      if (op === OP.STOP) this.stopRequested = token;
      return false;
    }
    this.busy = true; this.message = '';
    if (op === OP.STOP) this.stopRequested = 0;
    this.emit();
    try {
      // A confirmed read also carries the next sequence/challenge. Reuse it
      // briefly for movement instead of paying two state reads for every frame.
      const reusable = op === OP.MOVE && this.state?.healthy && this.state.owns && this.state.token &&
        this.now() - this.readAt >= 0 && this.now() - this.readAt <= 80;
      const state = reusable ? this.state : await this.read();
      if (!state.owns || state.token !== token || this.now() - this.stateAt > STATE_TTL_MS) {
        this.message = '控制权已变更，请重新操作';
        return false;
      }
      if (this.stopRequested && op === OP.MOVE) return false;
      if (op === OP.MOVE && !state.healthy) throw new Error('板端状态不可用，请稍后重试');
      if (op === OP.PWM && !(state.pwmPresent && state.pwmEnabled && state.pwmHz === 45 && state.level !== null))
        throw new Error('灯光状态不可用');
      if ([OP.PARK, OP.FAULT_RESET, OP.RESTART].includes(op) && this.diagnosticMode !== 'available')
        throw new Error('板端未提供此功能');
      let bytes, sentPayload;
      const sent = await this.operation(async () => {
        // Resolve held input at the actual write boundary. A release or STOP
        // during a slow state read must not dispatch an obsolete MOVE.
        if (op !== OP.STOP && (generation !== this.visibilityGeneration || !this.foreground)) return false;
        if (op === OP.MOVE && this.stopRequested) return false;
        sentPayload = typeof payload === 'function' ? payload() : payload;
        if (op === OP.MOVE && !sentPayload) return false;
        if (this.now() - this.readAt > 200) throw new Error('请求已过期，请重新操作');
        bytes = encodeCommand(op, state, sentPayload);
        await this.commandCharacteristic.writeValueWithResponse(bytes);
        return true;
      });
      if (!sent) return false;
      if ([OP.PARK, OP.FAULT_RESET, OP.RESTART].includes(op)) {
        this.lastAction = {op, seq:new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint16(2,true),
          ...(op === OP.PARK ? {on:Boolean(sentPayload.on)} : {})};
      }
      // Restart tears down the HTTP web process. A state read immediately
      // after the GATT write can fail even though the trigger was accepted.
      if (op === OP.RESTART) {
        this.message = '已触发重启，结果待确认';
        return true;
      }
      if (op === OP.MOVE) this.moving = Boolean(sentPayload.v || sentPayload.w);
      else if (op === OP.STOP || op === OP.POWER) this.moving = false;
      const actual = await this.read();
      if (!confirmCommand(actual, bytes, sentPayload)) throw new Error(RESULT_MESSAGES[actual.result] || '当前状态与请求不一致，请重新读取');
      // The joystick can remain continuously busy; refresh diagnostics inside
      // the same serialized GATT transaction so the safety status cannot starve.
      if (op === OP.MOVE && !this.stopRequested && this.diagnosticCharacteristic &&
          (this.diagnosticAt === null || this.now() - this.diagnosticAt >= 250)) {
        try { await this.readDiagnostic(); }
        catch (error) {
          this.diagnostic = null; this.diagnosticAt = null; this.diagnosticMode = 'error';
          throw error;
        }
      }
      if ([OP.PARK, OP.FAULT_RESET, OP.RESTART].includes(op)) {
        this.lastAction = {op, seq:new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength).getUint16(2,true),
          ...(op === OP.PARK ? {on:Boolean(sentPayload.on)} : {})};
      }
      this.message = op === OP.MOVE ? '' : this.lastAction?.seq === actual.seq && this.lastAction?.op === op
        ? '请求已发送，等待板端确认' : '设置已确认';
      return true;
    } catch (error) {
      this.message = error.message;
      this.state = null;
      // Stop renewing movement immediately on any failed or unconfirmed command.
      this.moving = false;
      return false;
    } finally {
      this.busy = false; this.emit();
      this.drainStop();
    }
  }
  drainStop() {
    const token = this.stopRequested;
    this.stopRequested = 0;
    // A release requested just before going into the background still needs
    // to stop the original owner. send() verifies that token again after IO.
    if (token && token === this.state?.token) void this.send(OP.STOP, {}, token);
  }
  move(payload) { return this.send(OP.MOVE, payload); }
  stop() { this.moving = false; return this.send(OP.STOP); }
  setPower(on) { return this.send(OP.POWER, {on}); }
  setLevel(level) { return this.send(OP.PWM, {level}); }
  setPark(on) { return this.send(OP.PARK, {on}); }
  clearFault() { return this.send(OP.FAULT_RESET); }
  restart() { return this.send(OP.RESTART); }
  setForeground(visible) {
    if (this.foreground !== visible) this.visibilityGeneration++;
    this.foreground = visible;
  }
  close() { this.closed = true; this.stopRequested = 0; this.moving = false; this.state = null;
    this.diagnostic = null; this.diagnosticAt = null; }
}
