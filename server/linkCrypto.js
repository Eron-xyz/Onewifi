const utf8 = new TextEncoder();
const decode = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
function encode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

async function key(hex) {
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/.test(hex)) throw Error('Invalid link key');
  return crypto.subtle.importKey('raw', Uint8Array.from(hex.match(/../g), s => parseInt(s, 16)), 'AES-GCM', false, ['encrypt','decrypt']);
}

export async function seal(secret, context, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name:'AES-GCM', iv, additionalData:utf8.encode(context) },
    await key(secret), utf8.encode(JSON.stringify(value)));
  return { iv:encode(iv), data:encode(new Uint8Array(data)) };
}

export async function unseal(secret, context, packet) {
  const plain = await crypto.subtle.decrypt({ name:'AES-GCM', iv:decode(packet.iv), additionalData:utf8.encode(context) },
    await key(secret), decode(packet.data));
  return JSON.parse(new TextDecoder().decode(plain));
}
