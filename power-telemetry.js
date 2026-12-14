export const POWER_UUID = '7d4c0005-6e5a-4d27-a6e3-4d2b7b0f3588';
const MAX_PAYLOAD = 1024;
const CHUNK = 12;
const EMPTY_HISTORY = Object.freeze({ hi:null, lo:null, im:null, is:null, n:0 });

function bytesOf(value) {
  if (value instanceof DataView) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('电量数据格式错误');
}

function newer(a, b) {
  const delta = (a - b) >>> 0;
  return delta > 0 && delta < 0x80000000;
}

export class PowerAssembler {
  constructor({now = () => performance.now(), timeoutMs = 1000} = {}) {
    this.now = now; this.timeoutMs = timeoutMs; this.reset();
  }
  reset() { this.batch = null; this.lastId = null; }
  feed(value) {
    const bytes = bytesOf(value);
    if (bytes.length < 9 || bytes.length > 20 || bytes[0] !== 0xb1) throw new Error('电量分片格式错误');
    const index = bytes[1], count = bytes[2], length = bytes[3];
    if (!count || count > Math.ceil(MAX_PAYLOAD / CHUNK) || index >= count ||
        !length || length > CHUNK || bytes.length !== length + 8 ||
        (index < count - 1 && length !== CHUNK) ||
        (index === count - 1 && (count - 1) * CHUNK + length > MAX_PAYLOAD)) {
      throw new Error('电量分片长度错误');
    }
    const id = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
    const now = this.now();
    if (this.batch && (now < this.batch.started || now - this.batch.started >= this.timeoutMs)) this.batch = null;
    if (this.lastId === null || newer(id, this.lastId)) {
      this.lastId = id;
      this.batch = {id, count, started:now, parts:new Map()};
    } else if (id !== this.lastId || !this.batch) {
      return null; // Old/completed/timed-out batches cannot refresh freshness.
    }
    const batch = this.batch;
    if (count !== batch.count) { this.batch = null; throw new Error('电量分片冲突'); }
    const part = bytes.slice(8);
    const previous = batch.parts.get(index);
    if (previous) {
      if (previous.length !== part.length || previous.some((byte, i) => byte !== part[i])) {
        this.batch = null;
        throw new Error('电量分片冲突');
      }
      return null;
    }
    batch.parts.set(index, part);
    if (batch.parts.size !== count) return null;
    const total = (count - 1) * CHUNK + batch.parts.get(count - 1).length;
    const output = new Uint8Array(total);
    for (const [position, data] of batch.parts) output.set(data, position * CHUNK);
    this.batch = null;
    return output;
  }
}

const int32 = value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
const optional = (value, test) => value === null || test(value);
const shortText = value => typeof value === 'string' && value.length <= 96;

export function decodePower(value) {
  const bytes = bytesOf(value);
  if (!bytes.length || bytes.length > MAX_PAYLOAD) throw new Error('电量消息长度错误');
  const data = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
  if (!data || Array.isArray(data) || data.v !== 1 || !shortText(data.c) || typeof data.ok !== 'boolean' ||
      !optional(data.why, shortText) || !optional(data.ew, shortText) ||
      !optional(data.age, v => Number.isSafeInteger(v) && v >= 0 && v <= 0xffffffff) ||
      !optional(data.u, int32) || !optional(data.i, int32) || !optional(data.p, int32) ||
      !optional(data.e, v => typeof v === 'number' && Number.isFinite(v) && v >= 0) ||
      !data.h || Array.isArray(data.h)) throw new Error('电量消息字段错误');
  const h = data.h;
  if (!optional(h.hi, int32) || !optional(h.lo, int32) ||
      !optional(h.im, v => Number.isInteger(v) && v >= 0 && v <= 2147483648) ||
      !optional(h.is, int32) || !Number.isSafeInteger(h.n) || h.n < 0 ||
      (h.hi !== null && h.lo !== null && h.hi < h.lo) ||
      ((h.im === null) !== (h.is === null)) ||
      (h.im !== null && h.im !== Math.abs(h.is)) ||
      (data.ok && (data.u === null || data.i === null || data.p === null || data.age === null))) {
    throw new Error('电量消息字段错误');
  }
  return Object.freeze({v:1,c:data.c,ok:data.ok,why:data.why,age:data.age,
    u:data.u,i:data.i,p:data.p,e:data.e,ew:data.ew,
    h:Object.freeze({hi:h.hi,lo:h.lo,im:h.im,is:h.is,n:h.n})});
}

/** Optional telemetry: never sends vehicle commands or retires the GATT link. */
export class PowerTelemetry {
  constructor({onChange = () => {}, valid = () => true, now = () => performance.now(),
    setTimer = (f, ms) => setTimeout(f, ms), clearTimer = id => clearTimeout(id),
    setTicker = (f, ms) => setInterval(f, ms), clearTicker = id => clearInterval(id),
    deadlineMs = 3000} = {}) {
    Object.assign(this,{onChange,valid,now,setTimer,clearTimer,setTicker,clearTicker,deadlineMs});
    this.assembler = new PowerAssembler({now});
    this.status = 'idle'; this.data = null; this.receivedAt = null; this.closed = false;
    this.foreground = true; this.message = ''; this.characteristic = null; this.ticker = null;
    this.changed = event => this.accept(event.target.value);
  }
  emit() {
    const elapsed = this.receivedAt === null ? null : Math.max(0,this.now() - this.receivedAt);
    const stale = elapsed === null || elapsed > 3000;
    const ageMs = this.data?.age === null || !this.data ? null
      : Math.min(0xffffffff,this.data.age + (elapsed || 0));
    this.onChange({status:this.status, message:this.message, data:this.data,
      live:!this.closed && this.valid() && this.foreground && !stale && ageMs !== null &&
        ageMs <= 2000 && this.data?.ok === true,
      ageMs,
      stalled:stale, foreground:this.foreground});
  }
  accept(value) {
    if (this.closed || !this.valid()) return;
    try {
      const bytes = this.assembler.feed(value);
      if (!bytes) return;
      const data = decodePower(bytes);
      this.data = data; this.receivedAt = this.now(); this.message = '';
      this.status = 'ready'; this.emit();
    } catch {
      this.message = '电量数据校验失败，等待下一次更新';
      this.emit(); // A bad packet must not refresh data or its age.
    }
  }
  async operation(action) {
    const task = Promise.resolve().then(() => {
      if (this.closed || !this.valid()) throw new Error('电量连接已结束');
      return action();
    });
    this.pendingOperation = task;
    try { return await task; }
    finally { if (this.pendingOperation === task) this.pendingOperation = null; }
  }
  async initialize(service) {
    if (this.closed) return false;
    this.status = 'checking'; this.message = '正在读取电量连接状态…'; this.emit();
    const timer = this.setTimer(() => {
      if (!this.closed && this.status === 'checking') {
        this.message = '电量服务响应较慢，正在等待蓝牙操作结束'; this.emit();
      }
    },this.deadlineMs);
    try {
      const characteristic = await this.operation(() => service.getCharacteristic(POWER_UUID));
      if (this.closed || !this.valid()) return false;
      this.characteristic = characteristic;
      characteristic.addEventListener('characteristicvaluechanged',this.changed);
      await this.operation(() => characteristic.startNotifications());
      if (this.closed || !this.valid()) return false;
      if (!this.data) { this.status = 'waiting'; this.message = '等待电量数据'; }
      this.ticker = this.setTicker(() => this.emit(),500);
      this.ticker?.unref?.();
      this.emit(); return true;
    } catch (error) {
      if (this.closed) return false;
      this.characteristic?.removeEventListener('characteristicvaluechanged',this.changed);
      this.characteristic = null;
      this.status = 'unavailable';
      this.message = error?.name === 'NotFoundError' ? '板端未提供电量服务'
        : '电量服务暂不可用，车辆控制仍可使用';
      this.emit(); return false;
    } finally { this.clearTimer(timer); }
  }
  setForeground(visible) { this.foreground = visible; this.emit(); }
  close() {
    this.closed = true;
    this.status = 'disconnected'; this.message = '手机与RK连接已断开';
    this.characteristic?.removeEventListener('characteristicvaluechanged',this.changed);
    this.characteristic = null;
    if (this.ticker !== null) this.clearTicker(this.ticker);
    this.ticker = null; this.assembler.reset(); this.emit();
  }
}

const PHASES = {disabled:'未配置电量节点',wait_adapter:'等待蓝牙适配器',discovering:'搜索ESP',
  connecting:'正在连接ESP',resolving:'读取ESP服务',subscribing:'正在订阅ESP',
  streaming:'ESP已连接',backoff:'ESP未连接，正在重试',disconnected:'ESP未连接',
  stopped:'接收服务已停止'};
const REASONS = {no_sample:'等待计量数据',meter_error:'计量串口异常',stale:'数据已过期',
  telemetry_stalled:'电量数据中断',disconnected:'ESP未连接',unavailable:'电量数据不可用',
  protocol_error:'电量协议异常',not_configured:'未配置电量节点',receiver_unavailable:'接收服务不可用'};
const scale = (value, unit) => value === null || value === undefined ? '—' : `${(value / 1000).toFixed(3)} ${unit}`;

export function powerPresentation(view) {
  const data = view?.data;
  const live = view?.live === true;
  const h = data?.h || EMPTY_HISTORY;
  const phase = data?.c?.toLowerCase();
  let state = view?.message || PHASES[phase] || 'ESP未连接';
  if (view?.status === 'ready') {
    state = PHASES[phase] || (live ? 'ESP已连接' : '电量数据不可用');
    if (!view.foreground) state = '页面在后台，实时读数暂停显示';
    else if (view.stalled) state = '电量更新已中断';
    else if (!live) state += ` · ${view.ageMs > 2000 ? '数据已过期' : REASONS[data.why] || '计量数据不可用'}`;
  }
  const unknownScale = !data?.ew || /unit|scale|semantic|unverified|confirm|energy_disabled/.test(data.ew);
  return {voltage:live ? scale(data.u,'V') : '—',current:live ? scale(data.i,'A') : '—',
    power:live ? scale(data.p,'W') : '—',
    energy:live && data.e !== null ? `${data.e.toFixed(3)} Wh`
      : data?.e === null && unknownScale ? '待确认单位/倍率' : '—',
    state, age:view?.ageMs === null || view?.ageMs === undefined ? '尚无有效测量'
      : `数据年龄约 ${(view.ageMs / 1000).toFixed(1)} 秒`,
    high:scale(h.hi,'V'),low:scale(h.lo,'V'),maximum:scale(h.im,'A'),
    direction:h.is === null ? '' : h.is < 0 ? '负向电流' : h.is > 0 ? '正向电流' : '零电流',
    history:h.n ? `首次记录以来的采样极值 · ${h.n} 个有效样本${live ? '' : ' · 已保留的历史记录'}` : '暂无历史记录'};
}

export class PowerUI {
  constructor(getElement = id => document.getElementById(id)) { this.$ = getElement; }
  render(view) {
    const p = powerPresentation(view);
    for (const [key,value] of Object.entries({voltage:p.voltage,current:p.current,power:p.power,
      energy:p.energy,status:p.state,age:p.age,'voltage-high':p.high,'voltage-low':p.low,
      'current-high':p.maximum,'current-direction':p.direction,'history-note':p.history})) {
      const node = this.$(`meter-${key}`); if (node) node.textContent = value;
    }
  }
}
