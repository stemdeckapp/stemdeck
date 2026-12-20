"""DeFormer, as StemDeck vendors it (../../NOTICE says what is here and why).

Written for StemDeck in place of the upstream package's __init__.py, which
imported torch, flipped cuDNN from an environment variable and pulled in the
audio file helpers StemDeck does not ship. Importing this package does
nothing: the separation worker imports deformer.inference when it runs a
DeFormer pass, and nothing else ever imports it.
"""
