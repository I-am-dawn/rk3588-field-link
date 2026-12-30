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
  hasControl() {
    const state = this.view.state;
    return Boolean(this.view.status === 'ready' && state?.owns && state.token &&
      this.control?.available && this.control.stateFresh && this.control.state?.token === state.token);
  }
  diagnosticFresh() {
    const v = this.view, d = v.diagnostic;
    return Boolean(v.diagnosticMode === 'available' && d?.fresh && d.ageMs !== null &&
      Number.isFinite(v.diagnosticAt) && performance.now() >= v.diagnosticAt &&
      d.ageMs + (performance.now() - v.diagnosticAt) <= 1500);
  }
  canDrive() {
    return Boolean(this.hasControl() && (this.view.info?.capabilities & 1) &&
      this.view.state.healthy &&
      this.diagnosticFresh() && this.view.diagnostic.motionAllowed &&
      !document.hidden && this.connection.foreground && this.control?.available);
  }
  canReleasePark() {
    const d = this.view.diagnostic;
    return Boolean(this.hasControl() && !document.hidden && this.connection.foreground &&
      (this.view.info?.capabilities & 1) && this.diagnosticFresh() &&
      d.parked && !d.fault && !d.estop && !d.managementBusy &&
      this.view.state?.active === false && !this.view.busy && !this.control?.busy);
  }
  canPark() {
    const d = this.view.diagnostic;
    return Boolean(this.hasControl() && !document.hidden && this.connection.foreground &&
      (this.view.info?.capabilities & 1) && this.diagnosticFresh() &&
      !d.parked && !d.estop && !d.managementBusy &&
      !this.view.busy && !this.control?.busy);
  }
  canRestart() {
    const d = this.view.diagnostic;
    return Boolean(this.hasControl() && !document.hidden && this.connection.foreground &&
      (this.view.info?.capabilities & 1) && this.diagnosticFresh() &&
      d.parked && !d.estop && !d.managementBusy && this.view.state?.active === false &&
      !this.view.busy && !this.control?.busy);
  }
  render(value) {
    const oldToken = this.view.state?.token;
    this.view = value;
    const $ = this.$;
    const owner = this.hasControl() && !document.hidden && this.connection.foreground;
    if (!owner || oldToken !== value.state?.token) {
      if (this.driving) void this.clearMovement(false);
      this.brightnessGesture = false;
    }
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
    const viewer = this.control?.stateFresh && state?.owns === false && state.result === 4;
    const badge = $('control-access');
    badge.setAttribute('data-access',owner ? 'owner' : viewer ? 'viewer' : 'pending');
    badge.textContent = owner ? '本页持有控制权' : viewer ? '仅查看' : '确认控制权中';
    $('motion-controls').hidden = !(caps & 1);
    $('pwm-controls').hidden = !(caps & 4);
    $('joystick').setAttribute('aria-disabled', String(!enabled));
    $('joystick').tabIndex = enabled ? 0 : -1;
    $('speed-limit').disabled = !enabled || value.busy;
    $('motion-state').textContent = state
      ? `请求速度：v=${state.v.toFixed(2)} m/s　ω=${state.w.toFixed(2)} rad/s`
      : '请求速度：未知';
    const d = value.diagnostic, fresh = this.diagnosticFresh();
    $('vehicle-diagnostic').textContent = fresh
      ? `控制模式：${OWNER[d.owner]} · ${REASON[d.reason]}${d.fault ? ` · 故障 0x${d.faultBits.toString(16).toUpperCase()}` : ''} · 底盘参考 v=${d.vRef.toFixed(2)} m/s ω=${d.wRef.toFixed(2)} rad/s`
      : value.diagnosticMode === 'absent' ? '板端未提供驻车及故障状态，禁止行驶' : '车辆状态：未知或已过期';
    $('vehicle-fault-reset').disabled = !fresh || !d.fault || !d.parked || d.estop || d.managementBusy || state?.active !== false ||
      value.busy || !owner;
    $('vehicle-release-park').disabled = !this.canReleasePark();
    $('vehicle-park').disabled = !this.canPark();
    $('vehicle-restart').disabled = !this.canRestart();
    const last = value.lastAction;
    $('management-message').textContent = last
      ? fresh && d.actionSeq === last.seq && d.actionOp === last.op
        ? `${last.op === 5 ? (last.on === true ? '停车' : '解除驻车') : '操作'}${ACTION_RESULT[d.actionResult]}${d.actionResult === 2 && last.op === 5 ? '（软件状态）' : d.actionResult === 2 && last.op === 6 ? '，请检查驻车状态' : ''}`
        : '操作结果尚未确认'
      : value.diagnosticMode === 'absent' ? '当前板端无法确认清故障状态'
        : fresh && d.fault && !d.parked ? '清故障前请先停车驻车'
        : owner ? (fresh && !d.parked ? '可停车或清除错误码前先确认车辆已驻车。' : '清除错误码前需确认车辆已驻车。')
        : viewer ? '本页仅查看；控制权由其他页面持有。'
        : '尚未确认控制权，操作已锁定。';
    const pwmKnown = Boolean(this.control?.stateFresh && state?.pwmPresent &&
      state.pwmEnabled && state.pwmHz === 45 && state.level !== null);
    const pwmReady = owner && pwmKnown && (fresh ? d.pwmReady : value.diagnosticMode === 'absent' && state.healthy);
    $('brightness').disabled = !pwmReady || Boolean(value.busy);
    if (!pwmReady) this.brightnessGesture = false;
    if (!this.brightnessGesture) {
      $('brightness-value').textContent = pwmKnown ? BRIGHTNESS_LABELS[state.level] : '未知';
      $('brightness').setAttribute('aria-valuetext', $('brightness-value').textContent);
      if (pwmKnown) $('brightness').value = String(state.level);
    }
    $('vehicle-message').textContent = viewer ? '其他页面正在控制。对方释放后，本页将自动申请控制权。' :
      value.message || (!owner ? '正在读取状态，操作已锁定' :
        !enabled ? '当前不能行驶，请查看车辆状态' : '其他页面仅可查看数据。');
    if (!enabled && this.driving) void this.clearMovement(owner);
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
    return sendStop && wasDriving && this.hasControl() ? this.control.stop() : Promise.resolve(false);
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
      if (event.repeat) return;
      if (key === ' ') { if (this.hasControl()) { void this.clearMovement(false); void this.control.stop(); } return; }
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
    $('vehicle-release-park').addEventListener('click', async () => {
      if (!this.canReleasePark()) return;
      const token = this.view.state.token;
      if (!window.confirm('解除驻车后，自动跟随等已启用的控制可能使小车移动。确认解除驻车？')) return;
      if (!this.canReleasePark() || this.view.state.token !== token) return;
      void this.clearMovement(false);
      if (this.control?.available) await this.control.setPark(false);
      void this.control?.refreshDiagnostic();
    });
    $('vehicle-park').addEventListener('click', async () => {
      if (!this.canPark()) return;
      const token = this.view.state.token;
      if (!window.confirm('停车将清除当前运动指令并锁存驻车。确认停车？')) return;
      if (!this.canPark() || this.view.state.token !== token) return;
      void this.clearMovement(false);
      if (this.control?.available) await this.control.setPark(true);
      void this.control?.refreshDiagnostic();
    });
    $('vehicle-restart').addEventListener('click', async () => {
      if (!this.canRestart()) return;
      const token = this.view.state.token;
      if (!window.confirm('重启将重启局域网网页、视觉、雷达和控制节点，并会尝试清除故障。触发后请查看车辆状态确认结果。确认重启？')) return;
      if (!this.canRestart() || this.view.state.token !== token) return;
      void this.clearMovement(false);
      if (this.control?.available) await this.control.restart();
      void this.control?.refreshDiagnostic();
    });
    $('vehicle-fault-reset').addEventListener('click', async () => {
      if ($('vehicle-fault-reset').disabled || !this.hasControl() || !this.diagnosticFresh()) return;
      if (!window.confirm('先驻车再清除故障，完成后仍保持驻车。确认继续？')) return;
      if (!this.hasControl() || !this.diagnosticFresh()) return;
      void this.clearMovement(false);
      if (this.control?.available) await this.control.clearFault();
      void this.control?.refreshDiagnostic();
    });
    $('brightness').addEventListener('pointerdown', () => {
      if (!$('brightness').disabled && this.hasControl()) this.brightnessGesture = true;
    });
    $('brightness').addEventListener('input', () => {
      if ($('brightness').disabled || !this.hasControl()) return;
      this.brightnessGesture = true;
      const label = BRIGHTNESS_LABELS[Number($('brightness').value)];
      $('brightness-value').textContent = `${label}（预览）`;
      $('brightness').setAttribute('aria-valuetext', label);
    });
    $('brightness').addEventListener('change', () => {
      if (!this.brightnessGesture || $('brightness').disabled || !this.hasControl()) return;
      this.brightnessGesture = false;
      void this.control.setLevel(Number($('brightness').value));
    });
    $('brightness').addEventListener('pointercancel', () => { this.brightnessGesture = false; this.render(this.view); });
    setInterval(() => { if (!this.driving && !document.hidden) void this.control?.refresh(); }, 1000);
    setInterval(() => {
      if (document.hidden || !this.control?.available) return;
      if (!this.control.stateFresh) {
        this.render(this.view);
        void this.control.refresh();
        return;
      }
      if (!this.diagnosticFresh() && this.driving && this.view.diagnosticMode === 'available') {
        void this.clearMovement(true);
      }
      void this.control.refreshDiagnostic?.();
    }, 250);
  }
}
