import { timingSafeEqual } from 'node:crypto';

const expected = Buffer.from(process.env.ORIGIN_CREDENTIAL ?? '', 'utf8');

export async function handler(event) {
  const header = event.headers?.['x-oxide-origin'] ?? event.headers?.['X-Oxide-Origin'] ?? '';
  const supplied = Buffer.from(header, 'utf8');
  const ok = expected.length > 0 && supplied.length === expected.length && timingSafeEqual(supplied, expected);
  return { isAuthorized: ok };
}
