/**
 * A minimal protobuf wire-format reader.
 *
 * WhatsApp keeps several payloads as serialized protobuf with no schema on disk,
 * so fields are addressed by number and their meaning is documented where they
 * are used (see queries/polls.ts). This decodes one level at a time; a nested
 * message is just a length-delimited field whose bytes are decoded again.
 *
 * Varints are kept as bigint: some fields are full 64-bit identifiers, and a
 * silent loss of precision would be worse than an explicit Number() at the call
 * site for the fields known to be small (timestamps, indices).
 */

export interface Field {
  field: number;
  /** 0 varint, 1 fixed64, 2 length-delimited, 5 fixed32. */
  wire: number;
  int?: bigint;
  bytes?: Uint8Array;
}

export class ProtobufError extends Error {}

export function decodeMessage(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;

  const varint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const byte = buf[i++];
      if (byte === undefined) throw new ProtobufError("truncated varint");
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return result;
      shift += 7n;
      if (shift > 70n) throw new ProtobufError("varint too long");
    }
  };

  while (i < buf.length) {
    const key = varint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (field === 0) throw new ProtobufError("field number 0");

    if (wire === 0) {
      out.push({ field, wire, int: varint() });
    } else if (wire === 2) {
      const length = Number(varint());
      if (i + length > buf.length) throw new ProtobufError("truncated field");
      out.push({ field, wire, bytes: buf.subarray(i, i + length) });
      i += length;
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4;
      if (i + width > buf.length) throw new ProtobufError("truncated fixed field");
      let value = 0n;
      for (let b = width - 1; b >= 0; b--) value = (value << 8n) | BigInt(buf[i + b]!);
      out.push({ field, wire, int: value });
      i += width;
    } else {
      throw new ProtobufError(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

export function text(field: Field | undefined): string | null {
  return field?.bytes ? utf8.decode(field.bytes) : null;
}

export function int(field: Field | undefined): number | null {
  return field?.int === undefined ? null : Number(field.int);
}
