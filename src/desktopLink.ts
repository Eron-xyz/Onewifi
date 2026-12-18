import { OneWifiNative, agentCommand } from './nativeModem';
import { seal, unseal } from '../server/linkCrypto.js';

type Link = { host: string; key: string };
let link: Link | null = null;
let loaded: Promise<void> | undefined;
let token = '';
export const linkedHost = () => link?.host;
export function loadLink() {
  return loaded ??= OneWifiNative.readSecureState({ scope:'desktop' }).then(({value}) => {
    link = value ? JSON.parse(value) : null;
  }).catch(() => { loaded = undefined; throw Error('Cannot read saved PC link. Unlock the phone and retry.'); });
}
export function setLinkToken(value: string | null) { token = value || ''; }

async function exchange({host,key}: Link, input: object, pair = false, signal?:AbortSignal | null) {
  const url = 'http://' + host + ':4000/api/phone-request';
  const hello = await OneWifiNative.httpRequest({ url, timeoutMs:4000 });
  const { challenge } = JSON.parse(hello.body);
  if (!/^[0-9a-f]{32}$/.test(challenge)) throw Error('Invalid PC response');
  const packet = await seal(key, 'request/' + challenge, input);
  if (signal?.aborted) throw Error('Cancelled');
  const response = await OneWifiNative.httpRequest({
    url, method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({challenge,pair,packet}), timeoutMs:60000,
  });
  if (!response.ok) throw Error('Check the PC link.');
  return unseal(key, 'reply/' + challenge + '/' + packet.iv, JSON.parse(response.body));
}

function validateHost(host:string) {
  if (!/^(192\.168|10\.\d{1,3}|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(host) ||
      host.split('.').some(n => Number(n)>255 || String(Number(n)) !== n)) throw Error('Enter the private IPv4 address shown on the PC.');
}

export async function findPC() {
  const {hosts} = await OneWifiNative.findDesktop();
  if (!hosts.length) throw Error('No PC found. Keep OneWiFi open on the PC and use home Wi-Fi, or enter its address below.');
  if (hosts.length !== 1) throw Error('Several PCs responded. Enter the address shown in System on your PC.');
  validateHost(hosts[0]);
  return hosts[0];
}

export async function requestPhoneAccess(address?:string) {
  if ((await agentCommand({action:'status'})).running) throw Error('Stop the phone agent first. Keep its saved profile.');
  const host = address || await findPC();
  validateHost(host);
  const keys = await crypto.subtle.generateKey({ name:'RSA-OAEP', modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1]), hash:'SHA-256' },false,['encrypt','decrypt']);
  const bytes = await crypto.subtle.exportKey('spki',keys.publicKey);
  const publicKey = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const res = await OneWifiNative.httpRequest({url:'http://'+host+':4000/api/phone-access',method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({publicKey}),timeoutMs:5000});
  if (!res.ok) throw Error('Check the PC app is up to date and retry, or use a link code.');
  const {wrapped} = JSON.parse(res.body);
  if (typeof wrapped!=='string' || wrapped.length!==344) throw Error('Invalid PC response.');
  const raw = await crypto.subtle.decrypt({name:'RSA-OAEP'},keys.privateKey,Uint8Array.from(atob(wrapped),c=>c.charCodeAt(0)));
  if (raw.byteLength !== 16) throw Error('Invalid PC response.');
  const hex = (value:ArrayBuffer) => Array.from(new Uint8Array(value),b=>b.toString(16).padStart(2,'0')).join('');
  const fingerprint = hex(await crypto.subtle.digest('SHA-256',raw)).slice(0,16);
  return {host,fingerprint,finish:()=>connectPC(host,hex(raw),true)};
}

export async function connectPC(host: string, code: string, automatic=false) {
  validateHost(host);
  const key = code.replace(/[\s-]/g, '').toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(key)) throw Error('Enter all 32 characters from the PC.');
  if ((await agentCommand({action:'status'})).running) throw Error('Stop the phone agent before linking. Keep its saved profile.');
  const result = await exchange({host,key},{path:'/pair'},true).catch(() => {
    if (automatic) throw Error('Allow the matching phone under System on your PC first. If the request expired, start again.');
    throw Error('Check home Wi-Fi, the PC address and the five-minute code. Generate a new code if needed.');
  });
  if (!/^[a-f0-9]{64}$/.test(result.body?.key)) throw Error('The PC could not confirm the link.');
  await OneWifiNative.writeSecureState({ scope:'desktop', value:JSON.stringify({host,key:result.body.key}) });
  location.reload();
}

export async function forgetPC() {
  await phoneAlerts('stop');
  await OneWifiNative.writeSecureState({ scope:'desktop', value:'' });
  location.reload();
}

export async function phoneAlerts(action:'start'|'stop'|'status', latest = 0) {
  if (action !== 'start') return OneWifiNative.approvalAlerts({ action });
  if (!link) throw Error('Link this phone to the PC first.');
  return OneWifiNative.approvalAlerts({ action, host:link.host, key:link.key, token, latest });
}

let searching:Promise<boolean> | undefined;
let lastSearch = 0;

// Only an encrypted response from the saved PC can change its address.
async function recoverAddress(saved:Link) {
  try {
    const host = await findPC();
    if (host===saved.host) return false;
    const candidate = {...saved,host};
    const check = await exchange(candidate,{path:'/auth/status',method:'GET'});
    if (check.status!==200 || link!==saved) return false;
    await OneWifiNative.writeSecureState({scope:'desktop',value:JSON.stringify(candidate)});
    link = candidate;
    return true;
  } catch { return false; }
}

export async function desktopApi<T>(path:string, options:RequestInit):Promise<T> {
  if (!link) throw Error('AGENT_OFFLINE');
  const input = { path, method:options.method || 'GET', token,
    body:options.body ? JSON.parse(String(options.body)) : {} };
  let result;
  try { result = await exchange(link,input,false,options.signal); }
  catch {
    if (path!=='/bootstrap' || input.method!=='GET' || options.signal?.aborted) throw Error('AGENT_OFFLINE');
    if (!searching && Date.now()-lastSearch>30000) {
      lastSearch=Date.now();
      searching=recoverAddress(link).finally(()=>{searching=undefined;});
    }
    if (!await searching) throw Error('AGENT_OFFLINE');
    result=await exchange(link,input,false,options.signal).catch(()=>{throw Error('AGENT_OFFLINE');});
  }
  if (result.status === 401 && path !== '/auth/login' && path !== '/modem/huawei-login') {
    token = '';
    throw Error('UNAUTHORIZED');
  }
  if (result.status >= 400) throw Error(result.body?.error || 'Request failed');
  return result.body;
}
