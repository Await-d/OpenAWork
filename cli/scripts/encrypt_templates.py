#!/usr/bin/env python3
"""Regenerate the XOR-encrypted prompt template constants.

`xai-grok-agent` embeds its prompt templates as pre-encrypted byte arrays so the
plaintext never ships inside the binary. `prompt::template::tests::test_encrypted_templates_not_stale`
compares those constants against the `.md` sources and fails as soon as one side
drifts, which is exactly what happens after editing a template.

This script was referenced by the generated file's header and by the failing
test's message but is absent from the upstream tree; it is restored here so the
templates can be edited without hand-patching a 50 KB byte array.

Usage:
    python3 scripts/encrypt_templates.py
"""

from __future__ import annotations

import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
TEMPLATES = ROOT / "crates/codegen/xai-grok-agent/templates"
OUT = ROOT / "crates/codegen/xai-grok-agent/src/prompt/prompt_encrypted.rs"

# Must stay in sync with the PROMPT_SEEDS constant written below and with the
# `decrypt(...)` call sites in prompt/template.rs.
SEEDS = [0x5A, 0x7B, 0x3D]

# (constant name, template file) in seed order.
ENTRIES = [
    ("BASE_PROMPT_ENC", "prompt.md"),
    ("CODEX_PROMPT_ENC", "apply_patch_prompt.md"),
    ("SUBAGENT_PROMPT_ENC", "subagent_prompt.md"),
]


def xor_encrypt(data: bytes, seed: int) -> bytes:
    """Mirror of the Rust side: `b ^ seed.wrapping_add(i as u8)`."""
    return bytes(b ^ ((seed + i) & 0xFF) for i, b in enumerate(data))


def main() -> None:
    lines = [
        "// Auto-generated -- do not edit.",
        "// Regenerate: python3 scripts/encrypt_templates.py",
        "// XOR-encrypted prompt templates (key = position-dependent seed).",
        "",
    ]

    for idx, (const, filename) in enumerate(ENTRIES):
        raw = (TEMPLATES / filename).read_bytes()
        encrypted = xor_encrypt(raw, SEEDS[idx])
        body = ", ".join(str(b) for b in encrypted)
        lines.append("#[rustfmt::skip]")
        lines.append(f"pub(crate) const {const}: &[u8] = &[{body}];")
        lines.append("")

    seeds = ", ".join(f"0x{s:02X}" for s in SEEDS)
    lines.append("#[rustfmt::skip]")
    lines.append(f"pub(crate) const PROMPT_SEEDS: [u8; 3] = [{seeds}];")
    lines.append("")

    OUT.write_text("\n".join(lines), encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
