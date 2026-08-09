---
"@jmfederico/pi-web": patch
---

Add chat media bubbles and durable private local session media. Agents can show images and audio through `pi_web_send_media`; PI WEB deduplicates them in its local content-addressed store and keeps only SHA-256 references in history while preserving temporary image input at the provider boundary. Audio supports byte-range playback, and operators can inspect storage, preview grace-based orphan collection, and invoke an explicit race-safe sweep through machine-scoped APIs.
