"""Poseidon2 over BN254, width 4 (the permutation of Noir's standard library), and the sponge of spec 12."""

P = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001
FULL, PARTIAL, WIDTH = 8, 56, 4
DIAGONAL = (0x10dc6e9c006ea38b04b1e03b4bd9490c0d03f98929ca1d7fb56821fd19d3b6e7,
            0x0c28145b6a44df3e0149b3d0a30b3bb599df9756d4dd9b84a86b38cfb45a740b,
            0x00544b8338791518b2c7645a50392798b21f75bb60e3596170067d00141cac15,
            0x222c01175718386f2e2e82eb122789e352e105a3b8fa852613bc534433ee428b)


def _round_constants():
    """The Grain LFSR of the Poseidon paper: field 1, S-box 0, 254 bits, width 4, 8 full and 56 partial rounds."""
    bits = [int(b) for b in f"{1:02b}{0:04b}{254:012b}{WIDTH:012b}{FULL:010b}{PARTIAL:010b}" + "1" * 30]

    def step():
        bit = bits[62] ^ bits[51] ^ bits[38] ^ bits[23] ^ bits[13] ^ bits[0]
        bits.append(bit)
        del bits[0]
        return bit

    def useful():
        while not step():  # a pair (0, x) is thrown away, of (1, x) x is taken
            step()
        return step()

    for _ in range(160):
        step()
    out = []
    while len(out) < FULL * WIDTH + PARTIAL:
        value = 0
        for _ in range(254):
            value = value << 1 | useful()
        if value < P:
            out.append(value)
    return out


_C = _round_constants()
_ROUNDS = [_C[4 * i:4 * i + 4] for i in range(4)] + _C[16:16 + PARTIAL] + \
          [_C[16 + PARTIAL + 4 * i:20 + PARTIAL + 4 * i] for i in range(4)]


def _external(s):
    a, b, c, d = s
    t0, t1 = a + b, c + d
    t2, t3 = 2 * b + t1, 2 * d + t0
    t4, t5 = 4 * t1 + t3, 4 * t0 + t2
    return [(t3 + t5) % P, t5 % P, (t2 + t4) % P, t4 % P]


def permute(state):
    s = _external(state)
    for c in _ROUNDS:
        if isinstance(c, list):
            s = _external([pow(x + k, 5, P) for x, k in zip(s, c)])
        else:
            s[0] = pow(s[0] + c, 5, P)
            total = sum(s)
            s = [(x * d + total) % P for x, d in zip(s, DIAGONAL)]
    return s


def hash_fields(xs, tag):
    s = [0, 0, 0, tag]
    for j, x in enumerate(xs):
        s[j % 3] = (s[j % 3] + x) % P
        if j % 3 == 2 or j == len(xs) - 1:
            s = permute(s)
    return s[0]
