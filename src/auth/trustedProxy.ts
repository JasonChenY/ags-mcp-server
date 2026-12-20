/**
 * Copyright (c) Tencent.
 *
 * Licensed under the Apache License, Version 2.0 (the "License").
 */

import net from 'net';

import type { IncomingMessage } from 'http';

export type TrustChecker = (req: IncomingMessage) => boolean;

/**
 * Build the "is this request from my gateway?" predicate, keyed on source address only.
 *
 * The list is mandatory: with no entries the predicate would be vacuously true, and any caller
 * could assert any forwarding header or identity. This is the sole trust anchor, so the server
 * must only be reachable from the addresses listed here.
 */
export function createTrustChecker(trustedProxies: string[]): TrustChecker {
  if (!trustedProxies.length)
    throw new Error('At least one trusted proxy address or CIDR is required.');

  const trusted = buildTrustedSources(trustedProxies);

  return (req: IncomingMessage): boolean => isTrustedSource(req, trusted);
}

export function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function buildTrustedSources(entries: string[]): net.BlockList {
  const list = new net.BlockList();
  for (const entry of entries) {
    const [address, prefix] = entry.split('/');
    const type = address.includes(':') ? 'ipv6' : 'ipv4';
    const maxPrefix = type === 'ipv6' ? 128 : 32;
    try {
      if (prefix === undefined) {
        list.addAddress(address, type);
      } else {
        const bits = Number(prefix);
        if (!Number.isInteger(bits) || bits < 0 || bits > maxPrefix)
          throw new Error(`prefix must be an integer between 0 and ${maxPrefix}`);
        list.addSubnet(address, bits, type);
      }
    } catch (error) {
      throw new Error(`Invalid trusted proxy entry "${entry}": ${(error as Error).message}`);
    }
  }
  return list;
}

function isTrustedSource(req: IncomingMessage, trusted: net.BlockList): boolean {
  const address = req.socket.remoteAddress;
  if (!address)
    return false;
  // Node reports IPv4 peers on a dual-stack listener as IPv4-mapped IPv6; check those as IPv4.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped)
    return trusted.check(mapped[1], 'ipv4');
  return trusted.check(address, address.includes(':') ? 'ipv6' : 'ipv4');
}
