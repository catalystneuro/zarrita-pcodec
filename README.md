# zarrita-pcodec

[pcodec](https://github.com/pcodec/pcodec) support for [zarrita.js](https://github.com/manzt/zarrita.js). It lets zarrita read and write arrays compressed with [`numcodecs.PCodec`](https://numcodecs.readthedocs.io/en/stable/compression/pcodec.html), in Zarr v2 and v3.

## Installation

```bash
npm install zarrita zarrita-pcodec
```

## Usage

Register the codec once, before you read any arrays:

```ts
import * as zarr from "zarrita";
import { registerPcodec } from "zarrita-pcodec";

registerPcodec();

const store = new zarr.FetchStore("https://example.com/data.zarr");
const arr = await zarr.open(store, { kind: "array" });
const { data, shape } = await zarr.get(arr);
```

To write a pcodec array, name the codec when you create it. Writing needs a store that supports it, such as a `Map` in memory. `FetchStore` is read-only.

```ts
const store = new Map<string, Uint8Array>();
const arr = await zarr.create(store, {
  shape: [100_000],
  chunkShape: [10_000],
  dtype: "int16",
  codecs: [{ name: "numcodecs.pcodec", configuration: { level: 8 } }],
});

const data = Int16Array.from({ length: 100_000 }, (_, i) => i % 500);
await zarr.set(arr, null, { data, shape: [100_000], stride: [1] });
```

You can also register the codec class yourself:

```ts
import { PcodecCodec } from "zarrita-pcodec";

zarr.registry.set("numcodecs.pcodec", async () => PcodecCodec);
```

## Supported Features

- **Data types:** int8 to int64, uint8 to uint64, float16, float32 and float64. The float16 type needs a runtime with `Float16Array`, such as Node 24.
- **8-bit data and Python:** zarr-python can read int8 and uint8 arrays written by this package, but it cannot write to them, because `numcodecs.PCodec` does not compress 8-bit types. Use int16 or uint16 for arrays that you will also edit in Python.
- **Options for writing:** `level`, `mode_spec`, `delta_spec`, `delta_encoding_order` and `equal_pages_up_to`, with the same meaning as in numcodecs. The first write to an array fails with an `InvalidMetadataError` if an option is not valid.
- **Runtimes:** the codec needs WebAssembly SIMD, which is available in Chrome 91, Firefox 89, Safari 16.4 and Node 16.4, and in later versions of each.

## Implementation

The codec runs pcodec's own Rust library (pco 1.1.0), compiled to WebAssembly. The module is embedded in the package as base64, so bundlers need no configuration. It is loaded the first time a pcodec chunk is read or written.

## Development

```bash
npm install
npm test
npm run lint
npm run build
```

| Command | Description |
|---|---|
| `scripts/build-wasm.sh` | Rebuilds `src/pcodec-wasm.ts` from the Rust crate in `wasm/`. It needs [rustup](https://rustup.rs). |
| `uv run scripts/check-python.py` | Checks that zarr-python can read and edit arrays written by the built package. It needs [uv](https://docs.astral.sh/uv/). |
| `uv run scripts/generate-fixtures.py` | Regenerates the test arrays in `fixtures/` with zarr-python. It needs [uv](https://docs.astral.sh/uv/). |

## License

MIT. The embedded WebAssembly module includes Apache-2.0 code, listed in [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).
