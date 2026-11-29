/**
 * IPv4 peers reach a dual-stack listener as `::ffff:a.b.c.d`, and some stacks
 * spell that in hex (`::ffff:7f00:1`). Both mean the same IPv4 address, and
 * every comparison — the source allow-list, connection records, tailnet peer
 * addresses — uses the dotted form.
 *
 * One implementation on purpose: the allow-list normalizer and the tailnet
 * parser disagreeing would silently stop an address from matching its peer.
 */
export function unmappedAddress(address: string): string {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (dotted?.[1]) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (hex) {
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return address;
}
