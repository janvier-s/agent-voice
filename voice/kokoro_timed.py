"""Write a copy of the Kokoro model that also outputs each token's duration, for word timing.

Usage (with the Kokoro virtualenv's Python, which has `onnx`): kokoro_timed.py <model.onnx> <out.onnx>

The released kokoro-v1.0 models output only audio. The predicted duration of every token is
still computed inside them (round, clip, cast to int64, just before the frames are expanded);
this exposes that tensor as a `duration` output, which kokoro-onnx's `create_timed` reads.
"""
import os
import sys

import onnx
from onnx import TensorProto, helper

DURATION = "/encoder/Cast_output_0"


def main():
    source, target = sys.argv[1:]
    model = onnx.load(source)
    graph = model.graph
    if any(o.name == "duration" for o in graph.output):
        raise SystemExit("The model already reports durations")
    cast = next((n for n in graph.node if DURATION in n.output), None)
    rounded = cast and any(n.op_type == "Clip" and n.output[0] in cast.input for n in graph.node)
    if cast is None or cast.op_type != "Cast" or not rounded:
        raise SystemExit("This Kokoro model has an unknown layout; word timing is not available")
    graph.node.append(helper.make_node("Identity", [DURATION], ["duration"], name="agentvoice_duration"))
    graph.output.append(helper.make_tensor_value_info("duration", TensorProto.INT64, None))
    partial = target + ".partial"
    onnx.save(model, partial)
    try:
        # The output's shape is dynamic, which onnx.checker rejects; loading it is the real test.
        import onnxruntime
        outputs = [o.name for o in onnxruntime.InferenceSession(partial).get_outputs()]
        if outputs[:2] != ["audio", "duration"]:
            raise SystemExit(f"Unexpected outputs {outputs}")
    except BaseException:
        os.unlink(partial)
        raise
    os.replace(partial, target)


if __name__ == "__main__":
    main()
