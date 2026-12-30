import { SERVICE_UUID } from './protocol.js';
import { VehicleControl } from './controls.js';
import { PowerTelemetry } from './power-telemetry.js';

export const DEVICE_NAMES = Object.freeze(['BlueZ 5.62', 'L-45D9', 'L-F732']);
const UNKNOWN_DEVICE_LABEL = '车辆蓝牙（待读取身份）';

function deviceLabel(device) {
  return DEVICE_NAMES.includes(device?.name) ? device.name : UNKNOWN_DEVICE_LABEL;
}

export function connectionError(error, action = 'connect') {
  if (action === 'choose' && error?.name === 'NotSupportedError') {
    return '当前浏览器不支持蓝牙设备选择，请用安卓 Google Chrome 打开此网页。';
  }
  const messages = {
    NotFoundError: '未选择设备。准备好后可以重新选择。',
    NotAllowedError: '蓝牙访问未获允许，请检查浏览器权限后重试。',
    SecurityError: '此页面无法访问蓝牙，请使用受信任的 HTTPS 地址。',
    NetworkError: '连接未完成。请让设备靠近手机，并确认设备正在广播 BLE。',
    NotSupportedError: '该设备无法建立 BLE 连接。传统蓝牙配对不能代替 BLE 广播。',
    InvalidStateError: '蓝牙当前不可用，请打开手机蓝牙后重试。',
  };
  return messages[error?.name] || '连接未完成。请检查手机蓝牙和设备状态后重试。';
}

export class BluetoothConnection {
  constructor({ bluetooth, locks, onChange = () => {}, onControl = () => {}, onPower = () => {}, timeoutMs = 15000, controlTimeoutMs = 3000,
    setTimer = (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimer = timer => globalThis.clearTimeout(timer) } = {}) {
    this.bluetooth = bluetooth;
    this.locks = locks;
    this.releaseTab = null;
    this.onChange = onChange;
    this.onControl = onControl;
    this.onPower = onPower;
    this.control = null;
    this.power = null;
    this.initializingPower = null;
    this.initializingControl = null;
    this.controlStatus = 'idle';
    this.controlMessage = '';
    this.timeoutMs = timeoutMs;
    this.controlTimeoutMs = controlTimeoutMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.device = null;
    this.devices = new Map();
    this.chooserDevices = new WeakSet();
    this.chooserDeviceIds = new Set();
    this.nextDeviceKey = 1;
    this.selectedKey = '';
    this.generation = 0;
    this.timer = null;
    this.retiring = false;
    this.connectRetireReason = '';
    this.foreground = true;
    this.state = { phase: 'idle', deviceName: '', message: '选择设备后点击连接。' };
    this.disconnected = () => {
      if (this.retiring) return;
      const pending = this.control?.pendingOperation || this.initializingControl?.pendingOperation ||
        this.power?.pendingOperation || this.initializingPower?.pendingOperation;
      if (pending) {
        this.retireControl('蓝牙连接已断开', pending);
        return;
      }
      if (this.state.phase === 'connecting') {
        this.disconnect('蓝牙连接在建立过程中断开');
        return;
      }
      this.generation += 1;
      this.clearControl();
      this.clearDeadline();
      this.publish('disconnected', '蓝牙连接已断开，可以手动重新连接。');
    };
  }

  publish(phase, message) {
    if (this.releaseTab && !['connecting','connected','suspended','retiring'].includes(phase)) {
      this.releaseTab();
      this.releaseTab = null;
    }
    const counts = new Map();
    for (const device of this.devices.values()) {
      const label = deviceLabel(device);
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    const positions = new Map();
    const devices = [...this.devices].map(([key, device]) => {
      const label = deviceLabel(device);
      const position = (positions.get(label) || 0) + 1;
      positions.set(label, position);
      return Object.freeze({ key, name: device.name,
        label: counts.get(label) > 1 ? `${label}（设备 ${position}）` : label });
    });
    this.state = Object.freeze({ phase, message, deviceName: this.device ? deviceLabel(this.device) : '',
      selectedKey: this.selectedKey, devices: Object.freeze(devices),
      controlStatus:this.controlStatus, controlMessage:this.controlMessage });
    this.onChange(this.state);
  }

  canSelect() {
    return !this.retiring && !['choosing', 'connecting', 'connected', 'suspended'].includes(this.state.phase);
  }

  remember(device, replace = false) {
    if (!device?.gatt || (!DEVICE_NAMES.includes(device.name) && !this.chosenByThisPage(device))) return null;
    for (const [key, known] of this.devices) {
      if (known === device || (known.id && device.id && known.id === device.id)) {
        if (replace) this.devices.set(key, device);
        return key;
      }
    }
    const key = String(this.nextDeviceKey++);
    this.devices.set(key, device);
    return key;
  }

  chosenByThisPage(device) {
    return this.chooserDevices.has(device) ||
      (typeof device?.id === 'string' && device.id.length > 0 && this.chooserDeviceIds.has(device.id));
  }

  authorizeChooserResult(device) {
    this.chooserDevices.add(device);
    if (typeof device.id === 'string' && device.id.length > 0) this.chooserDeviceIds.add(device.id);
  }

  async loadAuthorized() {
    if (typeof this.bluetooth?.getDevices !== 'function') return;
    // A late permission inventory must never override a user selection,
    // chooser, connect attempt, disconnect or a newer inventory request.
    const generation = this.generation;
    const request = this.inventoryRequest = (this.inventoryRequest || 0) + 1;
    try {
      // Permission inventory only. This neither scans nor opens a GATT connection.
      const devices = await this.bluetooth.getDevices();
      if (request !== this.inventoryRequest || generation !== this.generation) return;
      // Reconcile unselected inventory entries with the current grant list.
      // Never replace/remove the active object: Chrome event listeners and
      // a pending GATT operation belong to that specific BluetoothDevice.
      const inventoryKeys = new Set();
      for (const device of devices) {
        const key = this.remember(device);
        if (!key || inventoryKeys.has(key)) continue;
        inventoryKeys.add(key);
        if (key !== this.selectedKey) this.devices.set(key, device);
      }
      for (const key of this.devices.keys()) {
        if (key !== this.selectedKey && !inventoryKeys.has(key)) this.devices.delete(key);
      }
      const targetKeys = [...inventoryKeys].filter(key => this.devices.get(key)?.name === 'L-F732');
      if (generation === this.generation && this.foreground && !this.retiring &&
          !this.device && this.state.phase === 'idle') {
        const targets = [...targetKeys];
        if (targets.length) {
          // Selection follows the current authorization inventory order; it
          // never initiates a connection and Info identity is still checked.
          const message = targets.length > 1
            ? '已预选 L-F732。发现多个同名设备，请核对列表后点击连接。'
            : '已选择之前授权的 L-F732，点击连接即可。';
          this.selectAuthorized(targets[0], message);
          return;
        }
      }
      this.publish(this.state.phase, this.state.message);
    } catch {
      // Some browsers expose getDevices but deny it. The system chooser still works.
    }
  }

  selectAuthorized(key, message = '已选择设备。核对名称后，再点击“连接此设备”。') {
    if (!this.canSelect()) return false;
    const device = this.devices.get(key);
    if (!device?.gatt || (!DEVICE_NAMES.includes(device.name) && !this.chosenByThisPage(device))) return false;
    this.generation += 1;
    this.detach();
    this.device = device;
    this.selectedKey = key;
    device.addEventListener('gattserverdisconnected', this.disconnected);
    this.publish('selected', message);
    return true;
  }

  clearDeadline() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  detach() {
    this.device?.removeEventListener('gattserverdisconnected', this.disconnected);
  }

  async choose() {
    if (typeof this.bluetooth?.requestDevice !== 'function' || !this.canSelect()) return;
    const generation = ++this.generation;
    this.publish('choosing', '在系统列表中选择目标开发板。');
    try {
      // Called synchronously within the user's click; no permission preflight await.
      const device = await this.bluetooth.requestDevice({
        filters: [...DEVICE_NAMES.map(name => ({ name })), { services: [SERVICE_UUID] }],
        optionalServices: [SERVICE_UUID],
      });
      if (generation !== this.generation) return;
      if (!device?.gatt) {
        this.publish('error', '所选设备不支持 BLE 连接，请重新选择。');
        return;
      }
      this.authorizeChooserResult(device);
      this.detach();
      this.device = device;
      this.selectedKey = this.remember(device, true);
      if (!this.selectedKey) {
        this.device = null;
        this.publish('error', '无法选择此蓝牙设备，请重新查找。');
        return;
      }
      device.addEventListener('gattserverdisconnected', this.disconnected);
      this.publish('selected', '请确认这是你的目标开发板，再点击连接。');
    } catch (error) {
      if (generation !== this.generation) return;
      this.publish(this.device ? 'disconnected' : 'idle', connectionError(error, 'choose'));
    }
  }

  async connect() {
    if (!this.device?.gatt || this.retiring || !this.foreground ||
        ['choosing', 'connecting', 'connected', 'suspended'].includes(this.state.phase)) return;
    const device = this.device;
    const generation = ++this.generation;
    this.connectRetireReason = '';
    this.publish('connecting', '正在建立蓝牙连接，请保持页面在前台。');
    // Two windows on one phone share a BLE identity. Prevent the second
    // window from opening the same GATT link or disconnecting its owner.
    if (this.locks?.request) {
      try {
        const held = await new Promise((resolve,reject) => {
          this.locks.request('xiaoxi-gatt-' + (device.id || SERVICE_UUID), {ifAvailable:true}, lock => {
            if (!lock || generation !== this.generation) { resolve(false); return; }
            return new Promise(release => { this.releaseTab = release; resolve(true); });
          }).catch(reject);
        });
        if (generation !== this.generation) return;
        if (!held) {
          this.publish('error', '另一个小希窗口已连接此设备，请返回该窗口或先断开连接。');
          return;
        }
      } catch {
        if (generation === this.generation) this.publish('error', '无法确认设备是否已在其他窗口连接，请重试。');
        return;
      }
    }
    this.timer = this.setTimer(() => {
      if (generation !== this.generation) return;
      this.retiring = true;
      this.connectRetireReason = '连接超时，未能建立 BLE 连接';
      this.generation += 1;
      this.timer = null;
      device.removeEventListener('gattserverdisconnected', this.disconnected);
      try { device.gatt.disconnect(); } catch { /* Connection may already be gone. */ }
      this.publish('retiring', `${this.connectRetireReason}。正在结束连接，长时间无响应时请重新打开页面。`);
    }, this.timeoutMs);
    try {
      const server = await device.gatt.connect();
      if (generation !== this.generation) {
        try { server.disconnect(); } catch { /* Discard an obsolete connection. */ }
        return;
      }
      if (!server.connected) throw new DOMException('Disconnected', 'NetworkError');
      this.publish(this.foreground ? 'connected' : 'suspended',
        this.foreground ? '已建立 BLE 连接。' : '页面已转入后台，返回后重新检查连接。');
      void this.initializeControl(server, generation);
    } catch (error) {
      if (generation === this.generation) this.publish('error', connectionError(error));
    } finally {
      // Do not release a timed-out connection for reuse until the old Promise settles.
      if (this.retiring) {
        this.retiring = false;
        device.addEventListener('gattserverdisconnected', this.disconnected);
        const reason = this.connectRetireReason;
        this.connectRetireReason = '';
        this.publish('disconnected', `${reason}。旧连接已结束，可以重试。`);
      } else if (generation === this.generation) {
        this.clearDeadline();
      }
    }
  }

  disconnect(reason = '已取消本次连接') {
    if (this.retiring) return;
    const controlPending = this.control?.pendingOperation || this.initializingControl?.pendingOperation ||
      this.power?.pendingOperation || this.initializingPower?.pendingOperation;
    if (controlPending) {
      this.retireControl('已断开蓝牙连接', controlPending);
      return;
    }
    const pending = this.state.phase === 'connecting' && this.timer !== null;
    this.generation += 1;
    this.clearControl();
    this.clearDeadline();
    this.device?.removeEventListener('gattserverdisconnected', this.disconnected);
    if (!this.locks?.request || this.releaseTab) {
      try { this.device?.gatt?.disconnect(); } catch { /* Already disconnected. */ }
    }
    if (pending) {
      // A cancelled connect Promise must settle before reusing the same GATT device.
      this.retiring = true;
      this.connectRetireReason = reason;
      this.publish('retiring', `${reason}，正在结束连接，请稍候。`);
    } else {
      this.device?.addEventListener('gattserverdisconnected', this.disconnected);
      this.publish('disconnected', '已断开，可以手动重新连接。');
    }
  }

  setForeground(visible) {
    const wasForeground = this.foreground;
    this.foreground = visible;
    this.control?.setForeground(visible);
    this.power?.setForeground(visible);
    this.initializingPower?.setForeground(visible);
    if (!visible && this.state.phase === 'connected') {
      this.publish('suspended', '页面已转入后台，返回后重新检查连接。');
    } else if (visible && this.state.phase === 'suspended') {
      this.publish(this.device?.gatt?.connected ? 'connected' : 'disconnected',
        this.device?.gatt?.connected ? '已返回前台，蓝牙连接仍在。' : '蓝牙连接已断开，可以手动重新连接。');
      if (this.device?.gatt?.connected) void this.control?.refresh();
    } else if (visible && !wasForeground && !this.device && this.state.phase === 'idle') {
      void this.loadAuthorized();
    }
  }

  clearControl() {
    const oldPower = this.power || this.initializingPower;
    this.power?.close();
    this.initializingPower?.close();
    this.power = null;
    this.initializingPower = null;
    if (oldPower) this.onPower({status:'disconnected',message:'手机与RK连接已断开',
      data:oldPower.data,live:false,ageMs:null,stalled:true,foreground:this.foreground});
    this.control?.close();
    this.initializingControl?.close();
    this.control = null;
    this.initializingControl = null;
    this.controlStatus = 'idle'; this.controlMessage = '';
    this.onControl({ status:'idle', info:null, state:null });
  }

  async initializeControl(server, generation) {
    this.clearControl();
    this.controlStatus = 'checking';
    this.onControl({ status:'checking', info:null, state:null });
    const client = new VehicleControl({ server,
      timeoutMs:this.controlTimeoutMs,
      valid:() => generation === this.generation && server.connected,
      onProgress:message => {
        if (generation !== this.generation) return;
        this.onControl({ status:'checking', message, info:null, state:null });
      },
      onChange:value => {
        // Optional telemetry setup is serialized before controls become ready.
        if (generation !== this.generation || this.control !== client) return;
        this.onControl({ status:'ready', ...value });
      },
      onFatal:(message,pending) => {
        if (generation !== this.generation) return;
        this.retireControl(message, pending);
      },
    });
    this.initializingControl = client;
    try {
      await client.initialize();
      if (generation !== this.generation) { client.close(); return; }
      const power = new PowerTelemetry({
        valid:() => generation === this.generation && server.connected,
        onChange:value => { if (generation === this.generation) this.onPower(value); },
      });
      power.setForeground(this.foreground);
      this.initializingPower = power;
      // Missing/failed telemetry never fails the vehicle service. A browser GATT
      // Promise cannot be cancelled, so controls wait until actual settlement.
      await power.initialize(client.service);
      if (generation !== this.generation) { power.close(); client.close(); return; }
      this.power = power;
      this.initializingPower = null;
      client.setForeground(this.foreground);
      this.control = client;
      this.controlStatus = 'ready';
      client.emit();
    } catch (error) {
      client.close();
      if (generation !== this.generation) return;
      const absent = error.name === 'NotFoundError' && !client.serviceFound;
      this.controlStatus = absent ? 'connection-only' : 'error';
      this.controlMessage = absent
        ? '此设备仅支持蓝牙连接'
        : ['SecurityError','NotAllowedError'].includes(error.name)
          ? '控制未获授权，请重新查找设备并允许蓝牙访问'
          : error.message || '无法读取控制服务';
      this.onControl({ status:this.controlStatus, message:this.controlMessage, info:null, state:null });
    } finally {
      if (this.initializingControl === client) this.initializingControl = null;
    }
    this.publish(this.foreground ? 'connected' : 'suspended', this.state.message);
  }

  retireControl(message, pending) {
    const device = this.device;
    const generation = ++this.generation;
    this.retiring = true;
    this.clearDeadline(); this.clearControl();
    device?.removeEventListener('gattserverdisconnected', this.disconnected);
    try { device?.gatt?.disconnect(); } catch {}
    this.publish('retiring', `${message}，正在结束旧操作…`);
    const finished = () => {
      if (generation !== this.generation || !this.retiring) return;
      try { device?.gatt?.disconnect(); } catch {}
      this.retiring = false;
      device?.addEventListener('gattserverdisconnected', this.disconnected);
      this.publish('disconnected', `${message}；旧操作已结束，可以重新连接。`);
    };
    Promise.resolve(pending).then(finished,finished);
  }
}
