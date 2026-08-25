import { Fr } from '@aztec/aztec.js/fields';

export const BYTES_PER_FIELD = 31;

export function packBytesToFields(bytes: Buffer, fieldCount?: number): Fr[] {
  const fields: Fr[] = [];
  for (let offset = 0; offset < bytes.length; offset += BYTES_PER_FIELD) {
    const chunk = Buffer.alloc(32);
    bytes.copy(chunk, 1, offset, Math.min(offset + BYTES_PER_FIELD, bytes.length));
    fields.push(Fr.fromBuffer(chunk));
  }
  if (fieldCount !== undefined) {
    if (fields.length > fieldCount) {
      throw new Error(`${bytes.length} bytes need ${fields.length} fields, over the ${fieldCount}-field capacity.`);
    }
    while (fields.length < fieldCount) {
      fields.push(Fr.ZERO);
    }
  }
  return fields;
}

export function unpackFieldsToBytes(bytesLen: number, fields: Fr[]): Buffer {
  const usedFields = Math.ceil(bytesLen / BYTES_PER_FIELD);
  if (fields.length < usedFields) {
    throw new Error(`a payload of ${bytesLen} bytes needs ${usedFields} fields, got ${fields.length}.`);
  }
  const bytes = Buffer.alloc(usedFields * BYTES_PER_FIELD);
  for (let i = 0; i < usedFields; i++) {
    fields[i].toBuffer().copy(bytes, i * BYTES_PER_FIELD, 1);
  }
  return bytes.subarray(0, bytesLen);
}
