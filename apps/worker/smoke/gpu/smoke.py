"""Write a value to GPU memory, copy it back and include it in the job output."""
import ctypes as c
import json
import os
from pathlib import Path

cuda = c.CDLL("libcuda.so.1")


def check(code):
    if code:
        raise RuntimeError(f"CUDA driver returned {code}")


check(cuda.cuInit(0))
device = c.c_int()
check(cuda.cuDeviceGet(c.byref(device), 0))
context = c.c_void_p()
check(cuda.cuCtxCreate_v2(c.byref(context), 0, device))
address = c.c_uint64()
check(cuda.cuMemAlloc_v2(c.byref(address), c.c_size_t(4)))
check(cuda.cuMemsetD32_v2(address, c.c_uint(42), c.c_size_t(1)))
answer = c.c_uint()
check(cuda.cuMemcpyDtoH_v2(c.byref(answer), address, c.c_size_t(4)))
check(cuda.cuMemFree_v2(address))
check(cuda.cuCtxDestroy_v2(context))
assert answer.value == 42
name = c.create_string_buffer(128)
check(cuda.cuDeviceGetName(name, 128, device))
print(f"CUDA verification: {name.value.decode()} returned {answer.value}", flush=True)
Path("/output/result.json").write_text(json.dumps({"gpu": name.value.decode(),
    "gpuValue": answer.value, "input": json.loads(os.environ["SCOPE_JOB_INPUT"])}))
