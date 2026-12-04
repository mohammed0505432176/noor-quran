// Neon backend for نور الحياة: Postgres + one Function ("noor") that serves auth, progress sync, family circles and the AI.
// Secrets come from the gitignored .env.local passed with `neon deploy --env .env.local`. Every AI provider key is optional:
// a missing one is skipped (Pollinations, keyless, is the last resort for chat). Missing optional keys keep their deployed value.
import { defineConfig } from "@neon/config/v1";

const opt = (v: string | undefined) => ({ value: v, required: false as const, onUndefined: "skip" as const });

export default defineConfig({
  functions: {
    noor: {
      name: "noor api",
      source: "src/index.ts",
      env: {
        JWT_SECRET: { value: process.env.JWT_SECRET, required: true },
        GOOGLE_CLIENT_ID: opt(process.env.GOOGLE_CLIENT_ID),
        GOOGLE_CLIENT_SECRET: opt(process.env.GOOGLE_CLIENT_SECRET),
        GEMINI_API_KEY: opt(process.env.GEMINI_API_KEY),
        GROQ_API_KEY: opt(process.env.GROQ_API_KEY),
        OPENROUTER_API_KEY: opt(process.env.OPENROUTER_API_KEY),
        CEREBRAS_API_KEY: opt(process.env.CEREBRAS_API_KEY),
        MISTRAL_API_KEY: opt(process.env.MISTRAL_API_KEY),
        NVIDIA_API_KEY: opt(process.env.NVIDIA_API_KEY),
        CLOUDFLARE_ACCOUNT_ID: opt(process.env.CLOUDFLARE_ACCOUNT_ID),
        CLOUDFLARE_API_TOKEN: opt(process.env.CLOUDFLARE_API_TOKEN),
        COHERE_API_KEY: opt(process.env.COHERE_API_KEY),
        QURAN_ASR_URL: opt(process.env.QURAN_ASR_URL),
        QURAN_ASR_TOKEN: opt(process.env.QURAN_ASR_TOKEN),
      },
    },
  },
});
