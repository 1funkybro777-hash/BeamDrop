'use strict';

const os = require('node:os');

/**
 * Ranks IPv4 network interfaces so Wi-Fi hotspot & local wireless interfaces
 * appear first, followed by wired LAN, then virtual/container bridges.
 */
function scoreInterface(name, address) {
  const n = String(name || '').toLowerCase();
  let score = 0;

  // Common mobile hotspot & laptop hotspot subnets
  if (address.startsWith('192.168.43.')) score += 120;      // Android Wi-Fi hotspot
  else if (address.startsWith('192.168.137.')) score += 120; // Windows Mobile Hotspot
  else if (address.startsWith('172.20.10.')) score += 120;   // iPhone Personal Hotspot
  else if (address.startsWith('10.42.0.')) score += 115;     // Linux NetworkManager Hotspot
  else if (address.startsWith('192.168.')) score += 90;      // Standard Wi-Fi / LAN
  else if (address.startsWith('10.')) score += 70;           // Private LAN
  else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(address)) score += 60;

  // Interface name hints
  if (/(wlan|wi-fi|wifi|ap|hotspot|wlp|en0)/.test(n)) score += 35;
  else if (/(eth|enp|eno|ethernet|usb|rndis)/.test(n)) score += 20;
  else if (/(tether|bnep|pan)/.test(n)) score += 15;

  // Deprioritize virtual bridges, VPNs, and Docker interfaces
  if (/(docker|veth|br-|virbr|vmnet|vbox|tun|tap|wg|tailscale|zt|lo)/.test(n)) {
    score -= 80;
  }

  return score;
}

function getNetworkLabel(name, address) {
  const n = String(name || '').toLowerCase();
  if (address.startsWith('192.168.43.')) return 'Android Hotspot';
  if (address.startsWith('192.168.137.')) return 'Windows Hotspot';
  if (address.startsWith('172.20.10.')) return 'iPhone Hotspot';
  if (address.startsWith('10.42.0.')) return 'Linux Hotspot';
  if (/(wlan|wi-fi|wifi|wlp|en0)/.test(n)) return `Wi-Fi (${name})`;
  if (/(docker|veth|br-|virbr|vmnet|vbox)/.test(n)) return `Virtual (${name})`;
  if (/(tun|tap|wg|tailscale|zt)/.test(n)) return `VPN (${name})`;
  if (/(eth|enp|eno|ethernet)/.test(n)) return `LAN (${name})`;
  return name || 'Network';
}

function listLocalAddresses(port) {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  const seen = new Set();

  for (const [name, list] of Object.entries(interfaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      const family = info.family;
      if ((family === 'IPv4' || family === 4) && !info.internal && info.address) {
        if (seen.has(info.address)) continue;
        seen.add(info.address);
        candidates.push({
          name,
          address: info.address,
          label: getNetworkLabel(name, info.address),
          url: `http://${info.address}:${port}`,
          score: scoreInterface(name, info.address),
          isHotspot:
            info.address.startsWith('192.168.43.') ||
            info.address.startsWith('192.168.137.') ||
            info.address.startsWith('172.20.10.') ||
            info.address.startsWith('10.42.0.'),
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);

  if (candidates.length === 0) {
    candidates.push({
      name: 'localhost',
      address: '127.0.0.1',
      label: 'Localhost',
      url: `http://127.0.0.1:${port}`,
      score: 0,
      isHotspot: false,
    });
  }

  return candidates;
}

module.exports = {
  listLocalAddresses,
};
