'use strict';

const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { qrToSVG } = require('./qr-code');

const execFileAsync = promisify(execFile);

const UNUSABLE_IPV6_FLAG = /\b(deprecated|tentative|detached|duplicated)\b/;
const TEMPORARY_IPV6_FLAG = /\btemporary\b/;

function normalizeIPv6(address) {
  return String(address || '').split('%')[0].trim().toLowerCase();
}

// Global unicast IPv6 addresses live in 2000::/3 (first hextet 2xxx or 3xxx),
// excluding link-local (fe80::), ULA (fc00::/7), loopback (::1), and IPv4-mapped.
function isGlobalIPv6(address) {
  return /^[23][0-9a-f]{0,3}:/i.test(normalizeIPv6(address));
}

function parseIfconfigIPv6Flags(output) {
  const temporary = new Set();
  const unusable = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    const match = /^\s+inet6\s+([^\s%]+)/.exec(line);
    if (!match) continue;
    const address = match[1].toLowerCase();
    if (UNUSABLE_IPV6_FLAG.test(line)) unusable.add(address);
    else if (TEMPORARY_IPV6_FLAG.test(line)) temporary.add(address);
  }
  return { temporary, unusable };
}

async function readMacIPv6Flags() {
  if (process.platform !== 'darwin') return { temporary: new Set(), unusable: new Set() };
  try {
    const { stdout } = await execFileAsync('ifconfig', [], { timeout: 1000, maxBuffer: 1024 * 1024 });
    return parseIfconfigIPv6Flags(stdout);
  } catch {
    return { temporary: new Set(), unusable: new Set() };
  }
}

function safeQR(url) {
  try {
    return qrToSVG(url, { moduleSize: 4, quietZone: 3 });
  } catch {
    return null;
  }
}

function listWebAddresses(port, { interfaces = os.networkInterfaces(), ipv6Flags = null } = {}) {
  const results = [];
  const temporary = ipv6Flags?.temporary;
  const unusable = ipv6Flags?.unusable;
  for (const [name, entries] of Object.entries(interfaces || {})) {
    const globalV6 = [];
    for (const info of entries || []) {
      if (info.internal) continue;
      if (info.family === 'IPv4') {
        if (info.address.startsWith('169.254.')) continue;
        // Tailscale hands out CGNAT range addresses (100.64.0.0/10).
        const tailscale = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(info.address);
        const url = `http://${info.address}:${port}`;
        results.push({
          rank: tailscale ? 2 : 0,
          entry: { interface: name, address: info.address, url, tailscale, ipv6: false, qrSVG: safeQR(url) }
        });
      } else if (info.family === 'IPv6') {
        const address = normalizeIPv6(info.address);
        if (!isGlobalIPv6(address) || unusable?.has(address)) continue;
        globalV6.push(address);
      }
    }
    const stableV6 = temporary?.size ? globalV6.filter(address => !temporary.has(address)) : globalV6;
    for (const address of (stableV6.length ? stableV6 : globalV6)) {
      const url = `http://[${address}]:${port}`;
      results.push({
        rank: 1,
        entry: { interface: `${name} · IPv6`, address, url, tailscale: false, ipv6: true, qrSVG: safeQR(url) }
      });
    }
  }
  return results.sort((a, b) => a.rank - b.rank).map(item => item.entry);
}

async function listHostWebAddresses(port) {
  const ipv6Flags = await readMacIPv6Flags();
  return listWebAddresses(port, { ipv6Flags });
}

module.exports = {
  isGlobalIPv6,
  parseIfconfigIPv6Flags,
  listWebAddresses,
  listHostWebAddresses
};
