import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import { FileSystemStore } from "@zarrita/storage";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DataType } from "zarrita";
import {
	create,
	get,
	InvalidMetadataError,
	open,
	registry,
	root,
	set,
	UnknownCodecError,
} from "zarrita";
import { PcodecCodec, registerPcodec } from "../src/index.js";

let __dirname = path.dirname(url.fileURLToPath(import.meta.url));
let fixtures = path.resolve(__dirname, "../fixtures");

// arrays written by zarr-python's numcodecs.PCodec (scripts/generate-fixtures.py); each has an
// uncompressed twin `<name>.expected`
function names(version: "v2" | "v3"): string[] {
	return fs
		.readdirSync(path.join(fixtures, version, "pcodec.zarr"))
		.filter(
			(n) =>
				!n.endsWith(".expected") && !n.startsWith(".") && n !== "zarr.json",
		);
}

// values in C order, whatever memory order `get` returned (a transpose codec keeps the chunk's order)
function cOrder(chunk: {
	data: ArrayLike<unknown>;
	shape: number[];
	stride: number[];
}): unknown[] {
	let { data, shape, stride } = chunk;
	let n = shape.reduce((a, b) => a * b, 1);
	let out = new Array(n);
	let index = new Array(shape.length).fill(0);
	for (let i = 0; i < n; i++) {
		let offset = 0;
		for (let d = 0; d < shape.length; d++) offset += index[d] * stride[d];
		out[i] = data[offset];
		for (let d = shape.length - 1; d >= 0; d--) {
			if (++index[d] < shape[d]) break;
			index[d] = 0;
		}
	}
	return out;
}

async function readBoth(version: "v2" | "v3", name: string) {
	let store = new FileSystemStore(path.join(fixtures, version, "pcodec.zarr"));
	let opener = version === "v2" ? open.v2 : open.v3;
	let arr = await opener(root(store).resolve(name), { kind: "array" });
	let expected = await opener(root(store).resolve(`${name}.expected`), {
		kind: "array",
	});
	return { arr, expected };
}

beforeAll(() => {
	registerPcodec();
});

it("zarrita needs the codec registered", async () => {
	registry.delete("numcodecs.pcodec");
	try {
		let { arr } = await readBoth("v3", "1d.int16");
		await expect(get(arr)).rejects.toThrow(UnknownCodecError);
	} finally {
		registerPcodec();
	}
	let { arr } = await readBoth("v3", "1d.int16");
	expect((await get(arr)).shape).toEqual([1000]);
});

describe("pcodec: arrays written by zarr-python", () => {
	for (let version of ["v3", "v2"] as const) {
		for (let name of names(version)) {
			it(`${version} ${name}`, async () => {
				let { arr, expected } = await readBoth(version, name);
				let got = await get(arr);
				let want = await get(expected);
				expect(got.shape).toEqual(want.shape);
				// biome-ignore lint/suspicious/noExplicitAny: any numeric chunk
				expect(cOrder(got as any)).toEqual(cOrder(want as any));
			});
		}
	}

	it("reads a window across chunk boundaries (v3, transposed)", async () => {
		let { arr, expected } = await readBoth("v3", "2d.transposed.int16");
		let sel = [{ start: 250, stop: 780, step: null }, null] as const;
		// biome-ignore lint/suspicious/noExplicitAny: selection type
		let got = await get(arr, sel as any);
		// biome-ignore lint/suspicious/noExplicitAny: selection type
		let want = await get(expected, sel as any);
		expect(got.shape).toEqual([530, 6]);
		// biome-ignore lint/suspicious/noExplicitAny: any numeric chunk
		expect(cOrder(got as any)).toEqual(cOrder(want as any));
	});

	it("reads one channel of the per-channel sharded layout", async () => {
		let { arr, expected } = await readBoth("v3", "2d.sharded.int16");
		let got = await get(arr, [null, 3]);
		let want = await get(expected, [null, 3]);
		expect(got.shape).toEqual([1000]);
		expect(Array.from(got.data as Int16Array)).toEqual(
			Array.from(want.data as Int16Array),
		);
	});
});

const TYPED: Record<string, (n: number) => ArrayLike<number | bigint>> = {
	int8: (n) => Int8Array.from({ length: n }, (_, i) => (i % 200) - 100),
	uint8: (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7) % 256),
	int16: (n) =>
		Int16Array.from({ length: n }, (_, i) => Math.round(300 * Math.sin(i / 9))),
	uint16: (n) => Uint16Array.from({ length: n }, (_, i) => 1000 + (i % 77)),
	int32: (n) => Int32Array.from({ length: n }, (_, i) => i * i - 5000),
	uint32: (n) => Uint32Array.from({ length: n }, (_, i) => i * 3),
	int64: (n) => BigInt64Array.from({ length: n }, (_, i) => BigInt(i) * -3n),
	uint64: (n) => BigUint64Array.from({ length: n }, (_, i) => BigInt(i) << 20n),
	float32: (n) => Float32Array.from({ length: n }, (_, i) => Math.sin(i / 5)),
	float64: (n) => Float64Array.from({ length: n }, (_, i) => i / 3),
};

describe("pcodec: encode and decode in zarrita", () => {
	for (let [dtype, make] of Object.entries(TYPED)) {
		it(`roundtrips ${dtype}`, async () => {
			let data = make(1234);
			let codec = PcodecCodec.fromConfig(
				{ level: 8 },
				{
					dataType: dtype as DataType,
					shape: [1234],
				},
			);
			let chunk = { data, shape: [1234], stride: [1] };
			// biome-ignore lint/suspicious/noExplicitAny: generic chunk
			let encoded = await codec.encode(chunk as any);
			expect(encoded.byteLength).toBeLessThan(
				(data as unknown as ArrayBufferView).byteLength,
			);
			let decoded = await codec.decode(encoded);
			expect(Array.from(decoded.data as ArrayLike<unknown>)).toEqual(
				Array.from(data),
			);
		});
	}

	it("roundtrips through zarrita's create/set/get", async () => {
		let store = new Map<string, Uint8Array>();
		let arr = await create(root(store).resolve("x"), {
			shape: [100, 3],
			chunkShape: [40, 3],
			dtype: "int32",
			codecs: [
				{ name: "transpose", configuration: { order: [1, 0] } },
				{ name: "numcodecs.pcodec", configuration: { level: 8 } },
			],
		});
		let data = Int32Array.from({ length: 300 }, (_, i) => (i * 37) % 1001);
		await set(arr, null, { data, shape: [100, 3], stride: [3, 1] });
		let got = await get(arr);
		// biome-ignore lint/suspicious/noExplicitAny: any numeric chunk
		expect(cOrder(got as any)).toEqual(Array.from(data));
	});

	it("rejects a data type pcodec does not support", () => {
		expect(() =>
			PcodecCodec.fromConfig({}, { dataType: "bool", shape: [4] }),
		).toThrow(InvalidMetadataError);
	});

	it("raises on bytes that are not pcodec", async () => {
		let codec = PcodecCodec.fromConfig({}, { dataType: "int16", shape: [4] });
		await expect(codec.decode(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
			/pcodec/,
		);
	});

	it("raises when the decoded length does not match the chunk", async () => {
		let a = PcodecCodec.fromConfig({}, { dataType: "int16", shape: [10] });
		let b = PcodecCodec.fromConfig({}, { dataType: "int16", shape: [12] });
		let bytes = await a.encode({
			data: new Int16Array(10).fill(3),
			shape: [10],
			stride: [1],
		});
		await expect(b.decode(bytes)).rejects.toThrow(/decoded 10 values/);
	});

	// the extra values are in the same page, in a page after an exact fit, and in many pages
	for (let [stored, expected, page] of [
		[300, 299, 262144],
		[512, 256, 256],
		[300, 100, 50],
		[1, 0, 262144],
	]) {
		it(`raises when ${stored} values are stored for a chunk of ${expected} (pages of ${page})`, async () => {
			let a = int16Codec([stored], { equal_pages_up_to: page });
			let bytes = await a.encode(int16Chunk([stored]));
			await expect(int16Codec([expected]).decode(bytes)).rejects.toThrow(
				`more than the ${expected} values`,
			);
		});
	}

	it("roundtrips chunks of any length, in one page or several", async () => {
		for (let n of [0, 1, 255, 256, 257, 511, 512, 513, 1000]) {
			for (let page of [100, 256, 262144]) {
				let codec = int16Codec([n], { equal_pages_up_to: page });
				let chunk = int16Chunk([n]);
				let decoded = await codec.decode(await codec.encode(chunk));
				expect(decoded.data).toEqual(chunk.data);
			}
		}
	});

	it("refuses a chunk too large for WebAssembly memory", async () => {
		let bytes = await int16Codec([4]).encode(int16Chunk([4]));
		await expect(int16Codec([2 ** 20, 2 ** 20]).decode(bytes)).rejects.toThrow(
			/too large/,
		);
	});
});

function int16Codec(shape: number[], configuration: unknown = {}) {
	return PcodecCodec.fromConfig(configuration, { dataType: "int16", shape });
}

/** A C-ordered chunk holding 0, 1, 2, ... */
function int16Chunk(shape: number[]) {
	let n = shape.reduce((a, b) => a * b, 1);
	let stride = shape.map((_, i) =>
		shape.slice(i + 1).reduce((a, b) => a * b, 1),
	);
	return { data: Int16Array.from({ length: n }, (_, i) => i), shape, stride };
}

describe("pcodec: decoded chunks are independent", () => {
	it("later reads do not change when a caller edits a chunk", async () => {
		let arr = await create(new Map<string, Uint8Array>(), {
			shape: [2, 3],
			chunkShape: [2, 3],
			dtype: "int16",
			codecs: [{ name: "numcodecs.pcodec", configuration: {} }],
		});
		await set(arr, null, int16Chunk([2, 3]));
		let chunk = await arr.getChunk([0, 0]);
		chunk.shape.reverse();
		chunk.stride.reverse();
		expect(arr.chunks).toEqual([2, 3]);
		let again = await arr.getChunk([0, 0]);
		expect(again.shape).toEqual([2, 3]);
		expect(again.stride).toEqual([3, 1]);
		expect(Array.from((await get(arr)).data)).toEqual([0, 1, 2, 3, 4, 5]);
	});

	it("the codec keeps its own copy of the chunk shape", async () => {
		let shape = [2, 3];
		let codec = int16Codec(shape);
		let bytes = await codec.encode(int16Chunk([2, 3]));
		shape.reverse();
		expect((await codec.decode(bytes)).shape).toEqual([2, 3]);
	});
});

describe("pcodec: options for writing", () => {
	for (let [field, configuration] of [
		["level", { level: 3.5 }],
		["level", { level: -1 }],
		["level", { level: 13 }],
		["level", { level: 2 ** 32 + 8 }],
		["level", { level: "8" }],
		["equal_pages_up_to", { equal_pages_up_to: 0 }],
		["equal_pages_up_to", { equal_pages_up_to: 2 ** 32 }],
		["delta_encoding_order", { delta_spec: "try_consecutive" }],
		["delta_encoding_order", { delta_encoding_order: 8 }],
		["delta_encoding_order", { delta_encoding_order: 1.5 }],
		[
			"delta_encoding_order",
			{ delta_spec: "try_lookback", delta_encoding_order: 1 },
		],
		["mode_spec", { mode_spec: "constructor" }],
		["delta_spec", { delta_spec: "toString" }],
		["paging_spec", { paging_spec: "exact" }],
	] as const) {
		it(`rejects ${JSON.stringify(configuration)}`, async () => {
			let error = await int16Codec([4], configuration)
				.encode(int16Chunk([4]))
				.catch((e) => e);
			expect(error).toBeInstanceOf(InvalidMetadataError);
			expect(error.message).toContain(field);
		});
	}

	for (let configuration of [
		undefined,
		{ level: 0 },
		{ level: 12 },
		{ delta_spec: "none" },
		{ delta_spec: "try_consecutive", delta_encoding_order: 0 },
		{ delta_spec: "try_consecutive", delta_encoding_order: 7 },
		{ delta_encoding_order: 2 },
		{ delta_encoding_order: null },
		{ equal_pages_up_to: 1 },
		{ equal_pages_up_to: 2 ** 32 - 1 },
	]) {
		it(`accepts ${JSON.stringify(configuration)}`, async () => {
			let codec = int16Codec([300], configuration);
			let chunk = int16Chunk([300]);
			let decoded = await codec.decode(await codec.encode(chunk));
			expect(decoded.data).toEqual(chunk.data);
		});
	}

	it("reads an array whose options for writing are not valid", async () => {
		let bytes = await int16Codec([4]).encode(int16Chunk([4]));
		let decoded = await int16Codec([4], { level: 99 }).decode(bytes);
		expect(Array.from(decoded.data)).toEqual([0, 1, 2, 3]);
	});
});

describe("pcodec: chunk layouts", () => {
	let codec = int16Codec([2, 2]);

	it("rejects values that are not contiguous", async () => {
		await expect(
			codec.encode({
				data: new Int16Array([1, 2, 3, 4]),
				shape: [2, 2],
				stride: [3, 1],
			}),
		).rejects.toThrow(/contiguous/);
	});

	it("rejects padded data", async () => {
		await expect(
			codec.encode({
				data: new Int16Array([1, 2, 99, 3, 4]),
				shape: [2, 2],
				stride: [3, 1],
			}),
		).rejects.toThrow(/has 5 values/);
	});

	it("rejects another shape or data type", async () => {
		await expect(codec.encode(int16Chunk([4]))).rejects.toThrow(/shape/);
		await expect(
			codec.encode({
				data: new Uint16Array(4) as unknown as Int16Array<ArrayBuffer>,
				shape: [2, 2],
				stride: [2, 1],
			}),
		).rejects.toThrow(/expected the chunk's data in a Int16Array/);
	});

	it("stores values in memory order, as the transpose codec needs", async () => {
		let bytes = await codec.encode({
			data: new Int16Array([1, 3, 2, 4]),
			shape: [2, 2],
			stride: [1, 2],
		});
		expect(Array.from((await codec.decode(bytes)).data)).toEqual([1, 3, 2, 4]);
	});

	it("encodes a view into a larger buffer", async () => {
		let data = new Int16Array([9, 1, 2, 3, 4, 9]).subarray(1, 5);
		let bytes = await codec.encode({ data, shape: [2, 2], stride: [2, 1] });
		expect(Array.from((await codec.decode(bytes)).data)).toEqual([1, 2, 3, 4]);
	});

	it("ignores the stride of an axis of length 1, and takes scalar chunks", async () => {
		await int16Codec([1, 4]).encode({
			data: new Int16Array(4),
			shape: [1, 4],
			stride: [99, 1],
		});
		await int16Codec([]).encode(int16Chunk([]));
	});
});

describe("pcodec: failed allocations", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.resetModules();
	});

	it("raises, and frees nothing, when alloc returns 0", async () => {
		let bytes = await int16Codec([4]).encode(int16Chunk([4]));
		let dealloc = vi.fn();
		let decompress = vi.fn();
		let instantiate = WebAssembly.instantiate;
		vi.spyOn(WebAssembly, "instantiate").mockImplementation((async (
			module: WebAssembly.Module,
		) => {
			let { exports } = await instantiate(module, {});
			return { exports: { ...exports, alloc: () => 0, dealloc, decompress } };
		}) as unknown as typeof WebAssembly.instantiate);
		vi.resetModules(); // a new copy of the package, which loads the module again
		let fresh = await import("../src/index.js");
		let codec = new fresh.PcodecCodec({}, { dataType: "int16", shape: [4] });
		await expect(codec.decode(bytes)).rejects.toThrow(/cannot allocate/);
		expect(decompress).not.toHaveBeenCalled();
		expect(dealloc).not.toHaveBeenCalled();
	});
});
