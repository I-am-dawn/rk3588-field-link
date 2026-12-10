import { BluetoothConnection } from './ble.js';
import { prepareOffline } from './offline.js';
import { PhoneInstall } from './install.js';

const $ = id => document.getElementById(id);
const primary = $('primary-action');
const secondary = $('secondary-action');
const card = document.querySelector('.connection-card');
const secure = window.isSecureContext;
const supported = secure && Boolean(navigator.bluetooth?.requestDevice);

const labels = {
  idle: ['等待连接', '未连接', '选择蓝牙设备'],
  choosing: ['选择你的开发板', '选择中', '等待选择…'],
  selected: ['准备连接', '待确认', '连接此设备'],
  connecting: ['正在连接', '连接中', '正在连接…'],
  connected: ['蓝牙已连接', '已连接', '断开连接'],
  disconnected: ['连接已断开', '未连接', '重新连接'],
  retiring: ['正在结束连接', '请稍候', '正在结束…'],
  suspended: ['连接待确认', '后台暂停', '返回前台后检查'],
  error: ['暂时未能连接', '未连接', '重试连接'],
};

function render(state) {
  const [title, badge, action] = labels[state.phase];
  card.dataset.phase = state.phase;
  $('connection-title').textContent = title;
  $('status-tag').lastElementChild.textContent = badge;
  $('connection-message').textContent = state.message;
  $('device-name').textContent = state.deviceName || '尚未选择';
  $('primary-label').textContent = state.phase === 'error' && !state.deviceName ? '选择蓝牙设备' : action;
  primary.disabled = !supported || ['choosing', 'connecting', 'retiring', 'suspended'].includes(state.phase);
  secondary.hidden = !state.deviceName || ['choosing', 'connecting', 'connected', 'retiring', 'suspended'].includes(state.phase);
  $('scope-note').textContent = state.deviceName
    ? '仅建立 BLE 连接 · 请确认所选开发板'
    : '设备列表：BlueZ 5.62 / L-45D9';
}

const connection = new BluetoothConnection({ bluetooth: navigator.bluetooth, onChange: render });
render(connection.state);
if (!supported) {
  $('compatibility').hidden = false;
  $('compatibility').textContent = !secure
    ? '连接蓝牙需要可信 HTTPS。手机请使用正式 HTTPS 地址；电脑预览可使用 localhost。直接打开文件或局域网 HTTP 地址无法用于手机蓝牙连接。'
    : '当前浏览器不支持网页蓝牙。请用安卓 Chrome 打开，并开启手机蓝牙。';
}

primary.addEventListener('click', () => {
  if (connection.state.phase === 'connected') connection.disconnect();
  else if (connection.device) void connection.connect();
  else void connection.choose();
});
secondary.addEventListener('click', () => { void connection.choose(); });
document.addEventListener('visibilitychange', () => connection.setForeground(!document.hidden));
window.addEventListener('pagehide', () => connection.disconnect());

const installHelp = $('install-help');
const installer = new PhoneInstall({
  onChange: ({ ready, installed, busy }) => {
    $('install-action').hidden = installed;
    $('install-action').disabled = !ready || busy;
    $('install-action').textContent = busy ? '正在打开…' : '保存到手机';
    $('installed-note').hidden = !installed;
  },
  showHelp: () => installHelp.showModal(),
});
$('install-action').addEventListener('click', () => { void installer.save(); });
$('install-help-close').addEventListener('click', () => installHelp.close());
installHelp.addEventListener('click', event => {
  if (event.target === installHelp) {
    const rect = installHelp.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) installHelp.close();
  }
});

function offlineStatus({ ready = false, title, description, retry = false }) {
  document.querySelector('.offline-panel').dataset.ready = String(ready);
  $('offline-title').textContent = title;
  $('offline-description').textContent = description;
  $('offline-retry').hidden = !retry;
  installer.setReady(ready);
}
$('offline-retry').addEventListener('click', () => { void prepareOffline(offlineStatus); });
void prepareOffline(offlineStatus);
