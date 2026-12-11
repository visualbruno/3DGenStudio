"""Command-line interface for AutoUV.

Examples
--------
    # Unwrap a mesh, write a UV'd GLB next to it and a layout preview PNG
    python -m autouv unwrap Cave_10K.glb -o Cave_uv.glb --preview layout.png

    # Faster, coarser result (skip the validated-merge refinement)
    python -m autouv unwrap model.glb -o out.glb --no-refine

    # Tune island size / distortion trade-off
    python -m autouv unwrap model.glb -o out.glb --cone 60 --island-faces 120
"""
from __future__ import annotations

import argparse
import json
import sys
import time

from . import load, save_glb, render_uv, __version__
from .unwrap import unwrap


def _add_unwrap_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("input", help="input mesh (.glb/.gltf/.obj/.ply/.stl)")
    p.add_argument("-o", "--output", help="output GLB with the new UV channel")
    p.add_argument("--preview", help="write a UV-layout preview PNG to this path")
    p.add_argument("--cone", type=float, default=55.0, dest="max_cone_deg",
                   help="normal-cone cap in degrees; higher = fewer, more "
                        "distorted charts (default 55)")
    p.add_argument("--island-faces", type=int, default=80,
                   dest="refine_target_faces",
                   help="charts smaller than this are merge candidates in the "
                        "refinement pass; higher = fewer, larger islands "
                        "(default 80)")
    p.add_argument("--no-refine", action="store_false", dest="refine",
                   help="skip the LSCM-validated merge pass (much faster, "
                        "more charts)")
    p.add_argument("--no-weld", action="store_false", dest="weld",
                   help="skip topology repair (proximity vertex weld). Only "
                        "use this if your mesh is already clean and you want "
                        "to preserve its exact vertex set")
    p.add_argument("--weld-tol", type=float, default=0.1, dest="weld_tol_frac",
                   help="weld tolerance as a fraction of the median edge "
                        "length; vertices closer than this are merged "
                        "(default 0.1)")
    p.add_argument("--normal-smooth-deg", type=float, default=180.0,
                   dest="normal_smooth_deg",
                   help="smoothing angle used when normals have to be rebuilt "
                        "(the CLI always rebuilds, since it loads geometry only): "
                        "edges sharper than this stay hard (default 180 = fully "
                        "smooth, 0 = fully faceted)")
    p.add_argument("--arap-iters", type=int, default=4, dest="arap_iters",
                   help="as-rigid-as-possible flattening iterations per chart; "
                        "0 disables ARAP (LSCM/planar only). Higher = lower "
                        "area distortion (default 4)")
    p.add_argument("--no-hide-seams", action="store_false", dest="hide_seams",
                   help="do not price seams by visibility (occlusion + concavity)")
    p.add_argument("--hide-strength", type=float, default=1.0, dest="hide_strength",
                   help="extra cost of a seam on visible surface vs a hidden "
                        "crease (default 1.0; 0 = length and sharpness only)")
    p.add_argument("--no-border-refine", action="store_false", dest="refine_borders",
                   help="keep the chart borders exactly where segmentation "
                        "left them (skip the min-cut border move)")
    p.add_argument("--border-rings", type=int, default=4, dest="border_rings",
                   help="face rings either side of a border it may move (default 4)")
    p.add_argument("--no-rejoin", action="store_false", dest="rejoin",
                   help="keep every island the flattening produced instead of "
                        "re-joining neighbours that flatten cleanly together")
    p.add_argument("--rejoin-limit", type=float, default=1.45, dest="rejoin_limit",
                   help="shear a re-joined island may reach (p95 stretch ratio, "
                        "default 1.45); higher = fewer islands, more distortion")
    p.add_argument("--no-ribbons", action="store_false", dest="absorb_ribbons",
                   help="keep thin strip islands separate")
    p.add_argument("--no-crease-relax", action="store_false", dest="relax_creases",
                   help="do not open creases of badly stretched islands")
    p.add_argument("--straighten", action="store_true", dest="straighten_seams",
                   help="re-route chart borders with a turn cost (helps quad meshes)")
    p.add_argument("--no-character", action="store_false", dest="character_rescue",
                   help="never try the limbs/joints/front-back character layout")
    p.add_argument("--no-band-unroll", action="store_false", dest="unroll_bands",
                   help="flatten bands of revolution with the solver like any island")
    p.add_argument("--stack-repeats", action="store_true", dest="stack_repeats",
                   help="stack rigid copies and rotational repeats on one master")
    p.add_argument("--symmetry", action="store_true",
                   help="keep a seam down the mirror plane (mirrored meshes)")
    p.add_argument("--orient-up", choices=["off", "x", "y", "z"], default="off", dest="orient_up",
                   help="turn islands so this world axis points up the texture")
    p.add_argument("--no-disk-cuts", action="store_false", dest="ensure_disks",
                   help="flatten non-disk charts (tubes, closed shells) as they "
                        "are instead of cutting them open")
    p.add_argument("--resolution", type=int, default=1024,
                   help="target texture resolution used for padding (default 1024)")
    p.add_argument("--padding", type=int, default=4, dest="padding_texels",
                   help="inter-island padding in texels (default 4)")
    p.add_argument("--box-pack", action="store_false", dest="pack_shapes",
                   help="pack island bounding boxes (faster) instead of the "
                        "islands' real outlines")
    p.add_argument("--fill-space", action="store_true", dest="fill_space",
                   help="let smaller islands grow (up to 2x) into free atlas "
                        "space; texel density then differs between islands")
    p.add_argument("--diagonal", action="store_true", dest="diagonal_islands",
                   help="let a long island that spans the atlas lie at 45 "
                        "degrees when that scales every island up")
    p.add_argument("--quiet", action="store_true", help="suppress progress output")


def _cmd_unwrap(args: argparse.Namespace) -> int:
    if not args.output and not args.preview:
        print("nothing to do: pass -o/--output and/or --preview", file=sys.stderr)
        return 2

    t0 = time.time()
    mesh = load(args.input)
    if not args.quiet:
        print(f"loaded {args.input}: {mesh.n_faces} faces", file=sys.stderr)

    # lightweight terminal progress bar (no extra deps)
    _bar = {"stage": ""}

    def _progress(stage, frac):
        if args.quiet:
            return
        if stage != _bar["stage"]:
            _bar["stage"] = stage
        n = int(frac * 30)
        sys.stderr.write(
            f"\r  {stage:<13} [{'#' * n}{'.' * (30 - n)}] {frac * 100:3.0f}%")
        sys.stderr.flush()
        if frac >= 1.0 and stage in ("parameterize",):
            sys.stderr.write("\n")

    result = unwrap(
        mesh,
        max_cone_deg=args.max_cone_deg,
        refine=args.refine,
        refine_target_faces=args.refine_target_faces,
        resolution=args.resolution,
        padding_texels=args.padding_texels,
        pack_shapes=args.pack_shapes,
        fill_space=args.fill_space,
        diagonal_islands=args.diagonal_islands,
        weld=args.weld,
        weld_tol_frac=args.weld_tol_frac,
        normal_smooth_deg=args.normal_smooth_deg,
        arap_iters=args.arap_iters,
        hide_seams=args.hide_seams,
        hide_strength=args.hide_strength,
        refine_borders=args.refine_borders,
        border_rings=args.border_rings,
        rejoin=args.rejoin,
        rejoin_limit=args.rejoin_limit,
        absorb_ribbons=args.absorb_ribbons,
        relax_creases=args.relax_creases,
        straighten_seams=args.straighten_seams,
        character_rescue=args.character_rescue,
        unroll_bands=args.unroll_bands,
        stack_repeats=args.stack_repeats,
        symmetry=args.symmetry,
        orient_up=args.orient_up,
        ensure_disks=args.ensure_disks,
        progress=None if args.quiet else _progress,
        verbose=not args.quiet,
    )

    if args.output:
        save_glb(args.output, result.vertices, result.faces, result.uv, result.normals)
        if not args.quiet:
            print(f"wrote {args.output}", file=sys.stderr)
    if args.preview:
        render_uv(result, args.preview)
        if not args.quiet:
            print(f"wrote {args.preview}", file=sys.stderr)

    # machine-readable stats on stdout
    print(json.dumps(result.stats, indent=2))
    if not args.quiet:
        print(f"done in {time.time() - t0:.2f}s", file=sys.stderr)
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="autouv", description="Automatic UV unwrapping for low-poly meshes.")
    parser.add_argument("--version", action="version",
                        version=f"autouv {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)
    p_unwrap = sub.add_parser("unwrap", help="unwrap a mesh")
    _add_unwrap_args(p_unwrap)
    p_unwrap.set_defaults(func=_cmd_unwrap)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
