import 'dotenv/config';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const privateKey = (process.env.L1_PRIVATE_KEY as `0x${string}`) ?? generatePrivateKey();
const account = privateKeyToAccount(privateKey);

console.log(`Address:     ${account.address}`);
console.log(`Private key: ${privateKey}`);
console.log('');
console.log('Add to scripts/.env:');
console.log(`L1_PRIVATE_KEY=${privateKey}`);
