// The published BN254 G1 hash-to-curve vectors from gnark-crypto v0.21.0, file
// `ecc/bn254/hash_vectors_test.go`. They use the RFC 9380 `QUUX-V01-CS02-with-` message set and pin every
// intermediate, so no Go toolchain is needed to check the two ports against the normative implementation.
export const GNARK_RO_DST = 'QUUX-V01-CS02-with-BN254G1_XMD:SHA-256_SVDW_RO_';

export const GNARK_RO_VECTORS = [
  {
    msg: '',
    u0: 0x2f87b81d9d6ef05ad4d249737498cc27e1bd485dca804487844feb3c67c1a9b5n,
    u1: 0x6de2d0d7c0d9c7a5a6c0b74675e7543f5b98186b5dbf831067449000b2b1f8en,
    q0: {
      x: 0xe449b959abbd0e5ab4c873eaeb1ccd887f1d9ad6cd671fd72cb8d77fb651892n,
      y: 0x29ff1e36867c60374695ee0c298fcbef2af16f8f97ed356fa75e61a797ebb265n,
    },
    q1: {
      x: 0x19388d9112a306fba595c3a8c63daa8f04205ad9581f7cf105c63c442d7c6511n,
      y: 0x182da356478aa7776d1de8377a18b41e933036d0b71ab03f17114e4e673ad6e4n,
    },
    p: {
      x: 0xa976ab906170db1f9638d376514dbf8c42aef256a54bbd48521f20749e59e86n,
      y: 0x2925ead66b9e68bfc309b014398640ab55f6619ab59bc1fab2210ad4c4d53d5n,
    },
  },
  {
    msg: 'abc',
    u0: 0x11945105b5e3d3b9392b5a2318409cbc28b7246aa47fa30da5739907737799a9n,
    u1: 0x1255fc9ad5a6e0fb440916f091229bda611c41be2f2283c3d8f98c596be4c8c9n,
    q0: {
      x: 0x1452c8cc24f8dedc25b24d89b87b64e25488191cecc78464fea84077dd156f8dn,
      y: 0x209c3633505ba956f5ce4d974a868db972b8f1b69d63c218d360996bcec1ad41n,
    },
    q1: {
      x: 0x4e8357c98524e6208ae2b771e370f0c449e839003988c2e4ce1eaf8d632559fn,
      y: 0x4396ec43dd8ec8f2b4a705090b5892219759da30154c39490fc4d59d51bb817n,
    },
    p: {
      x: 0x23f717bee89b1003957139f193e6be7da1df5f1374b26a4643b0378b5baf53d1n,
      y: 0x4142f826b71ee574452dbc47e05bc3e1a647478403a7ba38b7b93948f4e151dn,
    },
  },
  {
    msg: 'abcdef0123456789',
    u0: 0x2f7993a6b43a8dbb37060e790011a888157f456b895b925c3568690685f4983dn,
    u1: 0x2677d0532b47a4cead2488845e7df7ebc16c0b8a2cd8a6b7f4ce99f51659794en,
    q0: {
      x: 0x28d01790d2a1cc4832296774438acd46c2ce162d03099926478cf52319daba8dn,
      y: 0x10227ab2707fd65fb45e87f0a48cfe3556f04113d27b1da9a7ae1709007355e1n,
    },
    q1: {
      x: 0x7dc256c7aadac1b4e1d23b3b2bbb5e2ffd9c753b9073d8d952ead8f812ce1b3n,
      y: 0x2589008b2e15dcb3d16cdc1fed2634778001b1b28f0ab433f4f5ec6635c55e1en,
    },
    p: {
      x: 0x187dbf1c3c89aceceef254d6548d7163fdfa43084145f92c4c91c85c21442d4an,
      y: 0xabd99d5b0000910b56058f9cc3b0ab0a22d47cf27615f588924fac1e5c63b4dn,
    },
  },
  {
    msg: 'q128_qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
    u0: 0x2a50be15282ee276b76db1dab761f75401cdc8bd9fff81fcf4d428db16092a7bn,
    u1: 0x23b41953676183c30aca54b5c8bd3ffe3535a6238c39f6b15487a5467d5d20ebn,
    q0: {
      x: 0x1c53b05f2fce15ba0b9100650c0fb46de1fb62f1d0968b69151151bd25dfefa4n,
      y: 0x1fe783faf4bdbd79b717784dc59619106e4acccfe3b5d9750799729d855e7b81n,
    },
    q1: {
      x: 0x214a4e6e97adda47558f80088460eabd71ed35bc8ceafb99a493dd6f4e2b3f0an,
      y: 0xfaaeb29cc23f9d09b187a99741613aed84443e7c35736258f57982d336d13bdn,
    },
    p: {
      x: 0xfe2b0743575324fc452d590d217390ad48e5a16cf051bee5c40a2eba233f5cn,
      y: 0x794211e0cc72d3cbbdf8e4e5cd6e7d7e78d101ff94862caae8acbe63e9fdc78n,
    },
  },
  {
    msg: 'a512_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    u0: 0x48527470f534978bae262c0f3ba8380d7f560916af58af9ad7dcb6a4238e633n,
    u1: 0x19a6d8be25702820b9b11eada2d42f425343889637a01ecd7672fbcf590d9ffen,
    q0: {
      x: 0x2298ba379768da62495af6bb390ffca9156fde1dc167235b89c6dd008d2f2f3bn,
      y: 0x660564cf6fce5cdea4780f5976dd0932559336fd072b4ddd83ec37f00fc7699n,
    },
    q1: {
      x: 0x2811dea430f7a1f6c8c941ecdf0e1e725b8ad1801ad15e832654bd8f10b62f16n,
      y: 0x253390ed4fb39e58c30ca43892ab0428684cfb30b9df05fc239ab532eaa02444n,
    },
    p: {
      x: 0x1b05dc540bd79fd0fea4fbb07de08e94fc2e7bd171fe025c479dc212a2173cen,
      y: 0x1bf028afc00c0f843d113758968f580640541728cfc6d32ced9779aa613cd9b0n,
    },
  },
];

export const GNARK_NU_DST = 'QUUX-V01-CS02-with-BN254G1_XMD:SHA-256_SVDW_NU_';

export const GNARK_NU_VECTORS = [
  {
    msg: '',
    p: {
      x: 0x1bb8810e2ceaf04786d4efd216fc2820ddd9363712efc736ada11049d8af5925n,
      y: 0x1efbf8d54c60d865cce08437668ea30f5bf90d287dbd9b5af31da852915e8f11n,
    },
  },
  {
    msg: 'abc',
    p: {
      x: 0xda4a96147df1f35b0f820bd35c6fac3b80e8e320de7c536b1e054667b22c332n,
      y: 0x189bd3fbffe4c8740d6543754d95c790e44cd2d162858e3b733d2b8387983bb7n,
    },
  },
  {
    msg: 'abcdef0123456789',
    p: {
      x: 0x2ff727cfaaadb3acab713fa22d91f5fddab3ed77948f3ef6233d7ea9b03f4da1n,
      y: 0x304080768fd2f87a852155b727f97db84b191e41970506f0326ed4046d1141aan,
    },
  },
  {
    msg: 'q128_qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq',
    p: {
      x: 0x11a2eaa8e3e89de056d1b3a288a7f733c8a1282efa41d28e71af065ab245df9bn,
      y: 0x60f37c447ac29fd97b9bb83be98ddccf15e34831a9cdf5493b7fede0777ae06n,
    },
  },
  {
    msg: 'a512_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    p: {
      x: 0x27409dccc6ee4ce90e24744fda8d72c0bc64e79766f778da0c1c0ef1c186ea84n,
      y: 0x1ac201a542feca15e77f30370da183514dc99d8a0b2c136d64ede35cd0b51dc0n,
    },
  },
];
