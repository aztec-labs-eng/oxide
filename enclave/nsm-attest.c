/*
 * nsm-attest: Minimal NSM attestation helper for Nitro Enclaves.
 *
 * Reads user_data from stdin (raw bytes), sends an NSM Attestation request
 * via /dev/nsm ioctl, extracts the COSE_Sign1 document from the CBOR
 * response, and writes it to stdout.
 *
 * Usage: echo -n <user_data> | nsm-attest [--public-key <hex>]
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/ioctl.h>
#include <errno.h>

/* Match the kernel uapi exactly: include/uapi/linux/nsm.h. Both addr and len are u64.
 * A struct with `unsigned int` lengths would read garbage into the high 32 bits of the
 * u64 the kernel sees, intermittently making NSM reject the request and return 0 bytes. */
struct nsm_iovec {
    uint64_t addr;
    uint64_t len;
};
struct nsm_raw {
    struct nsm_iovec request;
    struct nsm_iovec response;
};

#define NSM_MAGIC 0x0A
#define NSM_IOCTL_REQUEST _IOWR(NSM_MAGIC, 0, struct nsm_raw)
#define NSM_REQUEST_MAX_SIZE  0x1000
#define NSM_RESPONSE_MAX_SIZE 0x3000

/* CBOR helpers — minimal encoder */
static int cbor_enc_map(unsigned char *buf, int n) {
    buf[0] = 0xa0 | (n & 0x1f); return 1;
}
static int cbor_enc_text(unsigned char *buf, const char *s) {
    int len = strlen(s), off = 0;
    if (len <= 23) { buf[off++] = 0x60 | len; }
    else { buf[off++] = 0x78; buf[off++] = len; }
    memcpy(buf + off, s, len);
    return off + len;
}
static int cbor_enc_bytes(unsigned char *buf, const unsigned char *data, int len) {
    int off = 0;
    if (len <= 23) { buf[off++] = 0x40 | len; }
    else if (len <= 255) { buf[off++] = 0x58; buf[off++] = len; }
    else { buf[off++] = 0x59; buf[off++] = (len >> 8); buf[off++] = len & 0xff; }
    memcpy(buf + off, data, len);
    return off + len;
}
static int cbor_enc_null(unsigned char *buf) { buf[0] = 0xf6; return 1; }

/* Minimal CBOR decoder — find a byte string value for a given text key in a map */
static int cbor_decode_uint(const unsigned char *buf, int len, unsigned int *val) {
    if (len < 1) return -1;
    unsigned char major = buf[0] >> 5;
    unsigned char info = buf[0] & 0x1f;
    if (info <= 23) { *val = info; return 1; }
    if (info == 24 && len >= 2) { *val = buf[1]; return 2; }
    if (info == 25 && len >= 3) { *val = (buf[1] << 8) | buf[2]; return 3; }
    if (info == 26 && len >= 5) { *val = ((unsigned)buf[1] << 24) | (buf[2] << 16) | (buf[3] << 8) | buf[4]; return 5; }
    (void)major;
    return -1;
}

/* Skip one CBOR item, return bytes consumed */
static int cbor_skip(const unsigned char *buf, int len) {
    if (len < 1) return -1;
    unsigned char major = buf[0] >> 5;
    unsigned int val;
    int hdr = cbor_decode_uint(buf, len, &val);
    if (hdr < 0) return -1;
    switch (major) {
        case 0: case 1: return hdr; /* uint, negint */
        case 2: case 3: return hdr + val; /* bytes, text */
        case 4: { /* array */
            int off = hdr;
            for (unsigned i = 0; i < val; i++) { int s = cbor_skip(buf+off, len-off); if (s < 0) return -1; off += s; }
            return off;
        }
        case 5: { /* map */
            int off = hdr;
            for (unsigned i = 0; i < val * 2; i++) { int s = cbor_skip(buf+off, len-off); if (s < 0) return -1; off += s; }
            return off;
        }
        case 7: return hdr; /* simple/float */
    }
    return -1;
}

/* Find byte string for a text key in the top-level map, return pointer and length */
static int cbor_find_bytes_in_map(const unsigned char *buf, int len, const char *key,
                                   const unsigned char **out, unsigned int *out_len) {
    if (len < 1 || (buf[0] >> 5) != 5) return -1;
    unsigned int map_len;
    int off = cbor_decode_uint(buf, len, &map_len);
    if (off < 0) return -1;
    int klen = strlen(key);
    for (unsigned i = 0; i < map_len; i++) {
        /* Check if key is a text string matching our target */
        unsigned char kmaj = buf[off] >> 5;
        unsigned int kval;
        int khdr = cbor_decode_uint(buf + off, len - off, &kval);
        if (khdr < 0) return -1;
        int match = (kmaj == 3 && (int)kval == klen && memcmp(buf + off + khdr, key, klen) == 0);
        off += khdr + (kmaj >= 2 && kmaj <= 3 ? kval : 0);
        if (kmaj == 4 || kmaj == 5) { int s = cbor_skip(buf + off - khdr, len - off + khdr); off = off - khdr + s; match = 0; /* keys can't be arrays/maps */ }

        /* Value */
        if (match) {
            unsigned char vmaj = buf[off] >> 5;
            unsigned int vval;
            int vhdr = cbor_decode_uint(buf + off, len - off, &vval);
            if (vhdr < 0) return -1;
            if (vmaj == 2) { *out = buf + off + vhdr; *out_len = vval; return 0; }
            /* Value is a map — recurse into it for nested searches */
            return -1;
        }
        int s = cbor_skip(buf + off, len - off);
        if (s < 0) return -1;
        off += s;
    }
    return -1;
}

/* Hex-dump up to `cap` bytes of `buf` to stderr with a single-line label. Diagnostic-only;
 * keeps the error paths in `check_pcr_locked` self-describing. */
static void dump_hex(const char *label, const unsigned char *buf, unsigned int len, unsigned int cap) {
    unsigned int n = len < cap ? len : cap;
    fprintf(stderr, "%s (len=%u): ", label, len);
    for (unsigned int i = 0; i < n; i++) fprintf(stderr, "%02x", buf[i]);
    if (len > cap) fprintf(stderr, "...");
    fprintf(stderr, "\n");
}

/*
 * Issue DescribePCR(index) and assert the PCR is locked. AWS automatically locks PCRs 0-2
 * before the enclave begins executing; an explicit check catches any NSM-side regression
 * that would otherwise let in-enclave code mutate the measurement after boot.
 *
 * Request:  {"DescribePCR": {"index": <uint>}}
 * Response: {"DescribePCR": {"lock": <bool>, "data": <bytes>}}
 *
 * Returns 0 if locked, -1 otherwise (and writes to stderr).
 */
static int check_pcr_locked(int fd, unsigned int index) {
    unsigned char req[32];
    int off = 0;
    off += cbor_enc_map(req + off, 1);
    off += cbor_enc_text(req + off, "DescribePCR");
    off += cbor_enc_map(req + off, 1);
    off += cbor_enc_text(req + off, "index");
    /* PCR indices 0..15 fit in CBOR's single-byte small-uint encoding. */
    req[off++] = (unsigned char)(index & 0x1f);

    unsigned char resp[256];
    memset(resp, 0, sizeof(resp));
    struct nsm_raw msg = {
        .request  = { .addr = (uint64_t)(uintptr_t)req,  .len = (uint64_t)off },
        .response = { .addr = (uint64_t)(uintptr_t)resp, .len = sizeof(resp) },
    };
    if (ioctl(fd, NSM_IOCTL_REQUEST, &msg) < 0) {
        fprintf(stderr, "nsm-attest: DescribePCR(%u) ioctl: %s\n", index, strerror(errno));
        dump_hex("  request",  req,  off, 64);
        return -1;
    }
    unsigned int response_len = (unsigned int)msg.response.len;
    if (response_len == 0) {
        fprintf(stderr, "nsm-attest: DescribePCR(%u): empty response\n", index);
        dump_hex("  request",  req,  off, 64);
        return -1;
    }

    /* Outer: {"DescribePCR": <innermap>} — skip the single key. */
    unsigned int outer_len;
    int ohdr = cbor_decode_uint(resp, response_len, &outer_len);
    if (ohdr < 0 || (resp[0] >> 5) != 5) {
        fprintf(stderr, "nsm-attest: DescribePCR(%u): outer not a map\n", index);
        dump_hex("  request",  req,  off, 64);
        dump_hex("  response", resp, response_len, 96);
        return -1;
    }
    int pos = ohdr;
    int ks = cbor_skip(resp + pos, response_len - pos);
    if (ks < 0) { fprintf(stderr, "nsm-attest: DescribePCR(%u): bad outer key\n", index); return -1; }
    pos += ks;

    /* Inner: {"lock": <bool>, "data": <bytes>} — find "lock" by linear scan. CBOR bools are
     * 0xf4 (false) / 0xf5 (true) per RFC 8949 (major 7, simple values 20/21). */
    if ((resp[pos] >> 5) != 5) {
        fprintf(stderr, "nsm-attest: DescribePCR(%u): inner not a map\n", index);
        return -1;
    }
    unsigned int inner_len;
    int ihdr = cbor_decode_uint(resp + pos, response_len - pos, &inner_len);
    if (ihdr < 0) return -1;
    int ipos = pos + ihdr;
    for (unsigned i = 0; i < inner_len; i++) {
        int key_start = ipos;
        int kskip = cbor_skip(resp + ipos, response_len - ipos);
        if (kskip < 0) return -1;
        int is_lock = 0;
        if ((resp[key_start] >> 5) == 3) {
            unsigned int klen;
            int khdr = cbor_decode_uint(resp + key_start, response_len - key_start, &klen);
            if (khdr > 0 && klen == 4 && key_start + khdr + 4 <= (int)response_len) {
                is_lock = (memcmp(resp + key_start + khdr, "lock", 4) == 0);
            }
        }
        ipos += kskip;
        if (is_lock) {
            if (ipos >= (int)response_len) return -1;
            unsigned char b = resp[ipos];
            if (b == 0xf5) return 0;
            if (b == 0xf4) { fprintf(stderr, "nsm-attest: PCR%u not locked\n", index); return -1; }
            fprintf(stderr, "nsm-attest: PCR%u 'lock' not a bool (0x%02x)\n", index, b);
            return -1;
        }
        int vskip = cbor_skip(resp + ipos, response_len - ipos);
        if (vskip < 0) return -1;
        ipos += vskip;
    }
    fprintf(stderr, "nsm-attest: DescribePCR(%u): 'lock' field not found\n", index);
    return -1;
}

static int hex_decode(const char *hex, unsigned char *out, int max_len) {
    int len = strlen(hex);
    if (len % 2 != 0 || len / 2 > max_len) return -1;
    for (int i = 0; i < len; i += 2) {
        unsigned int byte;
        if (sscanf(hex + i, "%2x", &byte) != 1) return -1;
        out[i / 2] = byte;
    }
    return len / 2;
}

int main(int argc, char **argv) {
    unsigned char user_data[256];
    int user_data_len = fread(user_data, 1, sizeof(user_data), stdin);

    unsigned char public_key[4096];
    int public_key_len = 0;
    for (int i = 1; i < argc - 1; i++) {
        if (strcmp(argv[i], "--public-key") == 0) {
            public_key_len = hex_decode(argv[i + 1], public_key, sizeof(public_key));
            if (public_key_len < 0) { fprintf(stderr, "nsm-attest: bad --public-key hex\n"); return 1; }
        }
    }

    /* Build CBOR request: {"Attestation": {"user_data": <bytes>, "nonce": null, "public_key": <bytes|null>}} */
    unsigned char req[NSM_REQUEST_MAX_SIZE];
    int off = 0;
    off += cbor_enc_map(req + off, 1);
    off += cbor_enc_text(req + off, "Attestation");
    off += cbor_enc_map(req + off, 3);
    off += cbor_enc_text(req + off, "user_data");
    off += (user_data_len > 0) ? cbor_enc_bytes(req + off, user_data, user_data_len) : cbor_enc_null(req + off);
    off += cbor_enc_text(req + off, "nonce");
    off += cbor_enc_null(req + off);
    off += cbor_enc_text(req + off, "public_key");
    off += (public_key_len > 0) ? cbor_enc_bytes(req + off, public_key, public_key_len) : cbor_enc_null(req + off);

    int fd = open("/dev/nsm", O_RDWR);
    if (fd < 0) { fprintf(stderr, "nsm-attest: /dev/nsm: %s\n", strerror(errno)); return 1; }

    /* Defense-in-depth: assert PCRs 0..2 are locked before the attestation is generated.
     * AWS guarantees this automatically; the explicit check catches any regression. */
    for (unsigned i = 0; i <= 2; i++) {
        if (check_pcr_locked(fd, i) < 0) { close(fd); return 1; }
    }

    unsigned char resp[NSM_RESPONSE_MAX_SIZE];
    memset(resp, 0, sizeof(resp));
    struct nsm_raw msg = {
        .request  = { .addr = (uint64_t)(uintptr_t)req,  .len = (uint64_t)off },
        .response = { .addr = (uint64_t)(uintptr_t)resp, .len = sizeof(resp) },
    };

    if (ioctl(fd, NSM_IOCTL_REQUEST, &msg) < 0) { fprintf(stderr, "nsm-attest: ioctl: %s\n", strerror(errno)); close(fd); return 1; }
    close(fd);
    unsigned int response_len = (unsigned int)msg.response.len;

    /*
     * NSM response CBOR: {"Attestation": {"document": <bytes>}}
     * Extract the document bytes.
     */
    /* First: find "Attestation" map in outer map */
    unsigned int outer_len;
    int ohdr = cbor_decode_uint(resp, response_len, &outer_len);
    if (ohdr < 0 || (resp[0] >> 5) != 5) { fprintf(stderr, "nsm-attest: bad response (not a map)\n"); return 1; }

    /* Skip the "Attestation" key text, then find "document" in the inner map */
    int pos = ohdr;
    /* Skip key */
    int ks = cbor_skip(resp + pos, response_len - pos);
    if (ks < 0) { fprintf(stderr, "nsm-attest: bad response key\n"); return 1; }
    pos += ks;

    /* Now pos points at the inner map value */
    const unsigned char *doc;
    unsigned int doc_len;
    if (cbor_find_bytes_in_map(resp + pos, response_len - pos, "document", &doc, &doc_len) < 0) {
        fprintf(stderr, "nsm-attest: 'document' not found in response\n");
        /* Dump first bytes for debugging */
        fprintf(stderr, "response (%u bytes): ", response_len);
        for (unsigned i = 0; i < response_len && i < 64; i++) fprintf(stderr, "%02x", resp[i]);
        fprintf(stderr, "\n");
        return 1;
    }

    fwrite(doc, 1, doc_len, stdout);
    return 0;
}
