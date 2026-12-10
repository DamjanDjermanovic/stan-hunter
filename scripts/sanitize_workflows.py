#!/usr/bin/env python3
"""Turn a raw `n8n export:workflow --all --separate` dump into the files in workflows/.

Usage:
    docker exec n8n n8n export:workflow --all --separate --output=/home/node/.n8n/export/
    docker cp n8n:/home/node/.n8n/export ./export
    TELEGRAM_CHAT_ID=<your chat id> python3 scripts/sanitize_workflows.py export workflows

What it does:
  * skips archived workflows and anything not tagged `stan-hunter`
  * drops runtime state (pinData, staticData, version ids and version notes, timestamps, sharing info)
  * replaces your Telegram chat id with the placeholder 123456789. The id comes from the
    TELEGRAM_CHAT_ID environment variable; without it the run stops, so a forgotten variable
    cannot publish the id (pass --keep-chat-id to export without replacing anything)
  * writes one pretty-printed file per workflow, named after the workflow, with a stable key order
  * lists files in the target folder that this export did not produce (renamed or archived workflows)
  * FAILS if anything that looks like a secret is found (Telegram bot token, Anthropic / Google /
    GitHub keys, private keys). A workflow with a finding is not written: fix the source, never commit it.

Credentials are referenced by name only; after importing, map them in the n8n UI.
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

REQUIRED_TAG = "stan-hunter"
DROP_KEYS = {
    "pinData", "staticData", "versionId", "activeVersionId", "activeVersion",
    "versionMetadata", "sourceWorkflowId",
    "shared", "triggerCount", "createdAt", "updatedAt", "versionCounter",
    "parentFolder", "parentFolderId", "homeProject", "scopes",
}
# n8n does not promise a key order in its export, so the order is fixed here to keep diffs small.
TOP_ORDER = ["id", "name", "description", "active", "isArchived", "nodes", "connections",
             "settings", "meta", "nodeGroups", "tags"]
NODE_ORDER = ["id", "name", "type", "typeVersion", "position", "parameters"]
CHAT_ID_PLACEHOLDER = "123456789"
SECRET_PATTERNS = {
    # no \b in front: in a URL the token follows the word "bot" (…/bot123456789:AA…/getUpdates)
    "Telegram bot token": re.compile(r"(?<!\d)\d{8,10}:[A-Za-z0-9_-]{30,}"),
    "Anthropic API key": re.compile(r"sk-ant-[A-Za-z0-9_-]{10,}"),
    "Google API key": re.compile(r"AIza[0-9A-Za-z_-]{30,}"),
    "Google OAuth client secret": re.compile(r"GOCSPX-[0-9A-Za-z_-]{20,}"),
    "GitHub token": re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})"),
    "Private key": re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
}


def slug(name: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return s or "workflow"


def tag_names(wf: dict) -> list:
    return sorted(t["name"] if isinstance(t, dict) else t for t in wf.get("tags") or [])


def ordered(d: dict, first: list) -> dict:
    """The keys in `first` (when present) in that order, then the rest in their original order."""
    out = {k: d[k] for k in first if k in d}
    out.update((k, v) for k, v in d.items() if k not in out)
    return out


def clean(wf: dict) -> dict:
    """A copy of the workflow without runtime state or local ids; the input is not modified."""
    out = {k: v for k, v in wf.items() if k not in DROP_KEYS}
    out["tags"] = tag_names(wf)
    meta = dict(out.get("meta") or {})
    meta.pop("instanceId", None)
    out["meta"] = meta
    nodes = []
    for node in out.get("nodes") or []:
        node = dict(node)
        if node.get("credentials"):
            # local credential ids are meaningless on another instance; the name is enough to map them
            node["credentials"] = {
                kind: {k: v for k, v in cred.items() if k != "id"} if isinstance(cred, dict) else cred
                for kind, cred in node["credentials"].items()
            }
        nodes.append(ordered(node, NODE_ORDER))
    out["nodes"] = nodes
    return ordered(out, TOP_ORDER)


def chat_id_pattern(chat_id: str) -> re.Pattern:
    # the id as a whole number only, so a longer number that happens to contain it is left alone
    return re.compile(rf"(?<!\d){re.escape(chat_id)}(?!\d)")


def render(wf: dict, chat_id: str = "") -> str:
    text = json.dumps(clean(wf), ensure_ascii=False, indent=2) + "\n"
    if chat_id:
        text = chat_id_pattern(chat_id).sub(CHAT_ID_PLACEHOLDER, text)
    return text


def find_secrets(text: str) -> list:
    return [label for label, rx in SECRET_PATTERNS.items() if rx.search(text)]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Sanitize an n8n workflow export for the repository.")
    parser.add_argument("src", help="folder with the raw export (one JSON file per workflow)")
    parser.add_argument("dst", help="target folder, normally workflows/")
    parser.add_argument("--keep-chat-id", action="store_true",
                        help="do not replace the Telegram chat id (TELEGRAM_CHAT_ID is then not needed)")
    args = parser.parse_args(argv)

    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if args.keep_chat_id:
        chat_id = ""
    elif not re.fullmatch(r"-?\d{5,}", chat_id):
        print("error: set TELEGRAM_CHAT_ID to your numeric Telegram chat id so it can be replaced with "
              f"{CHAT_ID_PLACEHOLDER} (or pass --keep-chat-id to leave chat ids as exported)", file=sys.stderr)
        return 2

    src_dir, dst_dir = Path(args.src), Path(args.dst)
    if not src_dir.is_dir():
        print(f"error: {src_dir} is not a folder", file=sys.stderr)
        return 2
    dst_dir.mkdir(parents=True, exist_ok=True)

    problems, written = [], []
    for path in sorted(src_dir.glob("*.json")):
        wf = json.loads(path.read_text(encoding="utf-8"))
        if wf.get("isArchived") or REQUIRED_TAG not in tag_names(wf):
            continue
        text = render(wf, chat_id)
        found = find_secrets(text)
        if found:
            problems.extend(f"{wf.get('name', path.name)}: looks like a {label}" for label in found)
            continue  # never write a file with a finding
        target = dst_dir / f"{slug(wf['name'])}.json"
        target.write_text(text, encoding="utf-8")
        written.append(target.name)

    for name in written:
        print("wrote", name)
    stale = sorted(p.name for p in dst_dir.glob("*.json") if p.name not in written)
    if stale:
        print("\nnot produced by this export (renamed, archived or untagged workflow?):", *stale,
              sep="\n  ", file=sys.stderr)
    if problems:
        print("\nSECRET CHECK FAILED (these workflows were not written):", *problems, sep="\n  ", file=sys.stderr)
        return 1
    print(f"\n{len(written)} workflows, secret check passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
