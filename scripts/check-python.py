# /// script
# requires-python = ">=3.12"
# dependencies = [
#     "zarr==3.4.1",
#     "numcodecs==0.17.0",
#     "pcodec==1.1.0",
#     "numpy==2.5.4",
# ]
# ///
"""Checks that zarr-python can read and edit arrays written by this package.

Run `npm run build` first: the arrays are written with the package in dist/.
"""

import pathlib
import subprocess
import tempfile
import warnings

import numpy as np
import zarr

ROOT = pathlib.Path(__file__).parent.parent

# Writes one 5 x 4 array per case, holding 0 to 19, in chunks of 3 x 4 (so one chunk is partial).
WRITE = """
import { FileSystemStore } from "@zarrita/storage";
import * as zarr from "zarrita";
import { registerPcodec } from "./dist/index.js";

registerPcodec();
const TYPES = {
	int8: Int8Array, uint8: Uint8Array, int16: Int16Array, uint16: Uint16Array,
	int32: Int32Array, uint32: Uint32Array, int64: BigInt64Array, uint64: BigUint64Array,
	float16: Float16Array, float32: Float32Array, float64: Float64Array,
};
const pcodec = (configuration = {}) => ({ name: "numcodecs.pcodec", configuration });
const cases = Object.keys(TYPES).map((dtype) => [dtype, dtype, [pcodec()]]);
cases.push(
	["transposed", "int16", [{ name: "transpose", configuration: { order: [1, 0] } }, pcodec()]],
	["consecutive", "int16", [pcodec({ delta_spec: "try_consecutive", delta_encoding_order: 1 })]],
	["legacy-order", "int16", [pcodec({ delta_encoding_order: 2 })]],
	["small-pages", "int16", [pcodec({ level: 12, mode_spec: "classic", equal_pages_up_to: 5 })]],
);
const root = zarr.root(new FileSystemStore(process.argv[2]));
for (const [name, dtype, codecs] of cases) {
	const arr = await zarr.create(root.resolve(name), {
		shape: [5, 4], chunkShape: [3, 4], dtype, codecs,
	});
	const big = dtype.endsWith("int64");
	const data = TYPES[dtype].from({ length: 20 }, (_, i) => (big ? BigInt(i) : i));
	await zarr.set(arr, null, { data, shape: [5, 4], stride: [4, 1] });
}
"""

# numcodecs.PCodec does not compress 8-bit types
READ_ONLY = {"int8", "uint8"}

with tempfile.TemporaryDirectory() as tmp:
    subprocess.run(["node", "--input-type=module", "-", tmp], input=WRITE, text=True, check=True, cwd=ROOT)
    warnings.filterwarnings("ignore", message=".*not part of.*Zarr.*")
    paths = sorted(pathlib.Path(tmp).iterdir())
    assert len(paths) == 15, paths
    for path in paths:
        expected = np.arange(20).reshape(5, 4)
        arr = zarr.open_array(path, mode="r+")
        np.testing.assert_array_equal(arr[:], expected)
        if path.name in READ_ONLY:
            print(f"{path.name}: read")
            continue
        arr[1, 2] = expected[1, 2] = 77
        np.testing.assert_array_equal(zarr.open_array(path, mode="r")[:], expected)
        print(f"{path.name}: read and edited")
