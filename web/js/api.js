export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/**
 * 调用后端 JSON 接口。
 * 同源、带 cookie；失败时抛出 ApiError（带 HTTP 状态码）。
 */
export async function api(path, { method = 'GET', body } = {}) {
  const init = { method, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError('网络连接失败，请检查服务是否在运行', 0);
  }
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    throw new ApiError((data && data.error) || `请求失败（${res.status}）`, res.status);
  }
  return data;
}

/** 上传单个文件：原始二进制 + 文件名放在 query 上，零 multipart 依赖 */
export async function apiUpload(path, file) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${path}${sep}filename=${encodeURIComponent(file.name)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
  } catch {
    throw new ApiError('网络连接失败，请检查网络后重试', 0);
  }
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    throw new ApiError((data && data.error) || `上传失败（${res.status}）`, res.status);
  }
  return data;
}
