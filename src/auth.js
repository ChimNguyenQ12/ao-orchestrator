// Hồ sơ cục bộ. KHÔNG có đăng nhập: tool chạy trên máy của chính người dùng, nên ai mở được máy thì
// cũng đọc được file — một màn hình mật khẩu không bảo vệ thêm gì. Hồ sơ chỉ là một cái tên để tách
// thư mục phiên (và để hai máy cùng trỏ một thư mục dùng chung nhận ra nhau). Thứ cần bảo vệ thật
// (key/mật khẩu SSH) có mật khẩu két riêng, xem vault.js.
//
// CHỖ NỐI MÁY CHỦ SAU NÀY: mọi nơi khác chỉ gọi currentUser(). Khi có máy chủ, thay hàm này bằng
// danh tính do máy chủ cấp.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOME_DIR } from './info.js';
import { getConfig, setConfig } from './config.js';

const FILE = path.join(HOME_DIR, 'profile.json');
const readJson = (f, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return fallback;
  }
};
export const userIdOf = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

function write(p) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(p, null, 2));
  cache = { t: 0, v: null };
}

function create() {
  // Bản cũ có tài khoản: giữ nguyên ID để phiên và két đã lưu vẫn thấy.
  const oldId = readJson(path.join(HOME_DIR, 'session.json'), {}).userId;
  const old = (readJson(path.join(HOME_DIR, 'users.json'), {}).users || []).find((u) => u.id === oldId);
  let name = '';
  try {
    name = os.userInfo().username;
  } catch {}
  const p = old ? { id: old.id, name: old.name } : { id: userIdOf(name) || 'me', name: name || 'me' };
  write({ ...p, createdAt: new Date().toISOString() });
  // Hồ sơ đầu tiên nhận các phiên tạo từ trước khi có hồ sơ.
  if (!getConfig().legacyOwner) setConfig({ legacyOwner: p.id });
  return p;
}

let cache = { t: 0, v: null };
export function currentUser() {
  if (cache.v && Date.now() - cache.t < 1500) return cache.v;
  const p = readJson(FILE, null);
  const v = p?.id ? { id: p.id, name: p.name || p.id } : create();
  cache = { t: Date.now(), v: { id: v.id, name: v.name } };
  return cache.v;
}

// Đổi tên hiển thị, hoặc đổi ID cho khớp với máy khác khi dùng chung một thư mục phiên.
// Đổi ID không chuyển dữ liệu: phiên và két của ID cũ nằm nguyên ở thư mục cũ.
export function setProfile({ id, name }) {
  const cur = currentUser();
  const next = { ...readJson(FILE, {}), id: cur.id, name: cur.name };
  if (name !== undefined && String(name).trim()) next.name = String(name).trim().slice(0, 60);
  if (id !== undefined) {
    const nid = userIdOf(id);
    if (!nid) throw new Error('Profile ID must contain only lowercase letters, numbers and hyphens');
    next.id = nid;
  }
  write(next);
  return currentUser();
}
