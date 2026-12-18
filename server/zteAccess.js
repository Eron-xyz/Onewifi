const bands = ['DEV.WIFI.AP1', 'DEV.WIFI.AP5'];
const ruleTag = 'wlan_macfilterrule_lua.lua';
const policyTag = 'wlan_macfilteraclpolicy_lua.lua';

export async function setZteAccess(mac, deny, read, post) {
  const matching = async () => (await read(ruleTag, 'OBJ_ACLCFG_ID'))
    .filter(row => row.MACAddress?.toUpperCase() === mac);
  const rules = await matching();
  const policies = await read(policyTag, 'OBJ_WLANAP_ID');
  const hasBoth = rows => bands.every(b => rows.some(row => row._InstID === b));
  if (!hasBoth(policies) || policies.some(r => !r._InstID || !r.ACLPolicy ||
      (bands.includes(r._InstID) && !['Disabled','Ban'].includes(r.ACLPolicy)))) return false;
  if (!deny) {
    for (const rule of rules) {
      if (!bands.includes(rule.Interface)) continue;
      if (!rule._InstID) return false;
      await post(ruleTag, { IF_ACTION: 'Delete', _InstID: rule._InstID });
    }
    return !(await matching()).some(rule => bands.includes(rule.Interface));
  }

  for (const band of bands) {
    if (rules.some(row => row.Interface === band)) continue;
    // The F670L requires distinct rule names across all access points.
    await post(ruleTag, {
      IF_ACTION: 'Apply', _InstID: '-1', Name: 'OW' + mac.replaceAll(':', '') + 'B' + band.slice(-1),
      Interface: band, MACAddress: mac.toLowerCase(),
    });
  }
  const saved = await matching();
  if (!bands.every(b => saved.some(r => r.Interface === b))) return false;
  if (policies.some(r => bands.includes(r._InstID) && r.ACLPolicy !== 'Ban')) {
    // Submit the entire indexed form, preserving unrelated SSIDs.
    const form = { IF_ACTION: 'Apply', _InstNum: String(policies.length) };
    policies.forEach((row, i) => {
      form['_InstID_' + i] = row._InstID;
      form['ACLPolicy_' + i] = bands.includes(row._InstID) ? 'Ban' : row.ACLPolicy;
    });
    await post(policyTag, form);
  }
  const after = await read(policyTag, 'OBJ_WLANAP_ID');
  return policies.every(row => after.some(r => r._InstID === row._InstID &&
    r.ACLPolicy === (bands.includes(row._InstID) ? 'Ban' : row.ACLPolicy)));
}
