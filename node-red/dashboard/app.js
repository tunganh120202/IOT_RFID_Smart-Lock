/* RFID Smart Lock dashboard — app.js
   Được generate-flow.js ghép vào thẻ script của index.html. Không dùng thư viện ngoài.
   API giữ nguyên: GET /rfidlock/api/state, POST /rfidlock/api/command. */
'use strict';

const $ = id => document.getElementById(id);
const body = document.body;
const POLL_MS = 1500;
const MAX_EVENTS = 200;
const PAGE = 50;
const ACK_TIMEOUT_MS = 8000;

/* ---------- an toàn: mọi dữ liệu từ MQTT đi qua đây trước khi vào innerHTML ---------- */
function esc(value) {
  return String(value ?? '').replace(/[&<>'"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));
}

const storage = {
  get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* private mode */ } }
};

/* ---------- từ điển tiếng Việt ---------- */
const STATE_TEXT = {
  LOCKED:   { name: 'Đã khóa',   icon: 'i-lock' },
  UNLOCKED: { name: 'Đang mở',   icon: 'i-unlock' },
  LOCKOUT:  { name: 'Khóa tạm',  icon: 'i-lockout' },
  ALARM:    { name: 'Báo động',  icon: 'i-alarm' },
  UNKNOWN:  { name: 'Chưa có dữ liệu', icon: 'i-offline' }
};
const CMD_VI = {
  unlock: 'mở khóa khẩn cấp', clear_alarm: 'xóa báo động', status: 'lấy trạng thái',
  reset_failures: 'xóa bộ đếm sai', enroll: 'thêm thẻ', revoke: 'thu hồi thẻ'
};
const REASON_VI = {
  relay_energized: 'relay đã cấp điện', alarm_cleared: 'đã xóa báo động', not_in_alarm: 'không ở trạng thái báo động',
  close_door_first: 'cần đóng cửa trước', state_published: 'đã gửi trạng thái', failure_counter_reset: 'đã xóa bộ đếm',
  enrolled: 'đã thêm thẻ', updated: 'đã cập nhật thẻ', revoked: 'đã thu hồi thẻ', user_store_full: 'bộ nhớ thẻ đầy',
  uid_not_found: 'không tìm thấy UID', invalid_uid_or_pin: 'UID hoặc PIN không hợp lệ', invalid_uid: 'UID không hợp lệ',
  invalid_length: 'lệnh quá dài', invalid_json: 'JSON lỗi', invalid_request_id: 'request_id không hợp lệ',
  authentication_failed: 'chữ ký HMAC sai', unknown_command: 'lệnh không hỗ trợ', replayed_or_old_nonce: 'nonce cũ / phát lại',
  unknown_device: 'thiết bị chưa xuất hiện', unsupported_command: 'lệnh không hỗ trợ',
  server_misconfigured_missing_RFIDLOCK_CMD_TOKEN: 'Node-RED thiếu RFIDLOCK_CMD_TOKEN'
};
const LOCK_REASON_VI = {
  locked: 'khóa lại', unlock_timeout: 'hết thời gian mở, khóa lại', door_closed_after_access: 'cửa đã đóng sau khi vào, khóa lại',
  lockout_expired: 'hết thời gian khóa tạm, khóa lại', alarm_cleared_remote: 'xóa báo động từ xa, khóa lại',
  lockout_reset_remote: 'xóa khóa tạm từ xa, khóa lại'
};
const ALARM_VI = {
  forced_open: 'BÁO ĐỘNG: cửa bị mở khi chưa được cấp quyền',
  door_held: 'BÁO ĐỘNG: cửa mở quá lâu sau khi vào',
  authentication_lockout: 'Khóa tạm sau nhiều lần xác thực sai',
  boot_door_open: 'BÁO ĐỘNG: cửa đang mở lúc khởi động'
};

const uidTag = uid => uid ? ` <span class="mono">${esc(uid)}</span>` : '';

/* describe(): kind/result -> { icon, kind (cho vạch trái), html (đã escape) } */
function describe(item) {
  const data = item.data;
  const kind = item.kind;
  if (kind === 'availability') {
    const value = String(data);
    if (value === 'online') return { icon: 'i-boot', kind: 'availability', html: 'Thiết bị đã kết nối (online)' };
    if (value === 'stale_timeout') return { icon: 'i-offline', kind: 'availability', html: 'Mất heartbeat quá 35 giây — coi như offline' };
    return { icon: 'i-offline', kind: 'availability', html: 'Thiết bị mất kết nối (LWT offline)' };
  }
  const d = (data && typeof data === 'object') ? data : {};
  if (kind === 'alarm') {
    const text = ALARM_VI[d.alarm] || `Cảnh báo: ${esc(d.alarm || 'không rõ')}`;
    const detail = d.detail ? ` <span class="mono">${esc(d.detail)}</span>` : '';
    return { icon: d.alarm === 'authentication_lockout' ? 'i-lockout' : 'i-alarm', kind: 'alarm', html: text + detail };
  }
  if (kind === 'ack') {
    const ok = d.status === 'accepted';
    const reason = REASON_VI[d.reason] || esc(d.reason || '');
    return { icon: ok ? 'i-ack' : 'i-reject', kind: 'ack',
      html: `${ok ? 'Thiết bị chấp nhận' : 'Thiết bị từ chối'} lệnh ${esc(CMD_VI[d.command] || d.command || '?')}${reason ? ' — ' + reason : ''}` };
  }
  if (kind === 'event') {
    const ev = d.event, r = d.result, uid = d.uid;
    if (ev === 'access') {
      switch (r) {
        case 'granted': return { icon: 'i-card', kind: 'granted', html: 'Mở cửa: thẻ' + uidTag(uid) + ' xác thực đúng' };
        case 'remote_unlock': return { icon: 'i-unlock', kind: 'granted', html: 'Mở khóa từ xa qua Node-RED' };
        case 'wrong_pin': return { icon: 'i-reject', kind: 'denied', html: 'Sai PIN với thẻ' + uidTag(uid) };
        case 'unknown_card': return { icon: 'i-reject', kind: 'denied', html: 'Thẻ lạ' + uidTag(uid) + ' bị từ chối' };
        case 'pin_timeout': return { icon: 'i-lockout', kind: 'denied', html: 'Hết giờ nhập PIN cho thẻ' + uidTag(uid) };
        case 'close_door_first': return { icon: 'i-door', kind: 'denied', html: 'Từ chối mở: cần đóng cửa trước' };
        default: return { icon: 'i-card', kind: 'denied', html: 'Truy cập: ' + esc(r) + uidTag(uid) };
      }
    }
    if (ev === 'door') return { icon: 'i-door', kind: 'event', html: r === 'opened' ? 'Cửa mở' : r === 'closed' ? 'Cửa đóng' : 'Cửa: ' + esc(r) };
    if (ev === 'lock') return { icon: 'i-lock', kind: 'event', html: 'Khóa: ' + (LOCK_REASON_VI[r] || esc(r)) };
    if (ev === 'boot') return { icon: 'i-boot', kind: 'event', html: 'Thiết bị khởi động, sẵn sàng' };
    if (ev === 'alarm_cleared_local') return { icon: 'i-bell-off', kind: 'event', html: 'Xóa báo động tại chỗ bằng thẻ' + uidTag(uid) };
    if (ev === 'alarm_cleared_remote') return { icon: 'i-bell-off', kind: 'alarm', html: 'Mở khóa khẩn cấp từ xa ghi đè báo động' + (r === 'override_door_open' ? ' (cửa đang mở)' : '') };
    if (ev === 'admin') {
      const src = d.source === 'node_red' ? ' (từ dashboard)' : d.source === 'keypad' ? ' (tại bàn phím)' : '';
      switch (r) {
        case 'enrolled': return { icon: 'i-admin', kind: 'event', html: 'Đã thêm thẻ' + uidTag(uid) + src };
        case 'updated': return { icon: 'i-admin', kind: 'event', html: 'Đã cập nhật thẻ' + uidTag(uid) + src };
        case 'revoked': return { icon: 'i-admin', kind: 'event', html: 'Đã thu hồi thẻ' + uidTag(uid) + src };
        case 'store_full': return { icon: 'i-reject', kind: 'denied', html: 'Không thêm được thẻ: bộ nhớ đầy' };
        case 'uid_not_found': return { icon: 'i-reject', kind: 'denied', html: 'Không thu hồi được: UID không tồn tại' };
        case 'wrong_admin_pin': return { icon: 'i-reject', kind: 'denied', html: 'Sai PIN quản trị tại bàn phím' };
        case 'input_timeout': return { icon: 'i-lockout', kind: 'event', html: 'Hết giờ nhập ở bàn phím' };
        case 'session_timeout': return { icon: 'i-lockout', kind: 'event', html: 'Hết phiên quản trị tại bàn phím' };
        default: return { icon: 'i-admin', kind: 'event', html: 'Quản trị: ' + esc(r) + uidTag(uid) };
      }
    }
    return { icon: 'i-boot', kind: 'event', html: 'Sự kiện ' + esc(ev) + (r ? ': ' + esc(r) : '') };
  }
  return { icon: 'i-boot', kind: 'event', html: esc(kind) };
}

/* ---------- thời gian: vi-VN, 24 giờ ---------- */
const fmtTime = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const fmtDate = new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit' });
const fmtFull = new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function absolute(ms) {
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay ? fmtTime.format(date) : fmtDate.format(date) + ' ' + fmtTime.format(date);
}
function relative(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return 'vừa xong';
  if (s < 60) return s + ' giây trước';
  if (s < 3600) return Math.floor(s / 60) + ' phút trước';
  if (s < 86400) return Math.floor(s / 3600) + ' giờ trước';
  return absolute(ms);
}

/* ---------- giao diện: theme + rail ---------- */
const lightQuery = matchMedia('(prefers-color-scheme: light)');
const effectiveTheme = () => body.dataset.theme || (lightQuery.matches ? 'light' : 'dark');
function applyThemeButton() {
  const next = effectiveTheme() === 'light' ? 'dark' : 'light';
  $('themeIcon').setAttribute('href', next === 'light' ? '#i-sun' : '#i-moon');
  $('themeBtn').setAttribute('aria-label', next === 'light' ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối');
}
const savedTheme = storage.get('rfidlock.theme');
if (savedTheme === 'light' || savedTheme === 'dark') body.dataset.theme = savedTheme;
applyThemeButton();
lightQuery.addEventListener('change', applyThemeButton);
$('themeBtn').addEventListener('click', () => {
  body.dataset.theme = effectiveTheme() === 'light' ? 'dark' : 'light';
  storage.set('rfidlock.theme', body.dataset.theme);
  applyThemeButton();
});

function applyRail(collapsed) {
  if (collapsed) body.dataset.rail = 'collapsed'; else delete body.dataset.rail;
  $('railBtn').setAttribute('aria-expanded', String(!collapsed));
  $('railBtn').setAttribute('aria-label', collapsed ? 'Mở rộng bảng điều khiển' : 'Thu gọn bảng điều khiển');
}
applyRail(storage.get('rfidlock.rail') === 'collapsed');
$('railBtn').addEventListener('click', () => {
  const collapsed = body.dataset.rail !== 'collapsed';
  applyRail(collapsed);
  storage.set('rfidlock.rail', collapsed ? 'collapsed' : '');
});

// Điện thoại: hai khối thường gập lại, hành động nguy hiểm vẫn hiện.
if (matchMedia('(max-width: 639px)').matches) {
  document.querySelectorAll('.block:not(.block--danger)').forEach(block => { block.open = false; });
}

/* ---------- dải trạng thái ---------- */
let deviceId = '';
let pinnedId = '';   // RFIDLOCK_DEVICE_ID phía Node-RED; rỗng = theo thiết bị thấy gần nhất
function setStatus(name, icon, line) {
  $('statusName').textContent = name;
  $('statusIcon').setAttribute('href', '#' + icon);
  $('statusLine').textContent = line;
}

function applyDevice(device) {
  const state = device.state || {};
  const stateKey = STATE_TEXT[state.state] ? state.state : 'UNKNOWN';
  const online = !!device.online;
  // JS chỉ đổi hai thuộc tính này; toàn bộ màu do CSS suy ra.
  body.dataset.state = stateKey;
  body.dataset.online = String(online);

  const parts = [];
  if (state.door) parts.push(state.door === 'open' ? 'cửa mở' : 'cửa đóng');
  parts.push(online ? 'online' : 'offline');
  if (typeof state.users === 'number') parts.push(state.users + ' thẻ');
  if (stateKey === 'LOCKOUT' && state.lockout_remaining_ms > 0) parts.push('còn ' + Math.ceil(state.lockout_remaining_ms / 1000) + ' giây');
  if (state.fail_count > 0) parts.push(state.fail_count + ' lần sai');
  if (device.last_seen) parts.push('cập nhật ' + relative(device.last_seen));

  if (!online) {
    const last = stateKey !== 'UNKNOWN' ? ' · trạng thái cuối: ' + STATE_TEXT[stateKey].name.toLowerCase() : '';
    setStatus('Mất kết nối thiết bị', 'i-offline', parts.join(' · ') + last);
  } else {
    setStatus(STATE_TEXT[stateKey].name, STATE_TEXT[stateKey].icon, parts.join(' · '));
  }
  $('deviceName').textContent = device.device_id || deviceId;
  $('userCount').textContent = typeof state.users === 'number' ? state.users + ' thẻ đã đăng ký' : 'Chưa rõ số thẻ';
}

function applyNoDevice(reason) {
  body.dataset.state = 'UNKNOWN';
  body.dataset.online = 'false';
  const waiting = pinnedId ? `Chờ thiết bị ${pinnedId} publish lên MQTT (đã ghim qua RFIDLOCK_DEVICE_ID)` : 'Chờ thiết bị publish lên MQTT';
  setStatus(reason === 'api' ? 'Mất kết nối Node-RED' : 'Chưa có thiết bị', 'i-offline',
    reason === 'api' ? 'Không gọi được /rfidlock/api/state — kiểm tra container Node-RED' : waiting);
  $('deviceName').textContent = deviceId || pinnedId || '—';
}

// Đã ghim thì chỉ theo đúng thiết bị đó, không rơi sang thiết bị khác cùng prefix.
function pickDevice(model) {
  const devices = Object.values((model && model.devices) || {});
  if (pinnedId) return devices.find(d => d.device_id === pinnedId) || null;
  if (!devices.length) return null;
  return devices.reduce((best, d) => (!best || (d.last_seen || 0) > (best.last_seen || 0)) ? d : best, null);
}

/* ---------- nhật ký: Map theo id, render theo diff ---------- */
const events = new Map();
let renderedCount = PAGE;
let firstRender = true;
const timeline = $('timeline');
const rowTpl = $('rowTpl');

function eventId(item) {
  const d = item.data;
  const tail = (d && typeof d === 'object') ? (d.event_id || d.request_id || '') : '';
  return item.received_at + ':' + item.kind + ':' + tail;
}

function mergeHistory(history) {
  let added = 0;
  for (const item of history || []) {
    const id = eventId(item);
    if (events.has(id)) continue;
    events.set(id, { id, ...item });
    added++;
  }
  if (added) {
    // Lịch sử từ API đã theo thứ tự thời gian; sắp lại để phòng poll chồng nhau.
    const sorted = [...events.values()].sort((a, b) => a.received_at - b.received_at);
    events.clear();
    for (const e of sorted.slice(-MAX_EVENTS)) events.set(e.id, e);
  }
  return added;
}

function buildRow(item) {
  const li = rowTpl.content.firstElementChild.cloneNode(true);
  const info = describe(item);
  li.dataset.id = item.id;
  li.dataset.kind = info.kind;
  li.querySelector('.row__icon use').setAttribute('href', '#' + info.icon);
  const time = li.querySelector('.row__time');
  time.dateTime = new Date(item.received_at).toISOString();
  time.textContent = absolute(item.received_at);
  time.title = fmtFull.format(new Date(item.received_at));
  li.querySelector('.row__text').innerHTML = info.html;   // info.html đã escape từng phần
  li.querySelector('.row__json').textContent = JSON.stringify(item.data, null, 1);
  return li;
}

timeline.addEventListener('click', event => {
  const toggle = event.target.closest('.row__toggle');
  if (!toggle) return;
  const pre = toggle.parentElement.querySelector('.row__json');
  const open = pre.hidden;
  pre.hidden = !open;
  toggle.setAttribute('aria-expanded', String(open));
});

function renderTimeline(animateNew) {
  const list = [...events.values()].slice(-renderedCount).reverse(); // mới nhất ở trên
  const wanted = new Set(list.map(e => e.id));

  for (const li of [...timeline.children]) {
    if (li.classList.contains('row--skel') || !wanted.has(li.dataset.id)) li.remove();
  }
  const existing = new Map([...timeline.children].map(li => [li.dataset.id, li]));

  let cursor = timeline.firstElementChild;
  for (const item of list) {
    const li = existing.get(item.id);
    if (!li) {
      const fresh = buildRow(item);
      if (animateNew && !firstRender) {
        fresh.classList.add('row--new');
        fresh.addEventListener('animationend', () => fresh.classList.remove('row--new'), { once: true });
      }
      timeline.insertBefore(fresh, cursor);
    } else if (li !== cursor) {
      timeline.insertBefore(li, cursor);
    } else {
      cursor = cursor.nextElementSibling;
    }
  }

  timeline.setAttribute('aria-busy', 'false');
  $('logEmpty').hidden = events.size > 0;
  $('moreBtn').hidden = events.size <= renderedCount;
  $('logCount').textContent = events.size ? `${Math.min(renderedCount, events.size)} / ${events.size} sự kiện` : '';
  firstRender = false;
  refreshRowTimes();
}

// Dòng đầu hiện thời gian tương đối; dòng thứ hai trở đi tuyệt đối. Chỉ sửa textContent, không vẽ lại.
function refreshRowTimes() {
  const first = timeline.firstElementChild;
  if (!first || first.classList.contains('row--skel')) return;
  const firstItem = events.get(first.dataset.id);
  const firstText = firstItem ? relative(firstItem.received_at) : '';
  const firstTime = first.querySelector('.row__time');
  if (firstTime.textContent !== firstText) firstTime.textContent = firstText;
  const second = first.nextElementSibling;
  if (second) {
    const item = events.get(second.dataset.id);
    const text = item ? absolute(item.received_at) : '';
    const time = second.querySelector('.row__time');
    if (time.textContent !== text) time.textContent = text;
  }
}

$('moreBtn').addEventListener('click', () => {
  renderedCount += PAGE;
  renderTimeline(false);
});

/* ---------- lệnh + theo dõi ACK ---------- */
const pending = new Map(); // request_id -> { btn, timer, label }
const toast = $('toast');
const say = text => { toast.textContent = text; };

function setBusy(btn, busy) {
  if (busy) btn.dataset.busy = '1'; else delete btn.dataset.busy;
}
function markDone(btn, ok) {
  const label = btn.querySelector('.btn__label');
  const use = btn.querySelector('use');
  const savedText = label.textContent;
  const savedIcon = use.getAttribute('href');
  label.textContent = ok ? 'Đã xác nhận' : 'Bị từ chối';
  use.setAttribute('href', ok ? '#i-check' : '#i-reject');
  btn.dataset.done = '1';
  setTimeout(() => {
    label.textContent = savedText;
    use.setAttribute('href', savedIcon);
    delete btn.dataset.done;
  }, 1500);
}

function settle(requestId, ack) {
  const entry = pending.get(requestId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(requestId);
  setBusy(entry.btn, false);
  if (ack) {
    const ok = ack.status === 'accepted';
    markDone(entry.btn, ok);
    say(`${ok ? 'ACK chấp nhận' : 'ACK từ chối'} ${CMD_VI[ack.command] || ack.command}: ${REASON_VI[ack.reason] || ack.reason || ''}`);
    if (ok && ack.command === 'enroll') $('enrollPin').value = '';
    if (ok && ack.command === 'revoke') $('revokeUid').value = '';
  } else {
    say('Chưa nhận ACK sau ' + ACK_TIMEOUT_MS / 1000 + ' giây — thiết bị có thể offline.');
  }
}

async function command(cmd, extra, btn) {
  if (!deviceId) { say('Chưa có thiết bị để gửi lệnh.'); return; }
  if (btn) setBusy(btn, true);
  say('Đang gửi lệnh ' + (CMD_VI[cmd] || cmd) + '…');
  try {
    const response = await fetch('/rfidlock/api/command', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_id: deviceId, cmd, ...extra })
    });
    const result = await response.json();
    if (!result.accepted) {
      if (btn) setBusy(btn, false);
      say('Node-RED từ chối: ' + (REASON_VI[result.error] || result.error || 'HTTP ' + response.status));
      return;
    }
    say('Đã publish lệnh, chờ ACK ' + result.request_id);
    if (btn) {
      const timer = setTimeout(() => settle(result.request_id, null), ACK_TIMEOUT_MS);
      pending.set(result.request_id, { btn, timer });
    }
  } catch (error) {
    if (btn) setBusy(btn, false);
    say('Lỗi gửi lệnh: ' + error.message);
  }
}

document.querySelectorAll('.block button[data-cmd]:not(#unlockBtn)').forEach(btn => {
  btn.addEventListener('click', () => command(btn.dataset.cmd, {}, btn));
});

const confirmDlg = $('confirmDlg');
$('unlockBtn').addEventListener('click', () => confirmDlg.showModal());
confirmDlg.addEventListener('close', () => {
  if (confirmDlg.returnValue === 'confirm') command('unlock', {}, $('unlockBtn'));
  confirmDlg.returnValue = '';
});

$('enrollForm').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  command('enroll', { uid: $('enrollUid').value.trim().toUpperCase(), pin: $('enrollPin').value.trim() }, $('enrollBtn'));
});
$('revokeForm').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  command('revoke', { uid: $('revokeUid').value.trim().toUpperCase() }, $('revokeBtn'));
});

/* ---------- poll ---------- */
async function refresh() {
  let model;
  try {
    const response = await fetch('/rfidlock/api/state', { cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    model = await response.json();
  } catch (error) {
    applyNoDevice('api');
    return;
  }
  pinnedId = String(model.pinned_device_id || '');
  const device = pickDevice(model);
  if (!device) { applyNoDevice('none'); renderTimeline(false); return; }
  deviceId = device.device_id;
  applyDevice(device);
  // Khớp ACK qua history: hai lệnh trong cùng chu kỳ poll thì ACK đầu không bị ACK sau đè.
  for (const item of device.history || []) {
    if (item.kind === 'ack' && item.data && pending.has(item.data.request_id)) settle(item.data.request_id, item.data);
  }
  const added = mergeHistory(device.history);
  if (added || firstRender) renderTimeline(true); else refreshRowTimes();
}

refresh();
setInterval(refresh, POLL_MS);
