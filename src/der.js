// A minimal DER reader: enough to walk the structures the attestation
// verifiers inspect (Android's KeyDescription, ECDSA signatures) without a
// schema. It reads any tag, including the multi-byte context-specific tags
// Android uses (704, 709), so a field this code does not know is skipped
// rather than rejected. Everything fails closed by throwing DerError.

export class DerError extends Error {}

// Tag classes, from the top two bits of the identifier octet.
export const UNIVERSAL = 0;
export const CONTEXT = 2;

// Universal tag numbers used by callers.
export const BOOLEAN = 1;
export const INTEGER = 2;
export const OCTET_STRING = 4;
export const ENUMERATED = 10;
export const SEQUENCE = 16;
export const SET = 17;

// Reads the element at `pos`, which must lie within [pos, end). Returns
// { cls, constructed, number, value (a subarray), next (the offset after it) }.
export function readElement(bytes, pos = 0, end = bytes.length) {
  if (pos >= end) throw new DerError("truncated element");
  const first = bytes[pos++];
  const cls = first >> 6;
  const constructed = (first & 0x20) !== 0;
  let number = first & 0x1f;
  if (number === 0x1f) {
    number = 0;
    for (let i = 0; ; i++) {
      if (pos >= end || i >= 4) throw new DerError("bad tag");
      const b = bytes[pos++];
      number = number * 128 + (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
  }
  if (pos >= end) throw new DerError("truncated length");
  let length = bytes[pos++];
  if (length >= 0x80) {
    const n = length & 0x7f;
    if (n === 0 || n > 4) throw new DerError("bad length");
    length = 0;
    for (let i = 0; i < n; i++) {
      if (pos >= end) throw new DerError("truncated length");
      length = length * 256 + bytes[pos++];
    }
  }
  if (pos + length > end) throw new DerError("element overruns its container");
  return { cls, constructed, number, value: bytes.subarray(pos, pos + length), next: pos + length };
}

// The single element `bytes` must consist of, checked against an expected
// universal tag when one is given.
export function readOnly(bytes, expectedNumber) {
  const el = readElement(bytes);
  if (el.next !== bytes.length) throw new DerError("trailing bytes");
  if (expectedNumber !== undefined) expectUniversal(el, expectedNumber);
  return el;
}

// The elements inside a constructed element.
export function children(el) {
  if (!el.constructed) throw new DerError("expected a constructed element");
  const out = [];
  let pos = 0;
  while (pos < el.value.length) {
    const child = readElement(el.value, pos, el.value.length);
    out.push(child);
    pos = child.next;
  }
  return out;
}

export function expectUniversal(el, number) {
  if (el.cls !== UNIVERSAL || el.number !== number) {
    throw new DerError(`expected universal tag ${number}, found class ${el.cls} tag ${el.number}`);
  }
  return el;
}

// A small non-negative INTEGER or ENUMERATED, as a number.
export function smallInteger(el) {
  if (el.value.length === 0 || el.value.length > 6 || (el.value[0] & 0x80) !== 0) {
    throw new DerError("integer out of range");
  }
  let n = 0;
  for (const b of el.value) n = n * 256 + b;
  return n;
}

export function boolean(el) {
  expectUniversal(el, BOOLEAN);
  if (el.value.length !== 1) throw new DerError("bad BOOLEAN");
  return el.value[0] !== 0;
}

// DER ECDSA signature SEQUENCE { INTEGER r, INTEGER s } -> fixed-width r||s,
// the form WebCrypto verifies.
export function derEcdsaToRaw(der, size) {
  const parts = children(readOnly(der, SEQUENCE));
  if (parts.length !== 2) throw new DerError("signature: expected two integers");
  const out = new Uint8Array(size * 2);
  parts.forEach((part, i) => {
    expectUniversal(part, INTEGER);
    let val = part.value;
    while (val.length > size && val[0] === 0x00) val = val.subarray(1); // drop sign padding
    if (val.length > size) throw new DerError("signature: integer too large");
    out.set(val, i * size + size - val.length);
  });
  return out;
}
