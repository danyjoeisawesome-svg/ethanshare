// Enumerates the PC's IPv4 addresses and guesses what kind of link each one is,
// so the QR code points at the address the phone can actually reach.
import { execFile } from 'node:child_process';
import os from 'node:os';

const RANK = { wifi: 0, ethernet: 1, hotspot: 2, other: 3, virtual: 9 };

export function classifyInterface(name, ip, platform = process.platform) {
  const n = name.toLowerCase();
  if (/(vethernet|virtualbox|vmware|vmnet|docker|wsl|hyper-v|vbox|utun|tailscale|zerotier|^tun|^tap|^br-|virbr|hamachi|npcap|loopback|bluetooth)/.test(n)) {
    return 'virtual';
  }
  // Windows "Mobile hotspot" host adapter, Wi-Fi Direct virtual adapters, phone hotspot subnets.
  if (/^local area connection\*|wi-fi direct/.test(n)) return 'hotspot';
  if (ip.startsWith('192.168.137.')) return 'hotspot'; // Windows Mobile Hotspot / ICS
  if (ip.startsWith('172.20.10.')) return 'hotspot'; // iPhone Personal Hotspot
  if (ip.startsWith('192.168.43.') || ip.startsWith('192.168.49.')) return 'hotspot'; // Android hotspot / Wi-Fi Direct group
  if (ip.startsWith('10.42.0.')) return 'hotspot'; // Linux NetworkManager hotspot
  if (/(wi-?fi|wlan|wireless|^wl|airport)/.test(n)) return 'wifi';
  if (platform === 'darwin' && n === 'en0') return 'wifi'; // built-in Wi-Fi on most Macs
  if (/(ethernet|^eth|^en[0-9a-z]|^eno|^enp|^ens)/.test(n)) return 'ethernet';
  return 'other';
}

export function listAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      const isV4 = a.family === 'IPv4' || a.family === 4;
      if (!isV4 || a.internal || a.address.startsWith('169.254.')) continue;
      out.push({ name, address: a.address, netmask: a.netmask, kind: classifyInterface(name, a.address) });
    }
  }
  out.sort((x, y) => RANK[x.kind] - RANK[y.kind] || x.name.localeCompare(y.name));
  return out;
}

export function pickAddress(addresses, preferred) {
  if (preferred && addresses.some((a) => a.address === preferred)) return preferred;
  return addresses[0]?.address || '127.0.0.1';
}

const CATEGORY = ['Public', 'Private', 'DomainAuthenticated'];

/** Windows only: { interfaceAlias: 'Public' | 'Private' | 'DomainAuthenticated' }. {} elsewhere or on error. */
export function networkCategories() {
  if (process.platform !== 'win32') return Promise.resolve({});
  const cmd = 'Get-NetConnectionProfile | Select-Object InterfaceAlias, NetworkCategory | ConvertTo-Json -Compress';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 10_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve({});
      try {
        const rows = [].concat(JSON.parse(stdout || '[]'));
        const out = {};
        for (const r of rows) out[r.InterfaceAlias] = typeof r.NetworkCategory === 'number' ? CATEGORY[r.NetworkCategory] : String(r.NetworkCategory);
        resolve(out);
      } catch {
        resolve({});
      }
    });
  });
}
