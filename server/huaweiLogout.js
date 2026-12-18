// Shared by the desktop agent and standalone Android. Only use the cookies
// of this session. An expired session must never trigger another login.
export async function releaseHuaweiSession(session, request) {
  if (!session.connected || session.driver !== 'huawei' || !session.host) return;
  const cookies = { ...session.cookies };
  if (!Object.keys(cookies).length) return false;
  const base = 'http://' + session.host;
  const post = (path, headers, body) => request({
    url: base + path, method: 'POST', followRedirects: false, timeoutMs: 4000,
    headers: {
      Origin: base, Referer: base + '/index.asp',
      Cookie: Object.entries(cookies).map(([key, value]) => key + '=' + value).join('; '),
      ...headers,
    },
    body,
  });
  try {
    const challenge = await post('/html/ssmp/common/GetRandToken.asp', { 'X-Requested-With': 'XMLHttpRequest' });
    const token = challenge.body.trim();
    if (challenge.status !== 200 || !token || /[<>\s]/.test(token)) return false;
    for (const line of challenge.setCookies || []) {
      const match = line.match(/^([^=;]+)=([^;]*)/);
      if (match) cookies[match[1].trim()] = match[2].trim();
    }
    const response = await post('/logout.cgi?RequestFile=html/logout.html',
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      new URLSearchParams({ 'x.X_HW_Token': token }).toString());
    if (response.status >= 400 || /<title[^>]*>\s*Failed|\bFailStat\s*=\s*['"]?1/i.test(response.body)) return false;
    if (response.status >= 300) {
      const dest = new URL(response.location || '/unknown', base);
      return dest.origin === base && /^\/(?:html\/logout\.html|login\.asp)?$/i.test(dest.pathname);
    }
    return response.status === 204 || /logout\.html|login\.asp|txt_Username|logged out/i.test(response.body);
  } catch {
    return false;
  }
}

export const logoutWarning = 'OneWiFi disconnected locally. Huawei did not confirm logout. The router session may remain active until it expires.';
