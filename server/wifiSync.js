export function radioPassword(radio, saved) {
  if (radio.password && !/^[*•]+$/.test(radio.password)) return radio.password;
  if (/^(open|none)$/i.test(radio.security)) return '';
  return saved.find(row => row.wlan_instance === radio.instance && row.ssid === radio.ssid &&
    row.band === radio.band && row.security === radio.security)?.password || '';
}

export async function syncWifi(nodes, settings, applyRadio) {
  const { nodeIds, appendExtenderSuffix, hidden } = settings;
  if (!Array.isArray(nodeIds) || !nodeIds.length) throw new Error('No routers selected.');
  const ids = new Set(nodeIds);
  const targets = nodes.filter(node => ids.has(node.id));
  if (targets.length !== ids.size) throw new Error('Router list changed. Review your selection.');

  const ssid = settings.ssid?.trim();
  const password = settings.password || undefined;
  if (password && (typeof password !== 'string' || password.length < 8)) {
    throw new Error('Use at least 8 characters for the Wi-Fi password.');
  }
  if (!ssid && !password && hidden === undefined) throw new Error('Choose a Wi-Fi setting to update.');

  const results = [];
  for (const node of targets) {
    const base = ssid && appendExtenderSuffix && node.role === 'extender' ? ssid + '_EXT' : ssid;
    const instances = new Set(node.wifi_radios?.map(r => r.wlan_instance || r.id || 1));
    if (!instances.size) instances.add(1);
    const failures = [];
    const messages = [];
    for (const instance of instances) {
      const suffix = instances.size > 1 && instance >= 5 && !base?.endsWith('5G') ? '_5G' : '';
      try {
        const result = await applyRadio(node.id, {
          wlan_instance: instance, ssid: base ? base + suffix : undefined, password, hidden,
        });
        if (!result.hardwareApplied) failures.push(result.hardwareMessage || 'Update unconfirmed');
        else if (result.hardwareMessage) messages.push(result.hardwareMessage);
      } catch (error) {
        failures.push(error.message || 'Router unavailable');
      }
    }
    results.push({
      nodeId: node.id, name: node.name, host: node.host, role: node.role,
      ok: failures.length === 0,
      message: (failures.length ? failures : messages).join(' | '),
    });
  }
  const updatedCount = results.filter(r => r.ok).length;
  return { ok: updatedCount === results.length, updatedCount, totalCount: results.length, results };
}
