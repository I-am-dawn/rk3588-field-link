const BRIGHTNESS_LABELS = ['关', '弱', '强'];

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
  canDrive() {
    return Boolean(this.view.status === 'ready' && this.view.state?.healthy && this.view.state.owns &&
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
    const enabled = Boolean(state?.healthy && state.owns && !document.hidden && this.connection.foreground);
    const caps = value.info.capabilities;
    $('motion-controls').hidden = !(caps & 1);
    $('power-controls').hidden = !(caps & 2);
    $('pwm-controls').hidden = !(caps & 4);
    $('joystick').setAttribute('aria-disabled', String(!enabled));
    $('speed-limit').disabled = !enabled || value.busy;
    $('vehicle-stop').disabled = !state?.owns || !state?.token || document.hidden || !this.connection.foreground;
    $('motion-state').textContent = state?.healthy
      ? state.active
        ? `请求速度：${state.v.toFixed(2)} m/s　转向：${state.w.toFixed(2)} rad/s`
        : '当前无行驶请求'
      : '请求速度：未知';
    $('power-state').textContent = state?.powerPresent ? (state.powerOn ? '开启' : '关闭') : '未知';
    $('power-action').textContent = state?.powerPresent ? (state.powerOn ? '关闭电源' : '开启电源') : '状态未知';
    $('power-action').disabled = !enabled || value.busy || !state?.powerPresent;
    const pwmReady = enabled && state.pwmPresent && state.pwmEnabled && state.pwmHz === 50 && state.level !== null;
    $('brightness').disabled = !pwmReady || value.busy;
    if (!this.brightnessGesture) {
      $('brightness-value').textContent = pwmReady ? BRIGHTNESS_LABELS[state.level] : '未知';
      $('brightness').setAttribute('aria-valuetext', pwmReady ? BRIGHTNESS_LABELS[state.level] : '未知');
      if (pwmReady) $('brightness').value = String(state.level);
    }
    $('vehicle-message').textContent = value.message || (!state?.healthy ? '控制状态不可用' : !state.owns ? '其他客户端正在控制' : '');
    if (!enabled && this.driving) void this.clearMovement(false);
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
    const wait = 100 - (performance.now() - this.lastMotionStartedAt);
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
        this.schedulePush(Math.max(0, 100 - (performance.now() - this.lastMotionStartedAt)));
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
    if (!this.timer) this.timer = setInterval(() => this.push(), 100);
  }
  movePointer(event) {
    if (!this.driving || this.pointer !== event.pointerId) return;
    event.preventDefault();
    const rect = this.$('joystick').getBoundingClientRect();
    const radius = rect.width/2 - 26;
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
    $('power-action').addEventListener('click', async () => {
      const wanted = !this.view.state?.powerOn;
      await this.clearMovement(true);
      if (this.control?.available) void this.control.setPower(wanted);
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
  }
}
