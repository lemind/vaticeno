// A fetch goes only to the public internet: http(s), and a host that resolves to no private, loopback or
// link-local address, checked again at every redirect (009 T901a). The fetcher had no such check.
// The address is checked in the lookup the connection itself uses, so DNS cannot change between the check
// and the connect (rebinding, 009 review).
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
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

export function isPrivateAddress(address: string): boolean {
  const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const ip = mapped ? mapped[1]! : address.toLowerCase();
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224 // multicast and reserved
    );
  }
  return (
    ip === '::' ||
    ip === '::1' ||
    /^f[cd]/.test(ip) || // unique local fc00::/7
    /^fe[89ab]/.test(ip) // link-local fe80::/10
  );
}
