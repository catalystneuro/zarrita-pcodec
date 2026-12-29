import { registry } from "zarrita";

import { PcodecCodec } from "./pcodec.js";

export { PcodecCodec, type PcodecConfig } from "./pcodec.js";

/**
 * Registers the codec with zarrita as `numcodecs.pcodec`. Call it once, before reading arrays.
 *
 * The name covers Zarr v3 arrays and Zarr v2 arrays whose compressor id is `pcodec`.
 */
export function registerPcodec(): void {
	registry.set("numcodecs.pcodec", async () => PcodecCodec);
}
