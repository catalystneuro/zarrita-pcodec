import type { Chunk, DataType } from "zarrita";
import { InvalidMetadataError } from "zarrita";

/**
 * Data types pcodec can encode, with the code the WebAssembly module uses for each.
 */
const DTYPE_CODES = {
	uint8: 0,
	int8: 1,
	uint16: 2,
	int16: 3,
	uint32: 4,
	int32: 5,
	uint64: 6,
	int64: 7,
	float16: 8,
	float32: 9,
	float64: 10,
} as const;

type PcodecDataType = keyof typeof DTYPE_CODES;

type NumericArray = ArrayBufferView & ArrayLike<number | bigint>;

type NumericArrayConstructor = {
	readonly BYTES_PER_ELEMENT: number;
	new (
		buffer: ArrayBufferLike,
		byteOffset: number,
		length: number,
	): NumericArray;
};

function getConstructor(dataType: PcodecDataType): NumericArrayConstructor {
	let constructors: Record<
		PcodecDataType,
		NumericArrayConstructor | undefined
	> = {
		uint8: Uint8Array,
		int8: Int8Array,
		uint16: Uint16Array,
		int16: Int16Array,
		uint32: Uint32Array,
		int32: Int32Array,
		uint64: BigUint64Array,
		int64: BigInt64Array,
		// missing in older runtimes (Node before 24)
		float16: (globalThis as { Float16Array?: NumericArrayConstructor })
			.Float16Array,
		float32: Float32Array,
		float64: Float64Array,
	};
	let ctr = constructors[dataType];
	if (!ctr) {
		throw new InvalidMetadataError(
			`pcodec: this runtime has no typed array for data type "${dataType}"`,
		);
	}
	return ctr;
}

/** Strides of a C-ordered array. */
function getStrides(shape: readonly number[]): number[] {
	let stride = new Array<number>(shape.length);
	let step = 1;
	for (let i = shape.length - 1; i >= 0; i--) {
		stride[i] = step;
		step *= shape[i];
	}
	return stride;
}

const DELTA_CODES = {
	auto: 0,
	no_op: 1,
	none: 1, // deprecated alias of "no_op" in numcodecs
	try_consecutive: 2,
	try_lookback: 3,
} as const;

const MODE_CODES = { auto: 0, classic: 1 } as const;

/** The configuration numcodecs.PCodec writes (all optional; only `encode` reads them). */
export type PcodecConfig = {
	level?: number;
	mode_spec?: keyof typeof MODE_CODES;
	delta_spec?: keyof typeof DELTA_CODES;
	paging_spec?: "equal_pages_up_to";
	delta_encoding_order?: number | null;
	equal_pages_up_to?: number;
};

const DEFAULT_LEVEL = 8;
const DEFAULT_MAX_PAGE_N = 262144;
const MAX_LEVEL = 12;
const MAX_DELTA_ORDER = 7;
const MAX_U32 = 2 ** 32 - 1;

/** The most bytes one WebAssembly allocation can hold (`isize::MAX` in 32-bit Rust). */
const MAX_WASM_BYTES = 2 ** 31 - 1;

function checkInteger(
	field: string,
	value: unknown,
	min: number,
	max: number,
): number {
	if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) {
		throw new InvalidMetadataError(
			`pcodec: ${field} must be an integer from ${min} to ${max}, got ${JSON.stringify(value)}`,
		);
	}
	return value as number;
}

function checkOption<T>(
	field: string,
	value: unknown,
	options: Record<string, T>,
): T {
	// own properties only: "constructor" is not an option
	if (typeof value !== "string" || !Object.keys(options).includes(value)) {
		throw new InvalidMetadataError(
			`pcodec: unsupported ${field} ${JSON.stringify(value)} (supported: ${Object.keys(options).join(", ")})`,
		);
	}
	return options[value];
}

/**
 * Checks the options for writing and translates them for the WebAssembly module. The rules are
 * those of numcodecs.PCodec, so zarr-python can write to the arrays this codec wrote (except
 * 8-bit ones, which numcodecs does not compress).
 */
function getWriteOptions(config: PcodecConfig) {
	let level = checkInteger(
		"level",
		config.level ?? DEFAULT_LEVEL,
		0,
		MAX_LEVEL,
	);
	let mode = checkOption("mode_spec", config.mode_spec ?? "auto", MODE_CODES);
	let delta = checkOption(
		"delta_spec",
		config.delta_spec ?? "auto",
		DELTA_CODES,
	);
	checkOption("paging_spec", config.paging_spec ?? "equal_pages_up_to", {
		equal_pages_up_to: true,
	});
	let maxPageN = checkInteger(
		"equal_pages_up_to",
		config.equal_pages_up_to ?? DEFAULT_MAX_PAGE_N,
		1,
		MAX_U32,
	);
	let order = config.delta_encoding_order ?? null;
	if (order === null) {
		if (delta === DELTA_CODES.try_consecutive) {
			throw new InvalidMetadataError(
				"pcodec: delta_spec 'try_consecutive' needs a delta_encoding_order",
			);
		}
		return { level, mode, delta, deltaOrder: 0, maxPageN };
	}
	let deltaOrder = checkInteger(
		"delta_encoding_order",
		order,
		0,
		MAX_DELTA_ORDER,
	);
	// numcodecs: an explicit order with delta_spec "auto" means try_consecutive (backwards compatibility)
	if (delta !== DELTA_CODES.auto && delta !== DELTA_CODES.try_consecutive) {
		throw new InvalidMetadataError(
			"pcodec: delta_encoding_order can only be set for delta_spec 'try_consecutive'",
		);
	}
	return {
		level,
		mode,
		delta: DELTA_CODES.try_consecutive,
		deltaOrder,
		maxPageN,
	};
}

/** Whether the strides describe values packed without gaps, in any order of the axes. */
function isPacked(shape: readonly number[], stride: readonly number[]) {
	let axes = shape
		.map((size, i) => ({ size, stride: stride[i] }))
		.filter(({ size }) => size !== 1)
		.sort((a, b) => a.stride - b.stride);
	let step = 1;
	for (let axis of axes) {
		if (axis.stride !== step) return false;
		step *= axis.size;
	}
	return true;
}

type PcodecExports = {
	memory: WebAssembly.Memory;
	alloc(len: number): number;
	dealloc(ptr: number, len: number): void;
	decompress(dtype: number, ptr: number, len: number, n: number): number;
	compress(
		dtype: number,
		level: number,
		delta: number,
		deltaOrder: number,
		mode: number,
		maxPageN: number,
		ptr: number,
		len: number,
	): number;
	result_ptr(): number;
	result_len(): number;
	free_result(): void;
};

let instance: Promise<PcodecExports> | undefined;

function decodeBase64(b64: string): Uint8Array {
	let binary = atob(b64);
	let bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

/** Instantiates the embedded WebAssembly module once, on first use. */
function getInstance(): Promise<PcodecExports> {
	if (!instance) {
		instance = import("./pcodec-wasm.js").then(async ({ wasmBase64 }) => {
			let module = await WebAssembly.compile(
				decodeBase64(wasmBase64) as Uint8Array<ArrayBuffer>,
			);
			let instance = await WebAssembly.instantiate(module, {});
			return instance.exports as unknown as PcodecExports;
		});
		// a failed load (for example, a dropped connection) is retried on the next chunk
		instance.catch(() => {
			instance = undefined;
		});
	}
	return instance;
}

/**
 * Runs one call of the module: copies `input` in, calls `fn`, copies the result out.
 * Synchronous between the copy in and the copy out, so concurrent chunk decodes never interleave.
 */
function call(
	wasm: PcodecExports,
	input: Uint8Array,
	fn: (ptr: number, len: number) => number,
): Uint8Array {
	// `>>> 0`: WebAssembly returns signed integers, and addresses can be above 2 GiB
	let ptr =
		input.byteLength <= MAX_WASM_BYTES ? wasm.alloc(input.byteLength) >>> 0 : 0;
	if (ptr === 0) {
		throw new Error(
			`pcodec: cannot allocate ${input.byteLength} bytes of WebAssembly memory`,
		);
	}
	try {
		new Uint8Array(wasm.memory.buffer, ptr, input.byteLength).set(input);
		let status = fn(ptr, input.byteLength);
		// read only after the call: the module's memory may have grown
		let result = new Uint8Array(
			wasm.memory.buffer,
			wasm.result_ptr() >>> 0,
			wasm.result_len() >>> 0,
		).slice();
		if (status !== 0) {
			throw new Error(new TextDecoder().decode(result));
		}
		return result;
	} finally {
		wasm.dealloc(ptr, input.byteLength);
		wasm.free_result();
	}
}

/**
 * pcodec (pco): lossless compression of numerical sequences.
 *
 * Reads and writes chunks in pcodec's standalone format, as written by
 * `numcodecs.PCodec` (Zarr v3 codec name `numcodecs.pcodec`, Zarr v2 id `pcodec`). The
 * codec runs pcodec's Rust implementation (pco 1.1.0, the library behind Python's `pcodec`
 * 1.1.0), compiled to WebAssembly and loaded the first time a pcodec chunk is read.
 *
 * pcodec compresses each chunk as one flat sequence in C order. To make the sequence run
 * along time for (time, channel) data, writers put a `transpose` codec in front of it.
 *
 * @see {@link https://github.com/mwlon/pcodec}
 */
export class PcodecCodec<D extends DataType> {
	readonly kind = "array_to_bytes";
	#dtypeCode: number;
	#TypedArray: NumericArrayConstructor;
	#shape: number[];
	#size: number;
	#config: PcodecConfig;

	constructor(
		configuration: PcodecConfig | undefined,
		meta: { dataType: D; shape: number[] },
	) {
		if (!Object.keys(DTYPE_CODES).includes(meta.dataType)) {
			throw new InvalidMetadataError(
				`pcodec does not support data type "${meta.dataType}" (supported: ${Object.keys(DTYPE_CODES).join(", ")})`,
			);
		}
		this.#dtypeCode = DTYPE_CODES[meta.dataType as PcodecDataType];
		this.#TypedArray = getConstructor(meta.dataType as PcodecDataType);
		// a copy: zarrita passes the array's own chunk shape
		this.#shape = [...meta.shape];
		this.#size = meta.shape.reduce((a, b) => a * b, 1);
		// checked in `encode`: reading does not need the options
		this.#config = { ...configuration };
	}

	// `unknown` is the configuration type zarrita's registry passes
	static fromConfig<D extends DataType>(
		configuration: unknown,
		meta: { dataType: D; shape: number[] },
	): PcodecCodec<D> {
		return new PcodecCodec(configuration as PcodecConfig | undefined, meta);
	}

	async decode(bytes: Uint8Array): Promise<Chunk<D>> {
		let n = this.#size;
		if (n * this.#TypedArray.BYTES_PER_ELEMENT > MAX_WASM_BYTES) {
			throw new Error(
				`pcodec: a chunk of ${n} values is too large for WebAssembly memory`,
			);
		}
		let wasm = await getInstance();
		let out = call(wasm, bytes, (ptr, len) =>
			wasm.decompress(this.#dtypeCode, ptr, len, n),
		);
		// new arrays for every chunk, so a caller that edits them does not change later reads
		return {
			data: new this.#TypedArray(
				out.buffer,
				out.byteOffset,
				n,
			) as unknown as Chunk<D>["data"],
			shape: [...this.#shape],
			stride: getStrides(this.#shape),
		};
	}

	/**
	 * Compresses the values in the order they have in memory. The format does not record that
	 * order, and `decode` returns C order, so a chunk in another order needs a `transpose` codec
	 * in front of this one.
	 */
	async encode(chunk: Chunk<D>): Promise<Uint8Array> {
		let options = getWriteOptions(this.#config);
		let input = this.#getInput(chunk);
		let wasm = await getInstance();
		return call(wasm, input, (ptr, len) =>
			wasm.compress(
				this.#dtypeCode,
				options.level,
				options.delta,
				options.deltaOrder,
				options.mode,
				options.maxPageN,
				ptr,
				len,
			),
		);
	}

	/** The bytes of a chunk, after checking that they are the values of one whole chunk. */
	#getInput({ data, shape, stride }: Chunk<D>): Uint8Array {
		let values = data as unknown as NumericArray;
		// the tag, not `instanceof`, so arrays from another realm (an iframe, a vm) are accepted
		let type = Object.prototype.toString.call(values).slice(8, -1);
		if (type !== this.#TypedArray.name) {
			throw new Error(
				`pcodec: expected the chunk's data in a ${this.#TypedArray.name}, got ${type}`,
			);
		}
		if (
			shape.length !== this.#shape.length ||
			shape.some((size, i) => size !== this.#shape[i])
		) {
			throw new Error(
				`pcodec: expected a chunk of shape [${this.#shape}], got [${shape}]`,
			);
		}
		if (values.length !== this.#size) {
			throw new Error(
				`pcodec: the chunk has ${values.length} values, its shape [${shape}] needs ${this.#size}`,
			);
		}
		if (
			stride.length !== shape.length ||
			(this.#size > 0 && !isPacked(shape, stride))
		) {
			throw new Error(
				`pcodec: the chunk's values must be contiguous, got shape [${shape}] with stride [${stride}]`,
			);
		}
		return new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
	}
}
