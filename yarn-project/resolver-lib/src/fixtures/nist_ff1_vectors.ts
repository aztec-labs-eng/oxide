// The nine published FF1 samples from NIST's "Cryptographic Standards and Guidelines" examples page, the normative
// conformance set for SP 800-38G FF1. They cover AES-128, AES-192 and AES-256 over radix 10 and radix 36, with empty,
// 10-byte and 11-byte tweaks. See https://csrc.nist.gov/projects/cryptographic-standards-and-guidelines/example-values.
export type NistFf1Vector = {
  /** The sample number in the published document. */
  sample: number;
  /** The numeral alphabet; a character's index in it is its numeral value. */
  alphabet: string;
  radix: number;
  key: string;
  tweak: string;
  pt: string;
  ct: string;
};

const DIGITS = '0123456789';
const ALNUM = '0123456789abcdefghijklmnopqrstuvwxyz';

const AES128 = '2b7e151628aed2a6abf7158809cf4f3c';
const AES192 = '2b7e151628aed2a6abf7158809cf4f3cef4359d8d580aa4f';
const AES256 = '2b7e151628aed2a6abf7158809cf4f3cef4359d8d580aa4f7f036d6f04fc6a94';

const TWEAK_10 = '39383736353433323130';
const TWEAK_11 = '3737373770717273373737';

export const NIST_FF1_VECTORS: NistFf1Vector[] = [
  { sample: 1, alphabet: DIGITS, radix: 10, key: AES128, tweak: '', pt: '0123456789', ct: '2433477484' },
  { sample: 2, alphabet: DIGITS, radix: 10, key: AES128, tweak: TWEAK_10, pt: '0123456789', ct: '6124200773' },
  {
    sample: 3,
    alphabet: ALNUM,
    radix: 36,
    key: AES128,
    tweak: TWEAK_11,
    pt: '0123456789abcdefghi',
    ct: 'a9tv40mll9kdu509eum',
  },
  { sample: 4, alphabet: DIGITS, radix: 10, key: AES192, tweak: '', pt: '0123456789', ct: '2830668132' },
  { sample: 5, alphabet: DIGITS, radix: 10, key: AES192, tweak: TWEAK_10, pt: '0123456789', ct: '2496655549' },
  {
    sample: 6,
    alphabet: ALNUM,
    radix: 36,
    key: AES192,
    tweak: TWEAK_11,
    pt: '0123456789abcdefghi',
    ct: 'xbj3kv35jrawxv32ysr',
  },
  { sample: 7, alphabet: DIGITS, radix: 10, key: AES256, tweak: '', pt: '0123456789', ct: '6657667009' },
  { sample: 8, alphabet: DIGITS, radix: 10, key: AES256, tweak: TWEAK_10, pt: '0123456789', ct: '1001623463' },
  {
    sample: 9,
    alphabet: ALNUM,
    radix: 36,
    key: AES256,
    tweak: TWEAK_11,
    pt: '0123456789abcdefghi',
    ct: 'xs8a0azh2avyalyzuwd',
  },
];
