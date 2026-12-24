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
