"""Verification of SLH-DSA-SHA2-256f (FIPS 205, pure mode, empty context): the third signature of root key sets."""
import hashlib
import struct

N, H_TREE, LAYERS, A, K, WOTS = 32, 4, 17, 9, 35, 67
WOTS_HASH, WOTS_PK, TREE, FORS_TREE, FORS_ROOTS = range(5)


def _digits(data, bits, count):
    value, size = int.from_bytes(data), len(data) * 8
    return [(value >> (size - bits * (i + 1))) & ((1 << bits) - 1) for i in range(count)]


def verify(pk: bytes, message: bytes, sig: bytes) -> bool:
    if len(pk) != 64 or len(sig) != 49856:
        return False
    seed, root = pk[:N], pk[N:]
    small, big = hashlib.sha256(seed + bytes(32)), hashlib.sha512(seed + bytes(96))

    def hashed(base, address, data):
        layer, tree, kind, a, b, c = address
        h = base.copy()
        h.update(struct.pack(">BQBIII", layer, tree, kind, a, b, c) + data)
        return h.digest()[:N]

    def climb(node, index, path, layer, tree, kind, keypair, offset=0):
        for level in range(len(path) // N):
            other = path[level * N:(level + 1) * N]
            pair = other + node if (index >> level) & 1 else node + other
            node = hashed(big, (layer, tree, kind, keypair, level + 1, (index + offset) >> (level + 1)), pair)
        return node

    r, message = sig[:N], b"\0\0" + message
    inner = r + seed + hashlib.sha512(r + seed + root + message).digest()
    digest = hashlib.sha512(inner + bytes(4)).digest()[:49]
    tree, leaf = int.from_bytes(digest[40:48]), digest[48] & 15

    position, roots = N, b""
    for i, index in enumerate(_digits(digest[:40], A, K)):
        offset = i << A
        node = hashed(small, (0, tree, FORS_TREE, leaf, 0, offset + index), sig[position:position + N])
        roots += climb(node, index, sig[position + N:position + N * (A + 1)], 0, tree, FORS_TREE, leaf, offset)
        position += N * (A + 1)
    node = hashed(big, (0, tree, FORS_ROOTS, leaf, 0, 0), roots)

    for layer in range(LAYERS):
        digits = _digits(node, 4, 64)
        digits += _digits(struct.pack(">H", sum(15 - d for d in digits) << 4), 4, 3)
        ends = b""
        for i, digit in enumerate(digits):
            value = sig[position:position + N]
            position += N
            for step in range(digit, 15):
                value = hashed(small, (layer, tree, WOTS_HASH, leaf, i, step), value)
            ends += value
        node = hashed(big, (layer, tree, WOTS_PK, leaf, 0, 0), ends)
        node = climb(node, leaf, sig[position:position + N * H_TREE], layer, tree, TREE, 0)
        position += N * H_TREE
        tree, leaf = tree >> H_TREE, tree & 15
    return node == root
