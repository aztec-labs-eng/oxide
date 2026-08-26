/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ENV_MANIFEST_URL?: string;
  readonly VITE_OXIDE_VERSION_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
