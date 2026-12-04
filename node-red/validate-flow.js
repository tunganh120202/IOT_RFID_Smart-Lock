const fs = require('fs');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');

const flowPath = path.join(__dirname, 'node-red-flow.json');
const nodes = JSON.parse(fs.readFileSync(flowPath, 'utf8'));
const ids = new Set(nodes.map(node => node.id));
assert.strictEqual(ids.size, nodes.length, 'Duplicate Node-RED node id');

// Mirror Node-RED's function-node runtime: each libs[] entry becomes a named variable.
const ALLOWED_LIBS = ['crypto'];
const libsOf = node => (node.libs || []).map(lib => {
  assert(ALLOWED_LIBS.includes(lib.module), `Unexpected module ${lib.module} in ${node.id}`);
  assert(/^[A-Za-z_$][\w$]*$/.test(lib.var), `Invalid lib var ${lib.var} in ${node.id}`);
  return lib;
});
const compile = node => new Function('msg', 'flow', 'node', 'env', ...libsOf(node).map(lib => lib.var), node.func);

for (const node of nodes) {
  for (const output of node.wires || []) {
    for (const target of output) assert(ids.has(target), `Missing wire target ${target}`);
  }
  if (node.type === 'function') compile(node);
}

const byId = id => nodes.find(node => node.id === id);
const store = new Map();
const flow = { get: key => store.get(key), set: (key, value) => store.set(key, value) };
const node = { warn: () => {} };
const COMMAND_SECRET = 'iot08-demo-change-me';
const env = { get: key => key === 'RFIDLOCK_CMD_TOKEN' ? COMMAND_SECRET : undefined };
const run = (id, msg, customEnv) => {
  const target = byId(id);
  return compile(target)(msg, flow, node, customEnv || env, ...libsOf(target).map(lib => require(lib.module)));
};

// Prefix comes from the generated mqtt-in node so the tests follow generate-flow.js.
const TOPIC_PREFIX = byId('mqtt-in-v3').topic.replace(/\/\+\/\+$/, '');
assert(TOPIC_PREFIX.endsWith('-023fb2'), 'Topic prefix must carry the group-specific suffix (must match include/config.h)');
const deviceId = 'A1B2C3D4E5F6';
const root = `${TOPIC_PREFIX}/${deviceId}`;
let result = run('fn-ingest-v3', {
  topic: root + '/state',
  payload: JSON.stringify({ device_id: deviceId, state: 'LOCKED', door: 'closed', users: 1 })
});
assert(result[0].payload.data.state === 'LOCKED');
assert(store.get('lockModel').devices[deviceId]);

for (let i = 0; i < 3; i++) {
  result = run('fn-ingest-v3', {
    topic: root + '/event',
    payload: JSON.stringify({ event: 'access', result: 'wrong_pin', event_id: `e-${i}` })
  });
}
assert(result[1] && result[1].payload.includes('3 lần'));

const savedDateNow = Date.now;
try {
  const offDeviceId = 'OFFHOURS0001';
  const offRoot = `${TOPIC_PREFIX}/${offDeviceId}`;

  Date.now = () => new Date(2024, 0, 6, 22, 0, 0).getTime(); // Saturday 22:00 -> outside office hours (weekend)
  result = run('fn-ingest-v3', {
    topic: offRoot + '/event',
    payload: JSON.stringify({ event: 'access', result: 'granted', event_id: 'off-1' })
  });
  assert(result[1] && result[1].payload.includes('ngoài giờ'), 'Expected after-hours alert for weekend swipe');

  Date.now = () => new Date(2024, 0, 2, 10, 0, 0).getTime(); // Tuesday 10:00 -> inside default office hours
  result = run('fn-ingest-v3', {
    topic: offRoot + '/event',
    payload: JSON.stringify({ event: 'access', result: 'granted', event_id: 'off-2' })
  });
  assert(result[1] === null, 'Expected no alert for in-hours swipe');
} finally {
  Date.now = savedDateNow;
}

// M5: alert cooldown is per device + alarm type; redelivery of identical bytes is dropped separately.
{
  const alarmDeviceId = 'ALARMDEV0001';
  const alarmRoot = `${TOPIC_PREFIX}/${alarmDeviceId}`;
  const firstForced = JSON.stringify({ event_id: `${alarmDeviceId}-1`, alarm: 'forced_open', detail: 'x', uptime_ms: 1000 });
  result = run('fn-ingest-v3', { topic: alarmRoot + '/alarm', payload: firstForced });
  assert(result[1] && result[1].payload.includes('forced_open'), 'First forced_open must alert');
  const historyAfterFirst = store.get('lockModel').devices[alarmDeviceId].history.length;

  result = run('fn-ingest-v3', { topic: alarmRoot + '/alarm', payload: firstForced });
  assert(result === null, 'Exact redelivery must be dropped');
  assert.strictEqual(store.get('lockModel').devices[alarmDeviceId].history.length, historyAfterFirst, 'Redelivery must not duplicate history');

  result = run('fn-ingest-v3', { topic: alarmRoot + '/alarm',
    payload: JSON.stringify({ event_id: `${alarmDeviceId}-2`, alarm: 'forced_open', detail: 'x', uptime_ms: 2000 }) });
  assert(result[0] && result[1] === null, 'Second forced_open within cooldown: history yes, alert no');
  assert.strictEqual(store.get('lockModel').devices[alarmDeviceId].history.length, historyAfterFirst + 1);

  result = run('fn-ingest-v3', { topic: alarmRoot + '/alarm',
    payload: JSON.stringify({ event_id: `${alarmDeviceId}-3`, alarm: 'authentication_lockout', detail: 'cooldown_ms=30000', uptime_ms: 3000 }) });
  assert(result[1] && result[1].payload.includes('authentication_lockout'), 'Different alarm type must still alert');
}

// M2: state API exposes the optional device pin.
result = run('fn-state-api-v3', {}, { get: key => key === 'RFIDLOCK_DEVICE_ID' ? deviceId : undefined });
assert.strictEqual(result.payload.pinned_device_id, deviceId);
assert(result.payload.devices[deviceId], 'State API must still return the model');
result = run('fn-state-api-v3', {}, { get: () => undefined });
assert.strictEqual(result.payload.pinned_device_id, null);

// State API: the exact shape dashboard/app.js reads (pickDevice, applyDevice, mergeHistory).
{
  const api = run('fn-state-api-v3', {}, { get: () => undefined });
  assert(api.headers['content-type'].includes('application/json'), 'State API must answer JSON');
  assert.strictEqual(api.headers['cache-control'], 'no-store', 'State API must not be cached by the browser');
  assert(api.payload.devices && typeof api.payload.devices === 'object' && !Array.isArray(api.payload.devices), 'devices must be an object keyed by id');
  assert.strictEqual(typeof api.payload.updated_at, 'number');
  assert(Object.keys(api.payload.devices).length >= 1);
  for (const [id, dev] of Object.entries(api.payload.devices)) {
    assert.strictEqual(dev.device_id, id, 'device_id must equal the map key');
    assert.strictEqual(typeof dev.online, 'boolean');
    assert.strictEqual(typeof dev.last_seen, 'number');
    assert(dev.state && typeof dev.state === 'object', 'state must be an object');
    assert(Array.isArray(dev.history), 'history must be an array');
    assert.strictEqual(typeof dev.base, 'string');
  }

  // No device has published yet: still a valid, empty model rather than an error.
  const savedModel = store.get('lockModel');
  store.delete('lockModel');
  try {
    const empty = run('fn-state-api-v3', {}, { get: () => undefined });
    assert.deepStrictEqual(empty.payload.devices, {}, 'Empty model must expose an empty devices map');
    assert.strictEqual(typeof empty.payload.updated_at, 'number');
    assert.strictEqual(empty.payload.pinned_device_id, null);
  } finally {
    store.set('lockModel', savedModel);
  }

  // Pinned via RFIDLOCK_DEVICE_ID but that device has not appeared: the API must
  // report the pin and the dashboard's pickDevice() must yield null (waiting screen),
  // never fall back to another device on the same prefix.
  const ghostId = 'GHOST0001';
  const pinned = run('fn-state-api-v3', {}, { get: key => key === 'RFIDLOCK_DEVICE_ID' ? ghostId : undefined });
  assert.strictEqual(pinned.payload.pinned_device_id, ghostId);
  assert(!(ghostId in pinned.payload.devices), 'Pinned-but-absent device must not be fabricated');
  const pickDevice = (model, pinnedId) => Object.values(model.devices).find(d => d.device_id === pinnedId) || null;
  assert.strictEqual(pickDevice(pinned.payload, ghostId), null, 'Dashboard must find no device when the pin is absent');
  assert(Object.keys(pinned.payload.devices).length >= 1, 'Other devices are still listed alongside an absent pin');
  assert(!('pinned_device_id' in store.get('lockModel')), 'pin must not be written back into flow context');
}

// Stale rule: heartbeat timeout marks offline, alerts once, leaves fresh devices alone.
{
  const savedModel = store.get('lockModel');
  const savedDateNowStale = Date.now;
  const now = new Date(2024, 0, 2, 10, 0, 0).getTime();
  const makeDevice = (id, online, lastSeen) => ({
    device_id: id, base: `${TOPIC_PREFIX}/${id}`, online, last_seen: lastSeen, state: {}, history: []
  });
  try {
    Date.now = () => now;

    store.set('lockModel', { devices: { STALE0000001: makeDevice('STALE0000001', true, now - 40000) }, updated_at: 0 });
    let stale = run('fn-stale-v3', {});
    assert(Array.isArray(stale[0]) && stale[0].length === 1, 'Overdue heartbeat must produce exactly one alert');
    assert.strictEqual(stale[0][0].device_id, 'STALE0000001');
    assert(stale[0][0].payload.includes('35 giây'));
    assert.strictEqual(stale[0][0].severity, 'warning');
    assert.strictEqual(stale[0][0].alert_type, 'heartbeat_timeout');
    let model = store.get('lockModel');
    assert.strictEqual(model.devices.STALE0000001.online, false, 'Overdue device must be marked offline');
    const lastHistory = model.devices.STALE0000001.history.at(-1);
    assert.strictEqual(lastHistory.kind, 'availability');
    assert.strictEqual(lastHistory.data, 'stale_timeout');
    assert.strictEqual(model.updated_at, now);

    store.set('lockModel', { devices: { FRESH0000001: makeDevice('FRESH0000001', true, now - 10000) }, updated_at: 0 });
    stale = run('fn-stale-v3', {});
    assert.deepStrictEqual(stale, [null], 'Device within the heartbeat window must stay silent');
    model = store.get('lockModel');
    assert.strictEqual(model.devices.FRESH0000001.online, true);
    assert.strictEqual(model.devices.FRESH0000001.history.length, 0, 'Fresh device history must be untouched');

    store.set('lockModel', {
      devices: {
        OVERDUE00001: makeDevice('OVERDUE00001', true, now - 60000),
        FRESH0000002: makeDevice('FRESH0000002', true, now - 5000),
        ALREADYOFF01: makeDevice('ALREADYOFF01', false, now - 90000)
      },
      updated_at: 0
    });
    stale = run('fn-stale-v3', {});
    assert.strictEqual(stale[0].length, 1, 'Only the overdue online device may alert');
    assert.strictEqual(stale[0][0].device_id, 'OVERDUE00001');
    model = store.get('lockModel');
    assert.strictEqual(model.devices.OVERDUE00001.online, false);
    assert.strictEqual(model.devices.OVERDUE00001.history.length, 1);
    assert.strictEqual(model.devices.FRESH0000002.online, true);
    assert.strictEqual(model.devices.FRESH0000002.history.length, 0);
    assert.strictEqual(model.devices.ALREADYOFF01.online, false);
    assert.strictEqual(model.devices.ALREADYOFF01.history.length, 0, 'Already-offline device must not be re-alerted');

    store.set('lockModel', { devices: {}, updated_at: 0 });
    assert.deepStrictEqual(run('fn-stale-v3', {}), [null], 'Empty model must not throw');
  } finally {
    Date.now = savedDateNowStale;
    store.set('lockModel', savedModel);
  }
}

// Notify outputs: [email, debug]. Email is the only channel; with no SMTP env it falls to debug.
let notifyResult = run('fn-notify-v3', { payload: 'test alert' }, { get: () => undefined });
assert(notifyResult.length === 2, 'Notify must return exactly two outputs');
assert(notifyResult[0] === null, 'Without SMTP env nothing may be sent');
assert(notifyResult[1] && notifyResult[1].payload.reason.includes('no channel configured'));

// No leftover chat-channel plumbing anywhere in the flow.
for (const candidate of nodes) {
  const haystack = [candidate.id, candidate.name, candidate.dname, candidate.label].filter(Boolean).join(' ').toLowerCase();
  assert(!haystack.includes('telegram'), `Node still mentions telegram: ${candidate.id}`);
  assert(!haystack.includes('discord'), `Node still mentions discord: ${candidate.id}`);
}
assert(!JSON.stringify(nodes).toLowerCase().includes('telegram'), 'Flow must not contain telegram anywhere');
assert(!JSON.stringify(nodes).toLowerCase().includes('discord'), 'Flow must not contain discord anywhere');
assert(nodes.every(candidate => candidate.type !== 'http request'), 'Chat webhooks removed: no http request node should remain');

// Email channel: e-mail node from node-red-node-email, SMTP settings as env placeholders only.
{
  const EMAIL_ENV = {
    EMAIL_SMTP_HOST: 'smtp.example.test', EMAIL_SMTP_PORT: '587',
    EMAIL_SMTP_USER: 'lock@example.test', EMAIL_SMTP_PASS: 'app-password', EMAIL_TO: 'admin@example.test'
  };
  const emailEnv = (overrides = {}) => ({ get: key => ({ ...EMAIL_ENV, ...overrides })[key] });

  const emailNodes = nodes.filter(node => node.type === 'e-mail');
  assert.strictEqual(emailNodes.length, 1, 'Flow must contain exactly one e-mail node');
  const emailNode = emailNodes[0];
  assert.strictEqual(emailNode.id, 'email-v3');
  const notifyNode = byId('fn-notify-v3');
  assert.strictEqual(notifyNode.outputs, 2, 'Notify must expose exactly email + debug outputs');
  assert.strictEqual(notifyNode.name, 'Notify: Email / debug');
  assert.deepStrictEqual(notifyNode.wires[0], ['email-v3'], 'Email output of fn-notify-v3 must feed the e-mail node');
  assert.deepStrictEqual(notifyNode.wires[1], ['debug-notify-skip-v3'], 'Debug output must feed the skip-reason debug node');
  assert.strictEqual(emailNode.name, '', 'e-mail node name must be empty so msg.to (EMAIL_TO) is honoured');
  const placeholder = /^\$\{EMAIL_SMTP_[A-Z]+\}$/;
  assert(placeholder.test(emailNode.server) && placeholder.test(emailNode.port), 'SMTP host/port must be env placeholders');
  assert(emailNode.credentials && placeholder.test(emailNode.credentials.userid) && placeholder.test(emailNode.credentials.password),
    'SMTP credentials must be env placeholders, never literal secrets');
  assert.strictEqual(emailNode.authtype, 'BASIC');
  assert(nodes.every(node => node === emailNode || !('credentials' in node)), 'Only the e-mail node may carry credentials');

  const savedDateNowEmail = Date.now;
  try {
    Date.now = () => Date.UTC(2024, 0, 2, 3, 4, 5); // 03:04:05 UTC = 10:04:05 GMT+7
    const alertMsg = {
      payload: '🚨 RFID LOCK ' + deviceId + '\nforced_open: door opened while LOCKED',
      device_id: deviceId, alert_kind: 'alarm', alert_type: 'forced_open', severity: 'critical',
      data: { alarm: 'forced_open', detail: 'door opened while LOCKED', uptime_ms: 1234 }
    };
    let out = run('fn-notify-v3', alertMsg, emailEnv());
    assert(out[1] === null, 'A dispatched alert must not also land in the debug branch');
    assert(out[0], 'Email output must be produced when all EMAIL_* variables are set');
    assert.strictEqual(out[0].to, EMAIL_ENV.EMAIL_TO);
    assert(out[0].topic.includes('[CRITICAL]') && out[0].topic.includes('[forced_open]') && out[0].topic.includes(deviceId),
      'Subject must carry severity, event type and device: ' + out[0].topic);
    assert(out[0].payload.includes('10:04:05 02/01/2024 (GMT+7)'), 'Body must carry the Vietnam-time stamp: ' + out[0].payload);
    assert(out[0].payload.includes('Thiết bị: ' + deviceId));
    assert(out[0].payload.includes('NGHIÊM TRỌNG') && out[0].payload.includes('forced_open'));
    assert(out[0].payload.includes('door opened while LOCKED') && out[0].payload.includes('"uptime_ms": 1234'), 'Body must include related data');
    assert.strictEqual(out[0].severity, 'critical');
    assert.strictEqual(out[0].alert_type, 'forced_open');

    // Test-inject message has no metadata: still a well-formed email.
    out = run('fn-notify-v3', { payload: 'test alert' }, emailEnv());
    assert(out[0] && out[0].topic.includes('[INFO]') && out[0].topic.includes('[test]') && out[0].payload.includes('Thiết bị: không rõ'));

    // Any one variable missing disables the channel silently.
    for (const missing of Object.keys(EMAIL_ENV)) {
      out = run('fn-notify-v3', alertMsg, emailEnv({ [missing]: undefined }));
      assert(out[0] === null, 'Missing ' + missing + ' must disable email');
      assert(out[1] && out[1].payload.reason.includes('no channel configured') && out[1].payload.reason.includes(missing),
        'Debug reason must name the missing variable family');
    }
  } finally {
    Date.now = savedDateNowEmail;
  }

  // M5 applied to email: the cooldown/dedupe decision is made once in ingest, so a burst
  // of alarms produces exactly one email per alert that ingest let through.
  const emailDeviceId = 'EMAILDEV0001';
  const emailRoot = `${TOPIC_PREFIX}/${emailDeviceId}`;
  const forced = JSON.stringify({ event_id: `${emailDeviceId}-1`, alarm: 'forced_open', detail: 'x', uptime_ms: 1000 });
  const uplinks = [
    forced,
    forced, // exact redelivery
    JSON.stringify({ event_id: `${emailDeviceId}-2`, alarm: 'forced_open', detail: 'x', uptime_ms: 2000 }), // within cooldown
    JSON.stringify({ event_id: `${emailDeviceId}-3`, alarm: 'authentication_lockout', detail: 'cooldown_ms=30000', uptime_ms: 3000 })
  ];
  let emails = 0, alerts = 0;
  for (const payload of uplinks) {
    const ingest = run('fn-ingest-v3', { topic: emailRoot + '/alarm', payload });
    if (!ingest || !ingest[1]) continue;
    alerts++;
    const out = run('fn-notify-v3', ingest[1], emailEnv());
    if (out[0]) emails++;
  }
  assert.strictEqual(alerts, 2, 'Ingest must pass exactly two alerts for this sequence (redelivery + cooldown dropped)');
  assert.strictEqual(emails, alerts, 'Every alert ingest passes must produce exactly one email');
}

// Same check the ESP32 performs in verifyCommandSignature(): HMAC-SHA256 over
// request_id|cmd|nonce|uid|pin, compared in constant time.
const verifyCommand = (payload, key) => {
  const message = [payload.request_id, payload.cmd, String(payload.nonce), payload.uid || '', payload.pin || ''].join('|');
  const expected = crypto.createHmac('sha256', key).update(message).digest();
  const received = Buffer.from(String(payload.sig || ''), 'hex');
  return received.length === expected.length && crypto.timingSafeEqual(received, expected);
};

result = run('fn-command-v3', { payload: { device_id: deviceId, cmd: 'unlock' } });
assert(result[0].topic === root + '/cmd');
assert(result[0].retain === false && result[0].qos === 1);
assert(result[1].statusCode === 202);
const unlockPayload = JSON.parse(result[0].payload);
assert(!('token' in unlockPayload), 'Secret must not be sent on the wire');
assert(!result[0].payload.includes(COMMAND_SECRET), 'Secret must not appear anywhere in the command');
assert(/^[0-9a-f]{64}$/.test(unlockPayload.sig), 'sig must be HMAC-SHA256 hex');
assert(verifyCommand(unlockPayload, COMMAND_SECRET), 'Valid signature must verify');

const flipHex = hex => (hex[0] === '0' ? '1' : '0') + hex.slice(1);
assert(!verifyCommand({ ...unlockPayload, sig: flipHex(unlockPayload.sig) }, COMMAND_SECRET), 'Corrupted sig must be rejected');
assert(!verifyCommand({ ...unlockPayload, cmd: 'enroll' }, COMMAND_SECRET), 'Tampered cmd must be rejected');
assert(!verifyCommand({ ...unlockPayload, nonce: unlockPayload.nonce + 1 }, COMMAND_SECRET), 'Tampered nonce must be rejected');
assert(!verifyCommand({ ...unlockPayload, request_id: 'X' + unlockPayload.request_id.slice(1) }, COMMAND_SECRET), 'Tampered request_id must be rejected');
assert(!verifyCommand({ ...unlockPayload, sig: '' }, COMMAND_SECRET), 'Missing sig must be rejected');
assert(!verifyCommand(unlockPayload, 'wrong-key'), 'Wrong key must be rejected');

result = run('fn-command-v3', { payload: { device_id: deviceId, cmd: 'enroll', uid: 'a1b2c3d4', pin: '2468' } });
assert(result[1].statusCode === 202);
const enrollPayload = JSON.parse(result[0].payload);
assert(enrollPayload.uid === 'A1B2C3D4' && enrollPayload.pin === '2468');
assert(verifyCommand(enrollPayload, COMMAND_SECRET), 'uid/pin must be covered by the signature');
assert(!verifyCommand({ ...enrollPayload, pin: '0000' }, COMMAND_SECRET), 'Tampered pin must be rejected');
assert(!verifyCommand({ ...enrollPayload, uid: 'FFFFFFFF' }, COMMAND_SECRET), 'Tampered uid must be rejected');
assert(enrollPayload.nonce > unlockPayload.nonce, 'Nonce must stay strictly increasing');

// M8: only the fields that go on the wire are signed; extra uid/pin from the client are dropped.
result = run('fn-command-v3', { payload: { device_id: deviceId, cmd: 'revoke', uid: 'a1b2c3d4', pin: '2468' } });
assert(result[1].statusCode === 202);
const revokePayload = JSON.parse(result[0].payload);
assert(revokePayload.uid === 'A1B2C3D4' && !('pin' in revokePayload), 'revoke must carry uid only');
assert(verifyCommand(revokePayload, COMMAND_SECRET), 'revoke sent with a stray pin must still verify on the device');

result = run('fn-command-v3', { payload: { device_id: deviceId, cmd: 'unlock', uid: 'a1b2c3d4', pin: '2468' } });
assert(result[1].statusCode === 202);
const strayUnlock = JSON.parse(result[0].payload);
assert(!('uid' in strayUnlock) && !('pin' in strayUnlock), 'unlock must not carry uid/pin');
assert(verifyCommand(strayUnlock, COMMAND_SECRET), 'unlock sent with stray uid/pin must still verify on the device');

// A device persisted (localfilesystem context) with an OLD prefix base must have its
// base refreshed by the next valid uplink, so commands publish to the current topic.
{
  const staleId = 'STALEBASE01';
  const oldPrefix = 'huit/iot08/rfidlock-v3'; // before the -023fb2 suffix existed
  const model = store.get('lockModel');
  model.devices[staleId] = {
    device_id: staleId, base: oldPrefix + '/' + staleId,
    online: true, last_seen: Date.now(), state: {}, history: []
  };
  store.set('lockModel', model);

  run('fn-ingest-v3', { topic: `${TOPIC_PREFIX}/${staleId}/state`, payload: JSON.stringify({ state: 'LOCKED' }) });
  assert.strictEqual(store.get('lockModel').devices[staleId].base, `${TOPIC_PREFIX}/${staleId}`,
    'A valid uplink must refresh a stale device base to the current TOPIC_PREFIX');

  const cmd = run('fn-command-v3', { payload: { device_id: staleId, cmd: 'unlock' } });
  assert.strictEqual(cmd[0].topic, `${TOPIC_PREFIX}/${staleId}/cmd`,
    'Command must publish to the current prefix topic, not the stale base');
}

result = run('fn-command-v3', { payload: { device_id: deviceId, cmd: 'unlock' } }, { get: () => undefined });
assert(result[0] === null && result[1].statusCode === 500, 'Missing key must fail closed, not fall back');

result = run('fn-command-v3', { payload: { device_id: deviceId, cmd: 'enroll', uid: 'BAD', pin: '1' } });
assert(result[0] === null);
assert(result[1].statusCode === 400);

const dashboardNode = byId('template-dashboard-v3');
const dashboard = dashboardNode.template;
assert.strictEqual(dashboardNode.syntax, 'plain', 'Dashboard template must not be mustache-processed');
assert(!dashboard.includes('{{'), 'Dashboard still contains an unreplaced {{ placeholder');
const style = dashboard.match(/<style>([\s\S]*?)<\/style>/i);
assert(style && style[1].trim().length > 0, 'Dashboard styles not assembled');
assert(style[1].includes('prefers-reduced-motion'), 'Dashboard must honour prefers-reduced-motion');
assert(style[1].includes('[data-state='), 'Dashboard colour must derive from body[data-state]');
const viewport = dashboard.match(/<meta name="viewport" content="([^"]*)"/i);
assert(viewport, 'Dashboard viewport meta not found');
assert(!/user-scalable\s*=\s*no|maximum-scale/i.test(viewport[1]), 'Dashboard must stay zoomable');
const script = dashboard.match(/<script>([\s\S]*?)<\/script>/i);
assert(script && script[1].trim().length > 0, 'Dashboard script not assembled');
new Function(script[1]);
assert(script[1].includes('/rfidlock/api/state') && script[1].includes('/rfidlock/api/command'), 'Dashboard must use the existing API endpoints');
assert(!script[1].includes('device.ack'), 'Dashboard must match ACKs through history, not the single latest device.ack');
assert(script[1].includes("kind === 'ack'"), 'Dashboard must scan history for ack items');
assert(script[1].includes('pinned_device_id'), 'Dashboard must honour the pinned device');
const httpEndpoints = nodes.filter(node => node.type === 'http in').map(node => node.url).sort();
assert.deepStrictEqual(httpEndpoints, ['/rfidlock', '/rfidlock/api/command', '/rfidlock/api/state'], 'Unexpected HTTP endpoint set');

console.log(`PASS: ${nodes.length} nodes, wires, functions, rules (incl. office-hours, alarm cooldown, redelivery, stale heartbeat), notify (email only, no chat channels left), state API (shape, empty, absent pin), command API (HMAC, stray fields) and dashboard syntax`);
