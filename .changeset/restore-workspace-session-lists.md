---
"@jmfederico/pi-web": patch
---

Restore cached session lists immediately when revisiting a workspace, retain them if revalidation fails, and share overlapping list requests without allowing older selections to win. Preserve explicit blank tabs and browser Back history when reconciling cached navigation.
