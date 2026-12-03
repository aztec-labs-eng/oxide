use crate::{PublicKey, Signature, verify};
use crate::vectors::{MESSAGE, PUB_X, PUB_Y, SIG_R, SIG_S, SIG_S_HIGH};

global P: [u8; 48] = [
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff,
];

global N: [u8; 48] = [
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xff, 0xff, 0xc7, 0x63, 0x4d, 0x81, 0xf4, 0x37, 0x2d, 0xdf, 0x58, 0x1a, 0x0d, 0xb2, 0x48, 0xb0,
    0xa7, 0x7a, 0xec, 0xec, 0x19, 0x6a, 0xcc, 0xc5, 0x29, 0x73,
];

fn key() -> PublicKey {
    PublicKey { x: PUB_X, y: PUB_Y }
}

fn flip(bytes: [u8; 48], index: u32) -> [u8; 48] {
    let mut out = bytes;
    out[index] ^= 1;
    out
}

#[test]
unconstrained fn accepts_a_valid_signature() {
    assert(verify(key(), Signature { r: SIG_R, s: SIG_S }, MESSAGE));
}

#[test]
unconstrained fn accepts_the_high_s_form() {
    assert(verify(key(), Signature { r: SIG_R, s: SIG_S_HIGH }, MESSAGE));
}

#[test]
unconstrained fn rejects_another_message() {
    let mut message = MESSAGE;
    message[0] ^= 1;
    assert(!verify(key(), Signature { r: SIG_R, s: SIG_S }, message));
}

#[test]
unconstrained fn rejects_a_changed_signature() {
    assert(!verify(key(), Signature { r: flip(SIG_R, 47), s: SIG_S }, MESSAGE));
    assert(!verify(key(), Signature { r: SIG_R, s: flip(SIG_S, 47) }, MESSAGE));
}

#[test]
unconstrained fn rejects_another_key() {
    let other = PublicKey { x: PUB_X, y: flip(PUB_Y, 47) };
    assert(!verify(other, Signature { r: SIG_R, s: SIG_S }, MESSAGE));
}

#[test]
unconstrained fn rejects_scalars_out_of_range() {
    assert(!verify(key(), Signature { r: [0; 48], s: SIG_S }, MESSAGE));
    assert(!verify(key(), Signature { r: SIG_R, s: [0; 48] }, MESSAGE));
    assert(!verify(key(), Signature { r: N, s: SIG_S }, MESSAGE));
    assert(!verify(key(), Signature { r: SIG_R, s: N }, MESSAGE));
    assert(!verify(key(), Signature { r: [0xff; 48], s: SIG_S }, MESSAGE));
}

#[test]
unconstrained fn rejects_coordinates_out_of_range() {
    assert(
        !verify(
            PublicKey { x: P, y: PUB_Y },
            Signature { r: SIG_R, s: SIG_S },
            MESSAGE,
        ),
    );
    assert(
        !verify(
            PublicKey { x: PUB_X, y: [0xff; 48] },
            Signature { r: SIG_R, s: SIG_S },
            MESSAGE,
        ),
    );
}

#[test]
unconstrained fn rejects_the_zero_point() {
    assert(
        !verify(
            PublicKey { x: [0; 48], y: [0; 48] },
            Signature { r: SIG_R, s: SIG_S },
            MESSAGE,
        ),
    );
}
