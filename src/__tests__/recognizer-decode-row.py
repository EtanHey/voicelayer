"""The worker's own memory numbers: read from the right fields, and readable without root. No MLX, no model."""
import ctypes
import importlib.util
import json
from pathlib import Path
import sys

spec = importlib.util.spec_from_file_location("worker", Path(__file__).resolve().parent.parent / "parakeet-worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def fields(kind, names):
    return [(name, kind) for name in names.split()]


class TaskVMInfo(ctypes.Structure):
    """struct task_vm_info, copied in order from Apple's mach/task_info.h."""
    _pack_ = 4
    _layout_ = "ms"  # Named since Python 3.14, which warns without it; older versions ignore it.
    _fields_ = (fields(ctypes.c_uint64, "virtual_size") + fields(ctypes.c_int32, "region_count page_size")
                + fields(ctypes.c_uint64, """resident_size resident_size_peak device device_peak internal internal_peak
                    external external_peak reusable reusable_peak purgeable_volatile_pmap purgeable_volatile_resident
                    purgeable_volatile_virtual compressed compressed_peak compressed_lifetime phys_footprint
                    min_address max_address""")
                + fields(ctypes.c_int64, """ledger_phys_footprint_peak ledger_purgeable_nonvolatile
                    ledger_purgeable_novolatile_compressed ledger_purgeable_volatile ledger_purgeable_volatile_compressed
                    ledger_tag_network_nonvolatile ledger_tag_network_nonvolatile_compressed
                    ledger_tag_network_volatile ledger_tag_network_volatile_compressed
                    ledger_tag_media_footprint ledger_tag_media_footprint_compressed
                    ledger_tag_media_nofootprint ledger_tag_media_nofootprint_compressed
                    ledger_tag_graphics_footprint ledger_tag_graphics_footprint_compressed
                    ledger_tag_graphics_nofootprint ledger_tag_graphics_nofootprint_compressed
                    ledger_tag_neural_footprint ledger_tag_neural_footprint_compressed
                    ledger_tag_neural_nofootprint ledger_tag_neural_nofootprint_compressed""")
                + fields(ctypes.c_uint64, "limit_bytes_remaining") + fields(ctypes.c_int32, "decompressions")
                + fields(ctypes.c_int64, "ledger_swapins ledger_tag_neural_nofootprint_total ledger_tag_neural_nofootprint_peak"))


class Kernel:
    """Answers task_info with a different number in every field: its place in the struct, in MB (page_size: 1 MB)."""
    def __init__(self, _):
        pass

    @staticmethod
    def task_info(_task, _flavor, out, _words):
        info = TaskVMInfo(**{name: i if kind is ctypes.c_int32 else i << 20 for i, (name, kind) in enumerate(TaskVMInfo._fields_)})
        info.page_size = 1 << 20
        ctypes.memmove(out, ctypes.byref(info), ctypes.sizeof(info))
        return 0


real = worker.memory_counts()


class FakeCtypes:
    """The worker's ctypes, with only the kernel call replaced."""
    CDLL = Kernel
    create_string_buffer, byref = ctypes.create_string_buffer, ctypes.byref

    class c_uint(ctypes.c_uint):
        @classmethod
        def in_dll(cls, *_):
            return cls(0)


worker.ctypes = FakeCtypes
names = [name for name, _ in TaskVMInfo._fields_]
print(json.dumps({"real": real, "words": ctypes.sizeof(TaskVMInfo) // 4,
                  "read": [names[value >> 20] for value in worker.memory_counts()],
                  "cost": worker.memory_cost((3 << 20, 10 << 20, 1 << 20), (1 << 20, 510 << 20, 201 << 20)), "unknown": worker.memory_cost(None, real)}))
