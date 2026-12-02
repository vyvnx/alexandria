"""Server-side graph layout: ForceAtlas2-style forces with the repulsion
computed on a grid by FFT convolution (the FIt-SNE trick), so one iteration is
O(n + grid² log grid) instead of O(n²). Measured on 50k nodes / 260k edges:
a cold layout in ~7 s / ~100 MB, a warm incremental pass in under a second.

The api runs relayout() in a background worker whenever the graph topology
changes; the browser only draws the saved x/y."""
import numpy as np

# graphology's inferSettings for big graphs (scalingRatio 10, strong gravity
# 0.05), so the sky keeps the look the client-side fa2 gave it
_KR = 10.0
_KG = 0.05
_GRID = 256  # repulsion grid cells per side
_COLD_ITERS = 300
_WARM_ITERS = 30
_WARM_TEMP = 0.01  # warm runs: max step per iteration, as a share of the span


def relayout(store) -> int:
    """Lay out the store's graph and save the positions; returns how many
    nodes were written. Mostly-unplaced graphs are laid out from scratch;
    otherwise placed nodes stay pinned and only newcomers move, starting at
    their placed neighbours' centroid (or, unlinked, next to their most
    embedding-similar placed node), so an ingest never shifts the map.
    shortcut: pinned stars never re-settle as the graph grows; reset x/y to
    NULL for a fresh cold layout if the map ever looks stale."""
    ids, xy, src, dst = store.layout_snapshot()
    n = len(ids)
    if not n:
        return 0
    rng = np.random.default_rng()
    placed = ~np.isnan(xy[:, 0])
    if placed.sum() * 2 < n:
        start = rng.standard_normal((n, 2)) * np.sqrt(n)
        xy = _forces(start, src, dst, _COLD_ITERS, np.sqrt(n), np.ones(n, dtype=bool))
        moved = np.ones(n, dtype=bool)
    else:
        moved = ~placed
        if not moved.any():
            return 0  # a write would bump the store version and drop the /graph cache
        span = float(np.ptp(xy[placed], axis=0).max()) or 1.0
        start, near = _seed(xy, placed, src, dst, span, rng, ids, store)
        # vector-seeded nodes stay put: with no pinned neighbour to hold them,
        # repulsion alone would push them ~15% of the span away from it
        xy = _forces(start, src, dst, _WARM_ITERS, span * _WARM_TEMP, moved & ~near)
    return store.set_positions(
        {int(i): (float(p[0]), float(p[1])) for i, p in zip(ids[moved], xy[moved])})


def _seed(xy, placed, src, dst, span, rng, ids, store):
    """Unplaced nodes start at the centroid of their placed neighbours (a few
    passes, so a new source's new topics chain off it); the unlinked rest next
    to their most embedding-similar placed node, and only those without a
    vector (or before the vector index is warm) at random near the middle."""
    anchor, near = placed, np.zeros(len(xy), dtype=bool)
    xy, placed = xy.copy(), placed.copy()
    n = len(xy)
    both = np.concatenate([src, dst]), np.concatenate([dst, src])
    for _ in range(5):
        if placed.all():
            break
        ok = placed[both[1]] & ~placed[both[0]]
        k = np.bincount(both[0][ok], minlength=n)
        got = k > 0
        if not got.any():
            break
        for d in (0, 1):
            xy[got, d] = np.bincount(both[0][ok], xy[both[1][ok], d], n)[got] / k[got]
        # jitter so siblings of one hub don't stack exactly
        xy[got] += rng.standard_normal((int(got.sum()), 2)) * span * 0.005
        placed |= got
    rest = np.flatnonzero(~placed)
    # shortcut: the matmul runs under the store lock (ms for a few newcomers at
    # 50k); release it between chunks if big unplaced batches ever stall writes
    with store.lock:
        mat = store._mat  # read-only: the warm in-memory vector index
        if rest.size and mat is not None and mat.n:
            m, mids = mat.m[:mat.n], mat.ids[:mat.n]
            k = np.minimum(np.searchsorted(ids, mids), n - 1)
            # matrix rows that are pinned nodes of this snapshot
            ok = (ids[k] == mids) & anchor[k]
            q = np.array([i for i in rest if int(ids[i]) in mat.pos], dtype=np.int64)
            for lo in range(0, len(q) if ok.any() else 0, 256):
                qq = q[lo:lo + 256]
                # m is int8: upcast in row chunks (int8 @ int8 overflows); query norm doesn't change argmax
                qv = m[[mat.pos[int(ids[i])] for i in qq]].astype(np.float32)
                scores = np.concatenate([m[j:j + 4096].astype(np.float32) @ qv.T
                                         for j in range(0, mat.n, 4096)]).T * mat.inv[:mat.n]
                scores[:, ~ok] = -np.inf
                xy[qq] = xy[k[scores.argmax(axis=1)]]
                xy[qq] += rng.standard_normal((len(qq), 2)) * span * 0.005
                placed[qq] = near[qq] = True
    rest = ~placed
    xy[rest] = (np.nanmean(xy[placed], axis=0)
                + rng.standard_normal((int(rest.sum()), 2)) * span * 0.05)
    return xy, near


def _forces(xy, src, dst, iters, temp0, free):
    """fa2 forces with a linearly cooling step cap: repulsion kr·m_i·m_j/d
    (m = degree + 1) from the grid field, linear attraction along edges,
    strong gravity toward the origin. Only `free` nodes move."""
    n = len(xy)
    mass = (np.bincount(src, minlength=n) + np.bincount(dst, minlength=n) + 1).astype(np.float64)
    # kernel on a zero-padded 2G grid (no wraparound): offset -> (dx, dy)/r²
    o = np.fft.fftfreq(2 * _GRID, 1 / (2 * _GRID))
    dx, dy = np.meshgrid(o, o, indexing="ij")
    r2 = dx * dx + dy * dy
    r2[0, 0] = 1  # no self-force: dx = dy = 0 there
    kx, ky = np.fft.rfft2(dx / r2), np.fft.rfft2(dy / r2)
    for it in range(iters):
        # outliers don't stretch the grid: they feel the edge cells instead
        lo, hi = np.quantile(xy, [0.005, 0.995], axis=0)
        cell = max(float((hi - lo).max()), 1e-9) / (_GRID - 1)
        g = np.clip((xy - lo) / cell, 0, _GRID - 1.001)
        i0 = g.astype(np.int64)
        f = g - i0
        # cloud-in-cell: each node splits its mass over the 4 nearest cells
        corners = [(i0[:, 0] + a, i0[:, 1] + b, (f[:, 0] if a else 1 - f[:, 0]) * (f[:, 1] if b else 1 - f[:, 1]))
                   for a in (0, 1) for b in (0, 1)]
        rho = np.zeros((2 * _GRID, 2 * _GRID))
        for ix, iy, w in corners:
            rho[:_GRID, :_GRID] += np.bincount(ix * _GRID + iy, mass * w, _GRID * _GRID).reshape(_GRID, _GRID)
        spec = np.fft.rfft2(rho)
        fx = np.fft.irfft2(spec * kx, rho.shape)
        fy = np.fft.irfft2(spec * ky, rho.shape)
        force = np.zeros_like(xy)
        for ix, iy, w in corners:
            force[:, 0] += fx[ix, iy] * w
            force[:, 1] += fy[ix, iy] * w
        force *= (_KR * mass / cell)[:, None]  # field is per grid cell; 1/d in world units
        d = xy[dst] - xy[src]
        for k in (0, 1):
            force[:, k] += np.bincount(src, d[:, k], n) - np.bincount(dst, d[:, k], n)
        force -= _KG * mass[:, None] * xy
        step = force / mass[:, None]
        length = np.linalg.norm(step, axis=1, keepdims=True)
        temp = temp0 * (1 - it / iters) + 1e-3 * temp0
        xy[free] += (step * np.minimum(1, temp / np.maximum(length, 1e-12)))[free]
    return xy
