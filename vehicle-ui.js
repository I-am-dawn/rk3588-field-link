const BRIGHTNESS_LABELS = ['关', '弱', '强'];
const MOTION_INTERVAL_MS = 60;
const OWNER = ['未知','空闲','手动','跟随','路线','导航','自动'];
const REASON = ['正常','车辆状态未知或已过期','已驻车','故障锁存','急停锁存','网关限制运动','操作处理中','重启状态待确认'];
const ACTION_RESULT = ['等待确认','处理中','已确认','失败','结果未知，请检查状态','请求被拒绝','已触发重启，结果待确认'];

export class VehicleUI {
  constructor(getConnection) {
    this.getConnection = getConnection;
    this.$ = id => document.getElementById(id);
    this.view = {status:'idle', info:null, state:null};
    this.driving = false; this.timer = null; this.nx = 0; this.ny = 0; this.pointer = null;
    this.motionGeneration = 0;
    this.pumpTimer = null; this.lastMotionStartedAt = -Infinity;
    this.keys = new Set(); this.brightnessGesture = false;
    this.bind();
  }
  get connection() { return this.getConnection(); }
  get control() { return this.connection.control; }
  diagnosticFresh() {
    const v = this.view, d = v.diagnostic;
    return Boolean(v.diagnosticMode === 'available' && d?.fresh && d.ageMs !== null &&
      Number.isFinite(v.diagnosticAt) && performance.now() >= v.diagnosticAt &&
      d.ageMs + (performance.now() - v.diagnosticAt) <= 1500);
  }
  canDrive() {
    return Boolean(this.view.status === 'ready' && (this.view.info?.capabilities & 1) &&
      this.view.state?.healthy && this.view.state.owns &&
      this.diagnosticFresh() && this.view.diagnostic.motionAllowed &&
      !document.hidden && this.connection.foreground && this.control?.available);
  }
  render(value) {
    this.view = value;
    const $ = this.$;
    if (value.status !== 'ready' || !value.info) {
      $('vehicle-controls').hidden = true;
      if (['error','connection-only'].includes(value.status)) $('connection-message').textContent = value.message;
      else if (value.status === 'checking') $('connection-message').textContent = value.message || '正在读取设备能力…';
      return;
    }
    $('vehicle-controls').hidden = false;
    const state = value.state;
    const enabled = this.canDrive();
    const caps = value.info.capabilities;
    $('motion-controls').hidden = !(caps & 1);
    $('pwm-controls').hidden = !(caps & 4);
    $('joystick').setAttribute('aria-disabled', String(!enabled));
    $('speed-limit').disabled = !enabled || value.busy;
    $('vehicle-stop').disabled = !this.control?.available || document.hidden || !this.connection.foreground;
    $('motion-state').textContent = state
      ? `请求速度：v=${state.v.toFixed(2)} m/s　ω=${state.w.toFixed(2)} rad/s`
      : '请求速度：未知';
    const d = value.diagnostic, fresh = this.diagnosticFresh();
    $('vehicle-diagnostic').textContent = fresh
      ? `控制：${OWNER[d.owner]} · ${REASON[d.reason]}${d.fault ? ` · 故障 0x${d.faultBits.toString(16).toUpperCase()}` : ''} · 底盘参考 v=${d.vRef.toFixed(2)} m/s ω=${d.wRef.toFixed(2)} rad/s`
      : value.diagnosticMode === 'absent' ? '板端未提供驻车及故障状态，禁止行驶' : '车辆状态：未知或已过期';
    const park = $('vehicle-park');
    park.textContent = fresh && d.parked ? '解除停车（暂不可用）' : '停车';
    park.classList.toggle('active', Boolean(fresh && d.parked));
    park.disabled = !fresh || d.parked || d.managementBusy || value.busy || !state?.owns || document.hidden || !this.connection.foreground;
    $('vehicle-fault-reset').disabled = !fresh || !d.fault || !d.parked || d.estop || d.managementBusy || state?.active !== false ||
      value.busy || !state?.owns || document.hidden || !this.connection.foreground;
    // Existing board services cannot safely revoke a delayed restart or unpark.
    $('vehicle-restart').disabled = true;
    $('vehicle-restart').title = '当前板端服务无法保证安全停稳，暂不可用';
    const last = value.lastAction;
    $('management-message').textContent = last
      ? fresh && d.actionSeq === last.seq && d.actionOp === last.op
        ? `操作${ACTION_RESULT[d.actionResult]}${d.actionResult === 2 && last.op === 6 ? '，请检查驻车状态' : ''}`
        : '操作结果尚未确认'
      : value.diagnosticMode === 'absent' ? '当前板端不支持驻车、清故障及重启控制'
        : fresh && d.fault && !d.parked ? '清故障前请先停车驻车'
        : '解除停车与重启暂不可用';
    const pwmReady = Boolean(state?.owns && !document.hidden && this.connection.foreground &&
      state.pwmPresent && state.pwmEnabled && state.pwmHz === 45 && state.level !== null &&
      (fresh ? d.pwmReady : value.diagnosticMode === 'absent' && state.healthy));
    $('brightness').disabled = !pwmReady || Boolean(value.busy);
    if (!this.brightnessGesture) {
      $('brightness-value').textContent = pwmReady ? BRIGHTNESS_LABELS[state.level] : '未知';
      $('brightness').setAttribute('aria-valuetext', pwmReady ? BRIGHTNESS_LABELS[state.level] : '未知');
      if (pwmReady) $('brightness').value = String(state.level);
    }
    $('vehicle-message').textContent = value.message || (!state?.healthy ? '当前不能行驶，请查看车辆状态' : !state.owns ? '其他客户端正在控制' : '');
    if (!enabled && this.driving) void this.clearMovement(true);
  }
  connectionChanged(phase) {
    if (!['connected','suspended'].includes(phase)) {
      void this.clearMovement(false); this.$('vehicle-controls').hidden = true;
    }
  }
  clearMovement(sendStop) {
    const wasDriving = this.driving;
    this.motionGeneration += 1;
    this.driving = false; this.nx = this.ny = 0; this.keys.clear(); this.pointer = null;
    clearInterval(this.timer); this.timer = null;
    clearTimeout(this.pumpTimer); this.pumpTimer = null; this.lastMotionStartedAt = -Infinity;
    this.$('joystick-knob').style.transform = 'translate(0px,0px)';
    return sendStop && wasDriving && this.control?.available ? this.control.stop() : Promise.resolve(false);
  }
  push() {
    if (!this.driving || !this.canDrive()) { void this.clearMovement(false); return; }
    if (this.control.busy) return;
    const wait = MOTION_INTERVAL_MS - (performance.now() - this.lastMotionStartedAt);
    if (wait > 0) { this.schedulePush(wait); return; }
    this.lastMotionStartedAt = performance.now();
    const generation = this.motionGeneration;
    const control = this.control;
    void control.move(() => {
      if (!this.driving || generation !== this.motionGeneration || !this.canDrive()) return null;
      const vmax = Number(this.$('speed-limit').value) / 100;
      return {v:-this.ny*vmax, w:-this.nx*this.view.info.wmax,
        mag:Math.min(1,Math.hypot(this.nx,this.ny)), vmax};
    }).then(ok => {
      // Busy/cancelled work is not an input release. An older completion also
      // cannot clear a newer touch. Unknown/failed writes still stop motion.
      if (!ok && this.driving && generation === this.motionGeneration &&
          (!control.available || !control.state?.healthy || !control.state.owns)) void this.clearMovement(false);
      if (ok && this.driving && generation === this.motionGeneration) {
        this.schedulePush(Math.max(0, MOTION_INTERVAL_MS - (performance.now() - this.lastMotionStartedAt)));
      }
    });
  }
  schedulePush(delay) {
    if (this.pumpTimer !== null) return;
    this.pumpTimer = setTimeout(() => { this.pumpTimer = null; this.push(); }, delay);
  }
  begin() {
    if (!this.canDrive()) return;
    this.driving = true; this.push();
    if (!this.timer) this.timer = setInterval(() => this.push(), MOTION_INTERVAL_MS);
  }
  movePointer(event) {
    if (!this.driving || this.pointer !== event.pointerId) return;
    event.preventDefault();
    const rect = this.$('joystick').getBoundingClientRect();
    const radius = rect.width * .34;
    let dx = event.clientX - rect.left - rect.width/2;
    let dy = event.clientY - rect.top - rect.height/2;
    const length = Math.hypot(dx,dy);
    if (length > radius) { dx *= radius/length; dy *= radius/length; }
    this.nx = dx/radius; this.ny = dy/radius;
    this.$('joystick-knob').style.transform = `translate(${dx}px,${dy}px)`;
  }
  formTarget(event) { return event.target instanceof Element && event.target.closest('input,select,button,textarea,[contenteditable="true"]'); }
  applyKeys() {
    const keys = this.keys;
    this.nx = (keys.has('d') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('a') || keys.has('ArrowLeft') ? 1 : 0);
    this.ny = (keys.has('s') || keys.has('ArrowDown') ? 1 : 0) - (keys.has('w') || keys.has('ArrowUp') ? 1 : 0);
    const length = Math.hypot(this.nx,this.ny);
    if (length > 1) { this.nx /= length; this.ny /= length; }
    if (!this.nx && !this.ny) { void this.clearMovement(true); return; }
    this.begin();
  }
  bind() {
    const $ = this.$;
    $('joystick').addEventListener('pointerdown', event => {
      if (!this.canDrive() || this.pointer !== null || (event.pointerType === 'mouse' && event.button !== 0)) return;
      this.motionGeneration += 1;
      event.preventDefault(); this.pointer = event.pointerId; this.keys.clear();
      $('joystick').setPointerCapture(event.pointerId);
      this.driving = true; this.movePointer(event); this.begin();
    });
    $('joystick').addEventListener('pointermove', event => this.movePointer(event));
    for (const name of ['pointerup','pointercancel','lostpointercapture']) $('joystick').addEventListener(name, event => {
      if (this.pointer === event.pointerId) void this.clearMovement(true);
    });
    window.addEventListener('keydown', event => {
      if (this.formTarget(event)) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (!['w','a','s','d','ArrowUp','ArrowDown','ArrowLeft','ArrowRight',' '].includes(key)) return;
      event.preventDefault();
      if (key === ' ') { void this.clearMovement(false); if (this.canDrive()) void this.control.stop(); return; }
      if (!this.canDrive() || this.pointer !== null) return;
      this.keys.add(key); this.applyKeys();
    });
    window.addEventListener('keyup', event => {
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (!this.keys.has(key)) return;
      event.preventDefault(); this.keys.delete(key);
      if (this.keys.size) this.applyKeys(); else void this.clearMovement(true);
    });
    window.addEventListener('focusin', event => { if (this.formTarget(event)) void this.clearMovement(true); });
    window.addEventListener('blur', () => { void this.clearMovement(true); });
    $('speed-limit').addEventListener('input', () => { $('speed-value').textContent = `${(Number($('speed-limit').value)/100).toFixed(2)} m/s`; });
    $('vehicle-stop').addEventListener('click', () => { void this.clearMovement(false); if (this.control?.available) void this.control.stop(); });
    $('vehicle-park').addEventListener('click', async () => {
      if ($('vehicle-park').disabled || !this.diagnosticFresh()) return;
      void this.clearMovement(false);
      if (this.control?.available) await this.control.setPark(true);
      void this.control?.refreshDiagnostic();
    });
    $('vehicle-fault-reset').addEventListener('click', async () => {
      if ($('vehicle-fault-reset').disabled || !this.diagnosticFresh()) return;
      if (!window.confirm('先驻车再清除故障，完成后仍保持驻车。确认继续？')) return;
      void this.clearMovement(false);
      if (this.control?.available) await this.control.clearFault();
      void this.control?.refreshDiagnostic();
    });
    $('brightness').addEventListener('pointerdown', () => { this.brightnessGesture = true; });
    $('brightness').addEventListener('input', () => {
      this.brightnessGesture = true;
      const label = BRIGHTNESS_LABELS[Number($('brightness').value)];
      $('brightness-value').textContent = `${label}（预览）`;
      $('brightness').setAttribute('aria-valuetext', label);
    });
    $('brightness').addEventListener('change', () => {
      this.brightnessGesture = false;
      if (this.control?.available) void this.control.setLevel(Number($('brightness').value));
    });
    $('brightness').addEventListener('pointercancel', () => { this.brightnessGesture = false; this.render(this.view); });
    setInterval(() => { if (!this.driving && !document.hidden) void this.control?.refresh(); }, 1000);
    setInterval(() => {
      if (document.hidden || !this.control?.available) return;
      if (!this.diagnosticFresh() && this.driving && this.view.diagnosticMode === 'available') {
        void this.clearMovement(true);
      }
      void this.control.refreshDiagnostic?.();
    }, 250);
  }
}
