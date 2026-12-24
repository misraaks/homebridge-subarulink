import type { API } from "homebridge";

import { SubaruLinkPlatform } from "./platform";
import { PLATFORM_NAME, PLUGIN_NAME } from "./settings";

/**
 * Registers the SubaruLink dynamic platform with Homebridge.
 */
export default (api: API) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, SubaruLinkPlatform);
};
