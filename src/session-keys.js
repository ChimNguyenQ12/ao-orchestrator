// Khoá bản ghi phiên theo task: "run:<thread>" (task một agent) hoặc "team:<thread>" (task nhóm);
// "project" là bản ghi chung của cả dự án từ trước khi có bản ghi theo task.
export const SESSION_KEY = /^(run|team):[A-Za-z0-9_-]{1,120}$/;
export const cleanSessionKeys = (v) =>
  [...new Set((Array.isArray(v) ? v : []).map(String).filter((k) => k === 'project' || SESSION_KEY.test(k)))].slice(0, 5);
