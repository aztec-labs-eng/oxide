import { UserData } from './user_data.js';

export interface AttestationData {
  /** Raw AWS Nitro attestation document: COSE_Sign1 CBOR bytes. */
  attestation: Buffer;
  userData: UserData;
}
