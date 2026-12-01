"""StemDeck stand-in for the safetensors package (not in uv.lock).

MuScriptor imports one function from it, ``safetensors.torch.load_file``.
The stand-in in ``torch.py`` reads the file with StemDeck's own reader,
app/core/tensor_file.py, which validates the header strictly and maps the
tensor bytes from the file instead of reading them into memory.
"""
