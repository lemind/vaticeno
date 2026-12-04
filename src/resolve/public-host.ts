// A fetch goes only to the public internet: http(s), every address public, checked at each redirect (009 T901a).
// The address is checked in the lookup the connection itself uses, so DNS cannot change in between (rebinding).
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';

export class HostRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostRefused';
  }
}

type Resolve = (host: string) => Promise<string[]>;
const resolveAll: Resolve = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

// The lookup a connection uses: every address of the host must be public, and the socket gets only those.
export function publicLookup(resolve: Resolve = resolveAll): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname).then(
      (addresses) => {
        const blocked = addresses.find(isPrivateAddress);
        if (addresses.length === 0 || blocked) {
          callback(
            new HostRefused(
              `${hostname} is not a public address (${blocked ?? 'none'})`,
            ),
            '',
            0,
          );
          return;
        }
        const all = addresses.map((address) => ({ address, family: isIP(address) }));
        if (options.all) callback(null, all);
        else callback(null, all[0]!.address, all[0]!.family);
      },
      (error: NodeJS.ErrnoException) => callback(error, '', 0),
    );
  };
}

export type Get = (
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<Response>;

// One GET, no redirects followed, connecting only through publicLookup. Uncompressed: Node's http does not
// decode gzip, so the server is asked for identity.
export const getPublic: Get = (url, headers, signal) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
    const outgoing = request(
      target,
      {
        headers: { ...headers, 'Accept-Encoding': 'identity' },
        signal,
        lookup: publicLookup(),
      },
      (incoming) => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers))
          if (value !== undefined)
            responseHeaders.set(
              name,
              Array.isArray(value) ? value.join(', ') : value,
            );
        const status = incoming.statusCode ?? 502;
        const empty = status === 204 || status === 304;
        if (empty) incoming.resume();
        resolve(
          new Response(
            empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>),
            {
              status,
              headers: responseHeaders,
            },
          ),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });

// What no lookup sees: the scheme, and a host written as an IP address. Names are checked by publicLookup.
export function assertPublicUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HostRefused(`not a URL: ${url}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new HostRefused(`not http(s): ${parsed.protocol}`);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isPrivateAddress(host))
    throw new HostRefused(`${parsed.hostname} is not a public address`);
}

// Private, loopback, link-local, carrier-grade NAT, multicast and reserved ranges (RFC 6890). BlockList also
// matches an IPv4 address written as IPv6 (::ffff:7f00:1 is 127.0.0.1), which a pattern on the text misses.
const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
] as const)
  PRIVATE.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback and the old IPv4-compatible form
  ['64:ff9b::', 96], // NAT64: an IPv4 address behind a gateway
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  PRIVATE.addSubnet(network, prefix, 'ipv6');

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6');
}
