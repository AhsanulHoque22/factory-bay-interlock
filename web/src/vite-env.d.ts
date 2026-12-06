/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Optional absolute origin of the API (for example https://api.example.com). Empty means same origin. */
  readonly VITE_API_BASE?: string;
}
