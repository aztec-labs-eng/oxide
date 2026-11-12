use bignum::{BigNum, Secp256k1_Fq, Secp256k1_Fr};
use bigcurve::curves::secp256k1::Secp256k1;
use noir_ecdsa::ecdsa::verify_ecdsa;

fn main(hashed_message: pub [u8; 32], pub_key_x: pub [u8; 32], pub_key_y: pub [u8; 32], signature: [u8; 64]) {
    let public_key_x = Secp256k1_Fq::from_be_bytes(pub_key_x);
    let public_key_y = Secp256k1_Fq::from_be_bytes(pub_key_y);
    let r = signature_scalar(signature, 0);
    let s = signature_scalar(signature, 32);

    assert(verify_ecdsa::<32, 65, Secp256k1_Fq, Secp256k1_Fr, Secp256k1>(public_key_x, public_key_y, hashed_message, (r, s)));
}

fn signature_scalar(signature: [u8; 64], offset: u32) -> Secp256k1_Fr {
    let mut bytes = [0; 32];
    for i in 0..32 {
        bytes[i] = signature[offset + i];
    }
    Secp256k1_Fr::from_be_bytes(bytes)
}
