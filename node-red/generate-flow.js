const fs = require('fs');
const path = require('path');

// Dashboard is authored as three files and assembled into one page here, so the
// flow still needs a single template node and no extra endpoints.
const dashboardDir = path.join(__dirname, 'dashboard');
const readDashboard = name => fs.readFileSync(path.join(dashboardDir, name), 'utf8');
// Replacement callbacks keep "$&"/"$1" inside CSS/JS from being interpreted.
const dashboard = readDashboard('index.html')
  .replace('{{STYLES}}', () => readDashboard('styles.css'))
  .replace('{{SCRIPT}}', () => readDashboard('app.js'));
if (dashboard.includes('{{')) throw new Error('dashboard still contains "{{" after assembly');

// Prefix riêng của nhóm (hậu tố ngẫu nhiên). Phải trùng MQTT_TOPIC_PREFIX trong include/config.h.
const TOPIC_PREFIX = 'huit/iot08/rfidlock-v3-023fb2';

const ingestFunction = 'const TOPIC_PREFIX = ' + JSON.stringify(TOPIC_PREFIX) + ';\n' + String.raw`
const topic = String(msg.topic || '');
const parts = topic.split('/');
const prefixDepth = TOPIC_PREFIX.split('/').length;
if (parts.length !== prefixDepth + 2 || parts.slice(0, prefixDepth).join('/') !== TOPIC_PREFIX) return null;

const deviceId = parts[prefixDepth];
const kind = parts[prefixDepth + 1];
// Downlink is skipped on purpose: it carries enroll PINs and command signatures.
// Keeping it out of debug/history means a leaked history never helps forge a command.
if (kind === 'cmd') return null;

let data = msg.payload;
if (Buffer.isBuffer(data)) data = data.toString('utf8');
const rawPayload = typeof data === 'string' ? data : JSON.stringify(data);
if (kind !== 'availability' && typeof data === 'string') {
  try { data = JSON.parse(data); }
  catch (error) { node.warn('Invalid JSON on ' + topic); return null; }
}

const now = Date.now();

// Redelivery guard, separate from alert cooldowns: a QoS 1 redelivery or a
// reconnect flush repeats the exact same bytes on the same topic. Keyed on the
// bytes rather than event_id because event_id restarts at 1 after every reboot.
if (kind === 'event' || kind === 'alarm' || kind === 'ack') {
  const seen = flow.get('seenUplinks') || {};
  const seenKey = topic + '|' + rawPayload;
  if (seen[seenKey]) return null;
  for (const key of Object.keys(seen)) if (now - seen[key] > 600000) delete seen[key];
  const keys = Object.keys(seen);
  if (keys.length >= 500) delete seen[keys[0]];
  seen[seenKey] = now;
  flow.set('seenUplinks', seen);
}

function parseDaySpec(spec) {
  const days = new Set();
  for (const part of String(spec).split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = trimmed.split('-').map(Number);
    if (range.length === 2 && !isNaN(range[0]) && !isNaN(range[1])) {
      for (let d = range[0]; d <= range[1]; d++) days.add(d);
    } else {
      const n = Number(trimmed);
      if (!isNaN(n)) days.add(n);
    }
  }
  return days;
}
function isOutsideOfficeHours(ts) {
  const start = env.get('OFFICE_HOURS_START') || '08:00';
  const end = env.get('OFFICE_HOURS_END') || '18:00';
  const daysSpec = env.get('OFFICE_DAYS') || '1-5';
  const date = new Date(ts);
  const isoWeekday = date.getDay() === 0 ? 7 : date.getDay();
  const activeDays = parseDaySpec(daysSpec);
  if (activeDays.size && !activeDays.has(isoWeekday)) return true;
  const [startH, startM] = start.split(':').map(Number);
  const [endH, endM] = end.split(':').map(Number);
  const minutes = date.getHours() * 60 + date.getMinutes();
  const startMin = startH * 60 + (startM || 0);
  const endMin = endH * 60 + (endM || 0);
  return minutes < startMin || minutes >= endMin;
}

const model = flow.get('lockModel') || { devices: {}, updated_at: now };
const device = model.devices[deviceId] || {
  device_id: deviceId,
  base: parts.slice(0, 4).join('/'),
  online: false,
  last_seen: 0,
  state: {},
  history: []
};
device.last_seen = now;
// Refresh base on every valid uplink (topic already matched TOPIC_PREFIX above).
// A device persisted with an older prefix would otherwise keep a stale base,
// so downlink commands (device.base + '/cmd') would publish to the wrong topic.
device.base = parts.slice(0, 4).join('/');
if (kind !== 'availability' || String(data) === 'online') device.online = true;

if (kind === 'state') device.state = data;
else if (kind === 'event') device.event = data;
else if (kind === 'alarm') device.alarm = data;
else if (kind === 'ack') device.ack = data;
else if (kind === 'availability') device.online = String(data) === 'online';
else return null;

if (kind !== 'state') {
  device.history = device.history || [];
  device.history.push({ received_at: now, device_id: deviceId, kind, data });
  if (device.history.length > 60) device.history = device.history.slice(-60);
}
model.devices[deviceId] = device;
model.updated_at = now;
flow.set('lockModel', model);

const cooldowns = flow.get('alertCooldowns') || {};
function allowed(key, durationMs) {
  if (now - (cooldowns[key] || 0) < durationMs) return false;
  cooldowns[key] = now;
  flow.set('alertCooldowns', cooldowns);
  return true;
}

// Every alert carries severity + alert_type so the notify node can build an
// email subject without parsing the text; the text itself stays for chat channels.
let alertText = '';
let alertType = '';
let severity = 'info';
if (kind === 'alarm') {
  // One notification per device per alarm type within 5 minutes; every alarm still lands in history.
  if (allowed('alarm:' + deviceId + ':' + (data.alarm || 'alarm'), 300000)) {
    alertText = '🚨 RFID LOCK ' + deviceId + '\n' + (data.alarm || 'alarm') + ': ' + (data.detail || '');
    alertType = data.alarm || 'alarm';
    severity = 'critical';
  }
  // Suppress the duplicate state-derived alert while keeping the rule independent.
  if (data.alarm === 'forced_open') cooldowns['forced:' + deviceId] = now;
  if (data.alarm === 'authentication_lockout') cooldowns['attack:' + deviceId] = now;
  flow.set('alertCooldowns', cooldowns);
} else if (kind === 'availability' && !device.online && allowed('offline:' + deviceId, 60000)) {
  alertText = '⚠️ RFID LOCK ' + deviceId + ' đã OFFLINE';
  alertType = 'offline';
  severity = 'warning';
} else if (kind === 'state' && data.door === 'open' && data.state !== 'UNLOCKED' && allowed('forced:' + deviceId, 30000)) {
  // Middleware rule independent from the firmware alarm.
  alertText = '🚨 Middleware phát hiện cửa mở khi không ở trạng thái UNLOCKED: ' + deviceId;
  alertType = 'forced_open_middleware';
  severity = 'critical';
} else if (kind === 'event' && data.event === 'access') {
  let strikesAlert = '';
  if (['unknown_card', 'wrong_pin'].includes(data.result)) {
    const key = 'denials:' + deviceId;
    let denials = (flow.get(key) || []).filter(t => now - t < 60000);
    denials.push(now);
    flow.set(key, denials);
    if (denials.length >= 3 && allowed('attack:' + deviceId, 60000)) {
      strikesAlert = '⚠️ ' + deviceId + ': có ' + denials.length + ' lần xác thực thất bại trong 60 giây';
    }
  }
  if (strikesAlert) {
    alertText = strikesAlert;
    alertType = 'auth_failures';
    severity = 'warning';
  } else if (isOutsideOfficeHours(now) && allowed('afterhours:' + deviceId, 300000)) {
    alertText = '🕒 Quẹt thẻ ngoài giờ hành chính: ' + deviceId + ' lúc ' + new Date(now).toISOString();
    alertType = 'after_hours';
    severity = 'info';
  }
}

const normalized = {
  topic,
  payload: { received_at: now, device_id: deviceId, kind, data }
};
const alert = alertText
  ? { payload: alertText, device_id: deviceId, alert_kind: kind, alert_type: alertType, severity, data }
  : null;
return [normalized, alert];
`;

const staleFunction = String.raw`
const now = Date.now();
const model = flow.get('lockModel') || { devices: {}, updated_at: now };
const alerts = [];
for (const device of Object.values(model.devices)) {
  if (device.online && now - device.last_seen > 35000) {
    device.online = false;
    device.history = device.history || [];
    device.history.push({ received_at: now, device_id: device.device_id, kind: 'availability', data: 'stale_timeout' });
    if (device.history.length > 60) device.history = device.history.slice(-60);
    alerts.push({
      payload: '⚠️ RFID LOCK ' + device.device_id + ' không gửi heartbeat quá 35 giây',
      device_id: device.device_id,
      alert_kind: 'availability',
      alert_type: 'heartbeat_timeout',
      severity: 'warning',
      data: { last_seen: device.last_seen, timeout_ms: 35000 }
    });
  }
}
model.updated_at = now;
flow.set('lockModel', model);
return [alerts.length ? alerts : null];
`;

const notifyFunction = String.raw`
const alertText = String(msg.payload);
// Email là kênh cảnh báo duy nhất của hệ thống (lý do chọn: xem README mục 2).
// SMTP host/port/user/pass live on the e-mail node itself as EMAIL_SMTP_* env placeholders
// (Node-RED substitutes them at deploy); this node only decides whether to route and
// builds recipient/subject/body. All five must be set for the channel to be on.
const emailSmtpHost = env.get('EMAIL_SMTP_HOST');
const emailSmtpPort = env.get('EMAIL_SMTP_PORT');
const emailSmtpUser = env.get('EMAIL_SMTP_USER');
const emailSmtpPass = env.get('EMAIL_SMTP_PASS');
const emailTo = env.get('EMAIL_TO');

const outputs = [null, null];
let dispatched = false;

if (emailSmtpHost && emailSmtpPort && emailSmtpUser && emailSmtpPass && emailTo) {
  // The "Test Notify" inject carries only payload; every real alert carries these fields.
  const severity = String(msg.severity || 'info');
  const alertType = String(msg.alert_type || 'test');
  const deviceLabel = msg.device_id ? String(msg.device_id) : 'không rõ';
  const severityText = { critical: 'NGHIÊM TRỌNG', warning: 'CẢNH BÁO', info: 'THÔNG TIN' }[severity] || severity.toUpperCase();
  // Fixed UTC+7 by hand: no dependency on the container's TZ or ICU data.
  const vn = new Date(Date.now() + 7 * 3600 * 1000).toISOString();
  const timestamp = vn.slice(11, 19) + ' ' + vn.slice(8, 10) + '/' + vn.slice(5, 7) + '/' + vn.slice(0, 4) + ' (GMT+7)';
  const lines = [
    'Hệ thống RFID Smart Lock ghi nhận sự kiện cần chú ý.',
    '',
    'Thời gian: ' + timestamp,
    'Thiết bị: ' + deviceLabel,
    'Mức độ: ' + severityText,
    'Loại sự kiện: ' + alertType,
    '',
    'Nội dung cảnh báo:',
    alertText
  ];
  if (msg.data !== undefined && msg.data !== null) {
    lines.push('', 'Dữ liệu liên quan:', typeof msg.data === 'string' ? msg.data : JSON.stringify(msg.data, null, 2));
  }
  lines.push('', 'Thư này được gửi tự động từ Node-RED, không trả lời thư này.');
  outputs[0] = {
    to: emailTo,
    topic: '[RFIDLOCK][' + severity.toUpperCase() + '][' + alertType + '] ' + deviceLabel,
    payload: lines.join('\n'),
    device_id: msg.device_id,
    severity,
    alert_type: alertType
  };
  dispatched = true;
}
if (!dispatched) {
  outputs[1] = { payload: { notify: 'debug', reason: 'no channel configured (set EMAIL_SMTP_HOST/EMAIL_SMTP_PORT/EMAIL_SMTP_USER/EMAIL_SMTP_PASS/EMAIL_TO)', alert: alertText } };
}
return outputs;
`;

const stateApiFunction = String.raw`
msg.headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
const model = flow.get('lockModel') || { devices: {}, updated_at: Date.now() };
// Optional pin: the dashboard then follows this device only instead of whichever was seen last.
msg.payload = { ...model, pinned_device_id: env.get('RFIDLOCK_DEVICE_ID') || null };
return msg;
`;

const commandFunction = String.raw`
const body = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
const command = String(body.cmd || '');
const deviceId = String(body.device_id || '');
const allowedCommands = ['unlock', 'clear_alarm', 'status', 'reset_failures', 'enroll', 'revoke'];

function reject(reason, code = 400) {
  msg.statusCode = code;
  msg.headers = { 'content-type': 'application/json; charset=utf-8' };
  msg.payload = { accepted: false, error: reason };
  return [null, msg];
}

if (!allowedCommands.includes(command)) return reject('unsupported_command');
const model = flow.get('lockModel') || { devices: {} };
const device = model.devices[deviceId];
if (!device) return reject('unknown_device', 404);

const uid = String(body.uid || '').toUpperCase();
const pin = String(body.pin || '');
if (command === 'enroll' && (!/^[0-9A-F]{8,20}$/.test(uid) || uid.length % 2 || !/^\d{4,8}$/.test(pin))) {
  return reject('invalid_uid_or_pin');
}
if (command === 'revoke' && (!/^[0-9A-F]{8,20}$/.test(uid) || uid.length % 2)) {
  return reject('invalid_uid');
}

// Pre-shared HMAC key. It never goes on the wire; only the signature does.
const commandSecret = env.get('RFIDLOCK_CMD_TOKEN');
if (!commandSecret) return reject('server_misconfigured_missing_RFIDLOCK_CMD_TOKEN', 500);

const previousNonce = Number(flow.get('commandNonce') || 0);
const nonce = Math.max(Math.floor(Date.now() / 1000), previousNonce + 1);
flow.set('commandNonce', nonce);
const requestId = deviceId + '-' + nonce + '-' + Math.random().toString(16).slice(2, 8);
const payload = { schema: 1, request_id: requestId, cmd: command, nonce };
if (command === 'enroll') { payload.uid = uid; payload.pin = pin; }
if (command === 'revoke') payload.uid = uid;
// Sign exactly the fields that go on the wire (uid/pin the client sent for a command
// that does not use them are dropped, not signed). Must match
// verifyCommandSignature() in src/main.cpp byte for byte.
const signedMessage = [requestId, command, String(nonce), payload.uid || '', payload.pin || ''].join('|');
payload.sig = crypto.createHmac('sha256', commandSecret).update(signedMessage).digest('hex');

const mqttMessage = {
  topic: device.base + '/cmd',
  payload: JSON.stringify(payload),
  qos: 1,
  retain: false
};
msg.statusCode = 202;
msg.headers = { 'content-type': 'application/json; charset=utf-8' };
msg.payload = { accepted: true, request_id: requestId, device_id: deviceId, command };
return [mqttMessage, msg];
`;

const flow = [
  { id:'flow-iot08-v3', type:'tab', label:'RFID Smart Lock v3 - 4 Layers', disabled:false,
    info:'Layer 3: MQTT processing, history and automation rules. Layer 4: built-in web dashboard and e-mail notify (single channel).' },
  { id:'mqtt-broker-v3', type:'mqtt-broker', name:'HiveMQ public - demo only', broker:'broker.hivemq.com', port:'1883', clientid:'', autoConnect:true,
    usetls:false, protocolVersion:'4', keepalive:'60', cleansession:true, autoUnsubscribe:true, birthTopic:'', birthQos:'0', birthPayload:'', birthMsg:{},
    closeTopic:'', closeQos:'0', closePayload:'', closeMsg:{}, willTopic:'', willQos:'0', willPayload:'', willMsg:{} },

  { id:'comment-up', type:'comment', z:'flow-iot08-v3', name:'TẦNG 2 → 3: MQTT uplink', info:'State, event, alarm, ACK và availability.', x:180, y:40, wires:[] },
  { id:'mqtt-in-v3', type:'mqtt in', z:'flow-iot08-v3', name:'Uplink wildcard', topic:TOPIC_PREFIX + '/+/+', qos:'1', datatype:'auto', broker:'mqtt-broker-v3', nl:false, rap:true, rh:0, inputs:0,
    x:150, y:100, wires:[['fn-ingest-v3']] },
  { id:'fn-ingest-v3', type:'function', z:'flow-iot08-v3', name:'Validate + model + 4 automation rules', func:ingestFunction, outputs:2, timeout:0, noerr:0,
    initialize:'', finalize:'', libs:[], x:430, y:100, wires:[['debug-normal-v3'],['fn-notify-v3']] },
  { id:'debug-normal-v3', type:'debug', z:'flow-iot08-v3', name:'Normalized uplink evidence', active:true, tosidebar:true, console:false, tostatus:false,
    complete:'payload', targetType:'msg', statusVal:'', statusType:'auto', x:750, y:70, wires:[] },

  { id:'inject-stale-v3', type:'inject', z:'flow-iot08-v3', name:'Offline check / 15s', props:[{p:'payload'}], repeat:'15', crontab:'', once:true, onceDelay:5,
    topic:'', payload:'', payloadType:'date', x:170, y:170, wires:[['fn-stale-v3']] },
  { id:'fn-stale-v3', type:'function', z:'flow-iot08-v3', name:'Rule: heartbeat timeout 35s', func:staleFunction, outputs:1, timeout:0, noerr:0,
    initialize:'', finalize:'', libs:[], x:440, y:170, wires:[['fn-notify-v3']] },

  { id:'comment-alert', type:'comment', z:'flow-iot08-v3', name:'TỰ ĐỘNG HÓA → EMAIL: forced door · 3 lần sai · offline · ngoài giờ hành chính', info:'Các rule chạy ở middleware, độc lập với rule cục bộ của ESP32. Kênh cảnh báo duy nhất là Email (SMTP).', x:280, y:230, wires:[] },
  { id:'inject-notify-test-v3', type:'inject', z:'flow-iot08-v3', name:'Test Notify', props:[{p:'payload'}], repeat:'', crontab:'', once:false, onceDelay:0.1,
    topic:'', payload:'✅ Kênh cảnh báo Email của RFID Smart Lock hoạt động', payloadType:'str', x:170, y:290, wires:[['fn-notify-v3']] },
  { id:'fn-notify-v3', type:'function', z:'flow-iot08-v3', name:'Notify: Email / debug', func:notifyFunction, outputs:2, timeout:0, noerr:0,
    initialize:'', finalize:'', libs:[], x:470, y:290, wires:[['email-v3'],['debug-notify-skip-v3']] },
  // node-red-node-email (built into the image via Containerfile). SMTP settings are
  // ${ENV} placeholders substituted by Node-RED on deploy, so the flow never holds a secret;
  // with the variables unset the node sits idle and fn-notify-v3 never routes to it.
  // name must stay '' so the node honours msg.to.
  { id:'email-v3', type:'e-mail', z:'flow-iot08-v3', name:'', dname:'Email SMTP (env)', server:'${EMAIL_SMTP_HOST}', port:'${EMAIL_SMTP_PORT}',
    authtype:'BASIC', saslformat:true, token:'', secure:false, tls:true,
    credentials:{ userid:'${EMAIL_SMTP_USER}', password:'${EMAIL_SMTP_PASS}' }, x:750, y:270, wires:[] },
  { id:'debug-notify-skip-v3', type:'debug', z:'flow-iot08-v3', name:'Notify disabled / reason', active:true, tosidebar:true, console:false, tostatus:false,
    complete:'payload', targetType:'msg', statusVal:'', statusType:'auto', x:760, y:320, wires:[] },

  { id:'comment-app', type:'comment', z:'flow-iot08-v3', name:'TẦNG 4: Web Dashboard không cần cài palette', info:'Mở /rfidlock trên máy chạy Node-RED.', x:220, y:400, wires:[] },
  { id:'http-dashboard-v3', type:'http in', z:'flow-iot08-v3', name:'Dashboard page', url:'/rfidlock', method:'get', upload:false, swaggerDoc:'', x:150, y:460, wires:[['template-dashboard-v3']] },
  { id:'template-dashboard-v3', type:'template', z:'flow-iot08-v3', name:'RFID Lock dashboard HTML', field:'payload', fieldType:'msg', format:'handlebars', syntax:'plain', template:dashboard,
    output:'str', x:430, y:460, wires:[['http-dashboard-response-v3']] },
  { id:'http-dashboard-response-v3', type:'http response', z:'flow-iot08-v3', name:'Dashboard response', statusCode:'', headers:{'content-type':'text/html; charset=utf-8'}, x:730, y:460, wires:[] },

  { id:'http-state-v3', type:'http in', z:'flow-iot08-v3', name:'GET application state', url:'/rfidlock/api/state', method:'get', upload:false, swaggerDoc:'', x:170, y:520, wires:[['fn-state-api-v3']] },
  { id:'fn-state-api-v3', type:'function', z:'flow-iot08-v3', name:'Read flow context', func:stateApiFunction, outputs:1, timeout:0, noerr:0,
    initialize:'', finalize:'', libs:[], x:430, y:520, wires:[['http-state-response-v3']] },
  { id:'http-state-response-v3', type:'http response', z:'flow-iot08-v3', name:'JSON state response', statusCode:'', headers:{}, x:720, y:520, wires:[] },

  { id:'comment-down', type:'comment', z:'flow-iot08-v3', name:'TẦNG 4 → 3 → 2 → 1: downlink + ACK', info:'Dashboard phát lệnh; ESP32 trả ACK theo request_id.', x:240, y:590, wires:[] },
  { id:'http-command-v3', type:'http in', z:'flow-iot08-v3', name:'POST remote command', url:'/rfidlock/api/command', method:'post', upload:false, swaggerDoc:'', x:170, y:650, wires:[['fn-command-v3']] },
  { id:'fn-command-v3', type:'function', z:'flow-iot08-v3', name:'Validate + HMAC + nonce + request_id', func:commandFunction, outputs:2, timeout:0, noerr:0,
    initialize:'', finalize:'', libs:[{ var:'crypto', module:'crypto' }], x:460, y:650, wires:[['mqtt-out-v3','debug-command-v3'],['http-command-response-v3']] },
  { id:'mqtt-out-v3', type:'mqtt out', z:'flow-iot08-v3', name:'Downlink command', topic:'', qos:'', retain:'', respTopic:'', contentType:'', userProps:'', correl:'', expiry:'',
    broker:'mqtt-broker-v3', x:760, y:630, wires:[] },
  { id:'debug-command-v3', type:'debug', z:'flow-iot08-v3', name:'Command metadata evidence', active:true, tosidebar:true, console:false, tostatus:false,
    complete:'topic', targetType:'msg', statusVal:'', statusType:'auto', x:780, y:680, wires:[] },
  { id:'http-command-response-v3', type:'http response', z:'flow-iot08-v3', name:'HTTP 202 / validation error', statusCode:'', headers:{}, x:770, y:730, wires:[] },

  { id:'catch-v3', type:'catch', z:'flow-iot08-v3', name:'Catch flow errors', scope:null, uncaught:false, x:160, y:790, wires:[['debug-error-v3']] },
  { id:'debug-error-v3', type:'debug', z:'flow-iot08-v3', name:'Flow errors', active:true, tosidebar:true, console:false, tostatus:false,
    complete:'true', targetType:'full', statusVal:'', statusType:'auto', x:400, y:790, wires:[] }
];

fs.writeFileSync(path.join(__dirname, 'node-red-flow.json'), JSON.stringify(flow, null, 2) + '\n');
