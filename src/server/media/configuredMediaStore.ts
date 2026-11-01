import type { PiWebConfigValues } from "../../shared/apiTypes.js";
import { piWebDataDir } from "../../config.js";
import { LocalCasMediaStore } from "./localCasMediaStore.js";

export function createConfiguredMediaStore(config: PiWebConfigValues, env: NodeJS.ProcessEnv = process.env): LocalCasMediaStore {
  return new LocalCasMediaStore({
    dataDir: piWebDataDir(env),
    ...(config.media?.maxImageBytes === undefined ? {} : { maxImageBytes: config.media.maxImageBytes }),
    ...(config.media?.maxAudioBytes === undefined ? {} : { maxAudioBytes: config.media.maxAudioBytes }),
  });
}
