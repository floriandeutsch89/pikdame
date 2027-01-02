// game/ClientNetwork.js
// Which network a client address belongs to, as the key of per-visitor limits.
const net = require('net');

// Loopback, LAN and container addresses: behind a relay they stand for everyone, not for one visitor.
const INTERNAL = new net.BlockList();
for (const [base, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10]]) {
  INTERNAL.addSubnet(base, prefix, 'ipv4');
}
INTERNAL.addAddress('::1', 'ipv6');
INTERNAL.addSubnet('fc00::', 7, 'ipv6');
INTERNAL.addSubnet('fe80::', 10, 'ipv6');

/** The first four groups of an IPv6 address: one line owns at least a whole /64. */
function prefix64(ip) {
  const [head, tail] = new URL(`http://[${ip}]/`).hostname.slice(1, -1).split('::');
  const left = head ? head.split(':') : [];
  if (tail === undefined) return left.slice(0, 4).join(':');
  const right = tail ? tail.split(':') : [];
  const zeros = new Array(8 - left.length - right.length).fill('0');
  return [...left, ...zeros, ...right].slice(0, 4).join(':');
}

/** IPv4 address or IPv6 /64; null when the address does not identify a visitor. */
function networkKey(rawIp) {
  const ip = String(rawIp || '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '');
  const family = net.isIP(ip);
  if (!family || INTERNAL.check(ip, family === 4 ? 'ipv4' : 'ipv6')) return null;
  return family === 4 ? ip : `${prefix64(ip)}::/64`;
}

module.exports = { networkKey };
