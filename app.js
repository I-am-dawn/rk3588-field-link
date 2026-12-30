import { BluetoothConnection } from './ble.js';
import { prepareOffline } from './offline.js';
import { PhoneInstall } from './install.js';
import { VehicleUI } from './vehicle-ui.js';
import { PowerUI } from './power-telemetry.js';

const $ = id => document.getElementById(id);
const primary = $('primary-action');
const find = $('secondary-action');
const picker = $('device-select');
const card = document.querySelector('.connection-card');
const supported = window.isSecureContext && typeof navigator.bluetooth?.requestDevice === 'function';
const vehicle = new VehicleUI(() => connection);
const power = new PowerUI();
power.render({status:'idle',message:'连接RK后读取电量状态',data:null,live:false});

const titles = { idle:'未连接', choosing:'正在选择设备', selected:'未连接',
  connecting:'正在连接', connected:'已连接', disconnected:'未连接',
  retiring:'正在结束连接', suspended:'连接待确认', error:'连接失败' };

function render(state) {
  card.dataset.phase = state.phase;
  $('connection-title').textContent = state.phase === 'connected'
    ? `已连接：${state.deviceName}` : titles[state.phase];
  const busy = ['choosing','connecting','retiring','suspended'].includes(state.phase);
  const connected = state.phase === 'connected';
  // Show the target even before permission exists. It is only a placeholder;
  // the connect button remains disabled until a real device is selected.
  const options = [new Option('L-F732', '')];
  options[0].disabled = true;
  for (const device of state.devices || []) options.push(new Option(device.label, device.key));
  picker.replaceChildren(...options);
  picker.value = state.selectedKey || '';
  picker.disabled = !supported || busy || connected || !state.devices?.length;
  $('device-selection-note').textContent = state.selectedKey
    ? '此列表显示已授权给这个网页的设备。'
    : '首次使用请点“查找设备”并授权；已授权可直接连接。';
  find.disabled = !supported || busy || connected;
  primary.disabled = !supported || busy || (!state.deviceName && !connected);
  $('primary-label').textContent = connected ? '断开' : state.phase === 'connecting' ? '正在连接…' : '连接';
  // A chooser rejection returns to idle/disconnected. Keep its actual message.
  $('connection-message').textContent = connected
    ? state.controlMessage || (state.controlStatus === 'checking' ? '正在读取设备能力…' : '')
    : state.message;
  if (!supported) {
    $('compatibility').hidden = false;
    $('connection-title').textContent = !window.isSecureContext
      ? '网页地址不受支持' : '当前浏览器不支持网页蓝牙';
    $('connection-message').textContent = '';
    $('device-selection-note').textContent = '';
    $('compatibility').textContent = !window.isSecureContext
      ? '请使用正式 HTTPS 网页地址打开。'
      : '请用安卓 Google Chrome 打开此网页，再点击“查找设备”。手机系统蓝牙设置能发现设备，不代表当前浏览器支持网页蓝牙。';
  }
  vehicle.connectionChanged(state.phase);
}

const connection = new BluetoothConnection({ bluetooth:navigator.bluetooth, locks:navigator.locks, onChange:render,
  onControl:value => vehicle.render(value), onPower:value => power.render(value) });
render(connection.state);
connection.setForeground(!document.hidden);
if (supported && !document.hidden) void connection.loadAuthorized();
find.addEventListener('click', () => { void connection.choose(); });
primary.addEventListener('click', async () => {
  if (connection.state.phase === 'connected') {
    await vehicle.clearMovement(true);
    connection.disconnect();
  }
  else if (connection.device) void connection.connect();
});
picker.addEventListener('change', () => {
  if (!connection.selectAuthorized(picker.value)) render(connection.state);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) void vehicle.clearMovement(true);
  connection.setForeground(!document.hidden);
  if (!document.hidden) vehicle.render(vehicle.view);
});
window.addEventListener('pagehide', () => { void vehicle.clearMovement(true); connection.disconnect(); });

const installHelp = $('install-help');
const installer = new PhoneInstall({
  onChange:({ready,installed,busy}) => {
    $('install-action').hidden = installed;
    $('install-action').disabled = !ready || busy;
    $('install-action').textContent = busy ? '正在打开…' : '保存到手机';
    $('installed-note').hidden = !installed;
  }, showHelp:() => installHelp.showModal(),
});
$('install-action').addEventListener('click', () => { void installer.save(); });
$('install-help-close').addEventListener('click', () => installHelp.close());
function offlineStatus({ready=false,title,description,retry=false}) {
  document.querySelector('.offline-panel').dataset.ready = String(ready);
  $('offline-title').textContent = title;
  $('offline-description').textContent = description;
  $('offline-retry').hidden = !retry;
  installer.setReady(ready);
}
$('offline-retry').addEventListener('click', () => { void prepareOffline(offlineStatus); });
void prepareOffline(offlineStatus);
