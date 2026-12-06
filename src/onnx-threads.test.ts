import { describe, expect, it } from "vitest";

import { onnxSessionOptions } from "./onnx-threads.js";

describe("onnxSessionOptions", () => {
  it("keeps onnxruntime's default when AL_ONNX_THREADS is unset", () => {
    expect(onnxSessionOptions({})).toEqual({});
  });

  it("caps the intra-op pool at the given thread count", () => {
    expect(onnxSessionOptions({ AL_ONNX_THREADS: "3" })).toEqual({
      session_options: { intraOpNumThreads: 3, interOpNumThreads: 1 },
    });
  });

  it.each(["", "0", "-2", "1.5", "three", " "])("ignores an invalid value %j", (value) => {
    expect(onnxSessionOptions({ AL_ONNX_THREADS: value })).toEqual({});
  });
});
