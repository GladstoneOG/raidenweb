#!/usr/bin/env python3
"""
Raiden Anthology Web (raidenweb) — Asset & ROM Staging Builder
==============================================================
Extracts the non-merged FBNeo arcade ROM archives (`raidenu.zip`,
`raiden2eua.zip`, `raidendxu.zip`) from the local source archives in the
project root, stages the patched FBNeo Libretro WASM core, enforces
Cloudflare Workers / GitHub <18 MiB per-file limits, and writes
`public/roms/roms.manifest.json`.
"""

import hashlib
import json
import os
import shutil
import zipfile
import zlib

PROJECT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
WORKSPACE_DIR = os.path.abspath(os.path.join(PROJECT_DIR, ".."))
PUBLIC_DIR = os.path.join(PROJECT_DIR, "public")
ROMS_DIR = os.path.join(PUBLIC_DIR, "roms")
CHUNKS_DIR = os.path.join(ROMS_DIR, "chunks")
CORES_DIR = os.path.join(PUBLIC_DIR, "cores")

CHUNK_LIMIT_BYTES = 18 * 1024 * 1024  # Strictly <25 MiB Cloudflare & GitHub limit

ROM_SPECS = [
    {
        "id": "raidenu",
        "title": "Raiden (1990)",
        "shortTitle": "Raiden",
        "year": "1990",
        "subtitle": "Original Arcade — US Set 1",
        "source_outer": "Raiden_Arcade_EN_US-set-1.zip",
        "inner_zip": "raidenu.zip",
        "native_w": 224,
        "native_h": 256,
    },
    {
        "id": "raiden2eua",
        "title": "Raiden II (1993)",
        "shortTitle": "Raiden II",
        "year": "1993",
        "subtitle": "Arcade — US Set 1 (Balanced)",
        "source_outer": "Raiden-II_Arcade_EN_easier-US-set-1.zip",
        "inner_zip": "raiden2eua.zip",
        "native_w": 240,
        "native_h": 320,
    },
    {
        "id": "raidendxu",
        "title": "Raiden DX (1994)",
        "shortTitle": "Raiden DX",
        "year": "1994",
        "subtitle": "Deluxe Arcade — US Set",
        "source_outer": "Raiden-DX_Arcade_EN_US.zip",
        "inner_zip": "raidendxu.zip",
        "native_w": 240,
        "native_h": 320,
    },
]


def crc32_hex(data: bytes) -> str:
    return f"{zlib.crc32(data) & 0xFFFFFFFF:08x}"


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def ensure_dirs():
    os.makedirs(ROMS_DIR, exist_ok=True)
    os.makedirs(CORES_DIR, exist_ok=True)


def stage_fbneo_core():
    dst_js = os.path.join(CORES_DIR, "fbneo_libretro.js")
    dst_wasm = os.path.join(CORES_DIR, "fbneo_libretro.wasm.bin")
    src_cores = os.path.join(WORKSPACE_DIR, "metalslugweb", "public", "cores")

    if not os.path.exists(dst_js):
        src_js = os.path.join(src_cores, "fbneo_libretro.js")
        if not os.path.exists(src_js):
            raise FileNotFoundError(f"Missing FBNeo JS core at {src_js}")
        shutil.copy2(src_js, dst_js)
        print(f"[core] Copied {os.path.basename(dst_js)} ({os.path.getsize(dst_js):,} bytes)")
    else:
        print(f"[core] Present {os.path.basename(dst_js)} ({os.path.getsize(dst_js):,} bytes)")

    if not os.path.exists(dst_wasm):
        src_wasm = os.path.join(src_cores, "fbneo_libretro.wasm.bin")
        if not os.path.exists(src_wasm):
            raise FileNotFoundError(f"Missing FBNeo WASM core at {src_wasm}")
        shutil.copy2(src_wasm, dst_wasm)
        print(f"[core] Copied {os.path.basename(dst_wasm)} ({os.path.getsize(dst_wasm):,} bytes)")
    else:
        print(f"[core] Present {os.path.basename(dst_wasm)} ({os.path.getsize(dst_wasm):,} bytes)")

    wasm_size = os.path.getsize(dst_wasm)
    assert wasm_size < CHUNK_LIMIT_BYTES, f"WASM core exceeds {CHUNK_LIMIT_BYTES} bytes!"
    with open(dst_wasm, "rb") as f:
        wasm_bytes = f.read()
    core_manifest = {
        "name": "fbneo_libretro",
        "js": "cores/fbneo_libretro.js",
        "wasm": "cores/fbneo_libretro.wasm.bin",
        "gzipped": True,
        "size": wasm_size,
        "crc32": crc32_hex(wasm_bytes),
        "sha256": sha256_hex(wasm_bytes),
    }
    with open(os.path.join(CORES_DIR, "cores.manifest.json"), "w", encoding="utf-8") as f:
        json.dump(core_manifest, f, indent=2)


def stage_roms():
    manifest = {}
    for spec in ROM_SPECS:
        rom_id = spec["id"]
        outer_path = os.path.join(PROJECT_DIR, spec["source_outer"])
        out_zip_path = os.path.join(ROMS_DIR, spec["inner_zip"])

        if os.path.exists(outer_path):
            with zipfile.ZipFile(outer_path, "r") as oz:
                names = oz.namelist()
                if spec["inner_zip"] in names:
                    raw_zip = oz.read(spec["inner_zip"])
                else:
                    raise RuntimeError(
                        f"Expected {spec['inner_zip']} inside {spec['source_outer']}, found {names}"
                    )
            with open(out_zip_path, "wb") as f:
                f.write(raw_zip)
        elif os.path.exists(out_zip_path):
            with open(out_zip_path, "rb") as f:
                raw_zip = f.read()
        else:
            raise FileNotFoundError(f"Missing ROM archive: {outer_path}")

        # Verify inner zip integrity
        with zipfile.ZipFile(out_zip_path, "r") as iz:
            bad = iz.testzip()
            if bad is not None:
                raise RuntimeError(f"Corrupt file {bad} inside {out_zip_path}")
            chip_count = len(iz.infolist())

        size = len(raw_zip)
        entry = {
            "id": rom_id,
            "name": spec["inner_zip"],
            "title": spec["title"],
            "shortTitle": spec["shortTitle"],
            "year": spec["year"],
            "subtitle": spec["subtitle"],
            "nativeWidth": spec["native_w"],
            "nativeHeight": spec["native_h"],
            "chips": chip_count,
            "size": size,
            "crc32": crc32_hex(raw_zip),
            "sha256": sha256_hex(raw_zip),
            "chunked": False,
            "url": f"roms/{spec['inner_zip']}",
        }

        if size > CHUNK_LIMIT_BYTES:
            os.makedirs(CHUNKS_DIR, exist_ok=True)
            chunks = []
            for idx, off in enumerate(range(0, size, CHUNK_LIMIT_BYTES)):
                part_name = f"{spec['inner_zip']}.part{idx:02d}"
                part_path = os.path.join(CHUNKS_DIR, part_name)
                with open(part_path, "wb") as pf:
                    pf.write(raw_zip[off : off + CHUNK_LIMIT_BYTES])
                chunks.append(f"roms/chunks/{part_name}")
            os.remove(out_zip_path)
            entry["chunked"] = True
            entry["chunks"] = chunks
            del entry["url"]

        manifest[rom_id] = entry
        print(
            f"[rom] {spec['inner_zip']:16s} -> {size / 1048576:5.2f} MiB "
            f"({chip_count:2d} chips, crc32={entry['crc32']})"
        )

    manifest_path = os.path.join(ROMS_DIR, "roms.manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    print(f"[manifest] Wrote {manifest_path}")


if __name__ == "__main__":
    ensure_dirs()
    stage_fbneo_core()
    stage_roms()
    print("Done! All assets staged cleanly under public/.")
