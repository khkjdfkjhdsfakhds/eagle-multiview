'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { isGlobalIPv6, parseIfconfigIPv6Flags, listWebAddresses } = require('../lib/web-addresses');

test('isGlobalIPv6 accepts only 2000::/3 global unicast addresses', () => {
  for (const addr of ['240e:b8f:9235:6102:d2:eb7f:2ab7:8870', '2001:db8::1', '3fff::1', '240E::1%en1']) {
    assert.equal(isGlobalIPv6(addr), true, addr);
  }
  for (const addr of ['', '::1', 'fe80::1061:9c1b:3fb5:7a9d', 'fd7a:115c:a1e0::e701:90a1', 'fc00::1', '::ffff:192.168.1.1']) {
    assert.equal(isGlobalIPv6(addr), false, addr);
  }
});

test('parseIfconfigIPv6Flags separates temporary and unusable addresses', () => {
  const sample = [
    'en1: flags=8863<UP,BROADCAST,SMART,RUNNING>',
    '\tinet6 fe80::1061:9c1b:3fb5:7a9d%en1 prefixlen 64 secured scopeid 0x10 ',
    '\tinet6 240e:b8f:9235:6102:d2:eb7f:2ab7:8870 prefixlen 64 autoconf secured ',
    '\tinet6 240e:b8f:9235:6102:a82d:efdb:4142:df99 prefixlen 64 autoconf temporary ',
    '\tinet6 240e:b8f:9235:6102::999 prefixlen 64 deprecated ',
    '\tinet6 240e:b8f:9235:6102::888 prefixlen 64 tentative '
  ].join('\n');
  const flags = parseIfconfigIPv6Flags(sample);
  assert.equal(flags.temporary.has('240e:b8f:9235:6102:a82d:efdb:4142:df99'), true);
  assert.equal(flags.temporary.has('240e:b8f:9235:6102:d2:eb7f:2ab7:8870'), false);
  assert.equal(flags.unusable.has('240e:b8f:9235:6102::999'), true);
  assert.equal(flags.unusable.has('240e:b8f:9235:6102::888'), true);
});

test('listWebAddresses includes global IPv6 in bracketed URLs and prefers non-temporary addresses', () => {
  const interfaces = {
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }, { address: '::1', family: 'IPv6', internal: true }],
    utun4: [
      { address: '100.121.144.46', family: 'IPv4', internal: false },
      { address: 'fd7a:115c:a1e0::e701:90a1', family: 'IPv6', internal: false }
    ],
    en1: [
      { address: 'fe80::1061:9c1b:3fb5:7a9d', family: 'IPv6', internal: false },
      { address: '240e:b8f:9235:6102:d2:eb7f:2ab7:8870', family: 'IPv6', internal: false },
      { address: '240e:b8f:9235:6102:a82d:efdb:4142:df99', family: 'IPv6', internal: false },
      { address: '240e:b8f:9235:6102::999', family: 'IPv6', internal: false },
      { address: '192.168.8.119', family: 'IPv4', internal: false }
    ],
    en2: [
      { address: '169.254.10.2', family: 'IPv4', internal: false },
      { address: '240e:b8f:9235:6102::777', family: 'IPv6', internal: false }
    ]
  };
  const ipv6Flags = {
    temporary: new Set(['240e:b8f:9235:6102:a82d:efdb:4142:df99', '240e:b8f:9235:6102::777']),
    unusable: new Set(['240e:b8f:9235:6102::999'])
  };
  const entries = listWebAddresses(41600, { interfaces, ipv6Flags });
  assert.deepEqual(entries.map(e => [e.interface, e.url, e.ipv6, e.tailscale]), [
    ['en1', 'http://192.168.8.119:41600', false, false],
    ['en1 · IPv6', 'http://[240e:b8f:9235:6102:d2:eb7f:2ab7:8870]:41600', true, false],
    ['en2 · IPv6', 'http://[240e:b8f:9235:6102::777]:41600', true, false],
    ['utun4', 'http://100.121.144.46:41600', false, true]
  ]);
  assert.match(entries[1].qrSVG, /^<svg /);
});
