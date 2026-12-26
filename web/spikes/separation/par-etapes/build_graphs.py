"""BS-RoFormer SW in stages: the network cut into small ONNX graphs WITHOUT any weight.

The network is a band split, 12 pairs of blocks (along time, then along the bands) and one mask
estimator per instrument. Run whole, ONNX Runtime needs about 4 GB; run piece by piece, 0.45 to 0.8 GB,
with the same output (-109 dB). The 12 pairs have the same architecture, so one graph per kind is enough: each
graph names its weights w0, w1..., and the manifest says which slices of the author's file they are,
block by block. The app never ships the weights: it reads those slices from the file the user downloaded.

  python3 build_graphs.py bs_roformer_sw_6stem_fp16.onnx <output folder>
"""
import hashlib, json, os, sys
import numpy as np
import onnx
from onnx import TensorProto as T, helper as h, numpy_helper as nh

src, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
raw = open(src, 'rb').read()
m = onnx.load_from_string(raw)
g = m.graph
prod = {o: k for k, n in enumerate(g.node) for o in n.output}
init = {i.name: i for i in g.initializer}
L, B, D = 345, 62, 256  # frames, bands, width


def file_offsets():
    """Where the bytes of each initializer are in the author's file: the records are stored in order, raw_data as is."""
    at, pos = {}, 0
    for t in g.initializer:
        assert len(t.raw_data) > 0, f'{t.name}: not raw'
        record = t.SerializeToString()
        pos = raw.find(record, pos)
        inner = record.rfind(t.raw_data)
        assert pos >= 0 and inner >= 0, t.name
        at[t.name] = pos + inner
        pos += len(record)
    return at


OFFSETS = file_offsets()


def sub(ins, outs):
    keep, stack, seen, weights = set(), list(outs), set(), []
    while stack:
        t = stack.pop()
        if t in seen or t in ins or t == '':
            continue
        seen.add(t)
        if t in init:
            continue
        keep.add(prod[t])
        stack += list(g.node[prod[t]].input)
    nodes = [onnx.NodeProto.FromString(g.node[k].SerializeToString()) for k in sorted(keep)]
    for n in nodes:
        for i in n.input:
            if i in init and i not in weights:
                weights.append(i)
    return nodes, weights


def free_batch(nodes, batch):
    """The block runs on any number of rows: the reshapes' leading `batch` becomes -1."""
    changed = 0
    consts = {n.output[0]: n for n in nodes if n.op_type == 'Constant'}
    for n in nodes:
        if n.op_type != 'Reshape' or n.input[1] not in consts:
            continue
        c = consts[n.input[1]]
        v = nh.to_array(c.attribute[0].t).copy()
        if v.size >= 3 and v[0] == batch:
            v[0] = -1
            c.attribute[0].t.CopyFrom(nh.from_array(v, c.attribute[0].t.name))
            changed += 1
    assert changed >= 6, changed


def save(name, ins, outs, batch=None):
    """ins, outs: [(inner name, given name, shape)]"""
    nodes, weights = sub({a for a, _, _ in ins}, [a for a, _, _ in outs])
    if batch:
        free_batch(nodes, batch)
    # The same order whatever the block (the first one meets its weights in another order): by type, size, then use.
    weights.sort(key=lambda w: (-init[w].data_type, -int(np.prod(init[w].dims)), list(init[w].dims)))
    names = {a: b for a, b, _ in ins + outs} | {w: f'w{k}' for k, w in enumerate(weights)}
    k = 0
    for n in nodes:  # short names: the same graph for every block
        for o in n.output:
            if o and o not in names:
                names[o] = f't{k}'
                k += 1
    for j, n in enumerate(nodes):
        n.name = f'n{j}'
        for a in (n.input, n.output):
            for i, x in enumerate(a):
                a[i] = names.get(x, x)
    ws, slices = [], []
    for w in weights:
        t = onnx.TensorProto(name=names[w], data_type=init[w].data_type, dims=init[w].dims, data_location=T.EXTERNAL)
        for key, val in (('location', names[w]), ('offset', '0'), ('length', str(len(init[w].raw_data)))):
            e = t.external_data.add()
            e.key, e.value = key, val
        ws.append(t)
        at = OFFSETS[w]
        assert raw[at:at + len(init[w].raw_data)] == init[w].raw_data, w
        slices.append([at, at + len(init[w].raw_data)])
    vi = lambda l: [h.make_tensor_value_info(b, T.FLOAT, s) for _, b, s in l]
    gg = h.make_graph(nodes, name, vi(ins), vi(outs), ws)
    mm = h.make_model(gg, opset_imports=m.opset_import)
    mm.ir_version = m.ir_version
    data = mm.SerializeToString()
    # No weight may stay in the graph: only shapes, indices and small constants.
    consts = [nh.to_array(n.attribute[0].t) for n in nodes if n.op_type == 'Constant']
    plain = lambda a: a.size <= 1 or (a.reshape(-1) == np.arange(a.size)).all() or set(a.reshape(-1).tolist()) <= {0.0, 1.0}
    big = [a.shape for a in consts if a.dtype.kind == 'f' and not plain(a)]
    assert not big, (name, big[:5])
    return data, slices, names, [(init[w].data_type, list(init[w].dims)) for w in weights]


SPEC = [('spec_real', 'spec_real', [1, 2, 1025, L]), ('spec_imag', 'spec_imag', [1, 2, 1025, L])]
time_in = lambda k: f'/Concat_{1 + 2 * k}_output_0'
band_in = lambda k: f'/Concat_{2 + 2 * k}_output_0'
end = lambda k, j: f'/layers.{k}.{j}/Add_1_output_0'
NORM = '/final_norm/Mul_1_output_0'
MASK = [f'/mask_estimators.{k}/Concat_output_0' for k in range(6)]

graphs = {
    'split': [save('split', SPEC, [(time_in(0), 'y', [B, L, D])])],
    'time': [save('time', [(time_in(k), 'x', ['n', L, D])], [(end(k, 0), 'y', ['n', L, D])], B) for k in range(12)],
    'band': [save('band', [(band_in(k), 'x', ['n', B, D])], [(end(k, 1), 'y', ['n', B, D])], L) for k in range(12)],
    'norm': [save('norm', [(end(11, 1), 'x', [L, B, D])], [(NORM, 'y', [1, L, B, D])])],
    'mask': [save('mask', [(NORM, 'x', [1, L, B, D])], [(MASK[k], 'y', [1, L, 4100])]) for k in range(6)],
    'join': [save('join', [(MASK[k], f'm{k}', [1, L, 4100]) for k in range(6)] + SPEC,
                  [('out_spec_real', 'out_spec_real', [1, 6, 2, 1025, L]), ('out_spec_imag', 'out_spec_imag', [1, 6, 2, 1025, L])])],
}
manifest = {
    'tool': 'bs-roformer-sw',
    'file': {'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()},
    'frames': L, 'bands': B, 'width': D, 'graphs': {},
}
for name, runs in graphs.items():
    data = runs[-1][0]  # the first block's nodes come in another order: the last one's graph serves them all
    assert all(r[3] == runs[-1][3] for r in runs), f'{name}: the blocks differ'
    fn = f'bsr-{name}.onnx'
    open(f'{out}/{fn}', 'wb').write(data)
    manifest['graphs'][name] = {'graph': fn, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), 'runs': [r[1] for r in runs]}
    print(name, len(runs), 'runs', len(data), 'bytes', len(runs[0][1]), 'weights', sum(b - a for r in runs for a, b in r[1]))
json.dump(manifest, open(f'{out}/bsr-manifest.json', 'w'), separators=(',', ':'))
print('manifest', os.path.getsize(f'{out}/bsr-manifest.json'))
