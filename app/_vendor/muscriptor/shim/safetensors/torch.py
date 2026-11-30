"""StemDeck stand-in for ``safetensors.torch``: ``load_file`` only.

Written for StemDeck; no code of the safetensors package is copied. The file
is read by app/core/tensor_file.read_mapped: the header is checked strictly
(offsets in bounds, contiguous, no overlap, known dtypes, a bounded header)
before any tensor is made, and the tensors are views of a read-only map of
the file: file cache, not this process's memory, and never charged against
the commit limit, so the 5.47 GB file is this process's only once, in the
model it is loaded into. The tensors are read-only and only ever copied.

``device`` is accepted and not used: the tensors stay on the CPU, backed by
the file, and MuScriptor's own ``model.load_state_dict`` copies each one into
the model's parameters on the model's device. Moving the whole file to a GPU
first, as the real package does for ``device="cuda"``, would hold the weights
twice in GPU memory while they load.
"""

from __future__ import annotations

from pathlib import Path


def load_file(filename, device="cpu"):
    from app.core import tensor_file

    tensors, _metadata = tensor_file.read_mapped(Path(filename))
    return tensors
