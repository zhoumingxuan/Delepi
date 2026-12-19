"""Immutable releases by platform and architecture. The active pointer is separate from the v1 multi-platform manifest."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import tempfile

import update_config

VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")
SHA = re.compile(r"[0-9a-f]{64}")
CHANNELS = ("internet", "intranet")


TARGETS = {"win10": ("x64",), "mac": ("x64", "arm64"), "linux": ("x64",)}


def root(settings, platform="win10", arch="x64"):
    check(arch in TARGETS.get(platform, ()), "平台或架构无效")
    base = settings.package_root_for(platform) / platform / "releases"
    return base if platform == "win10" else base / arch


def release_target(record):
    return record["platform"], record.get("arch", "x64")


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def check(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def validate(record):
    v = record["version"]
    platform, arch = release_target(record)
    check(record["channel"] in CHANNELS and VERSION.fullmatch(v) and arch in TARGETS.get(platform, ())
          and record["schemaVersion"] == 2 and SHA.fullmatch(record["id"]), "发行信息无效")
    if platform != "win10":
        ext = "dmg" if platform == "mac" else "AppImage"
        file_arch = "x86_64" if platform == "linux" and arch == "x64" else arch
        name = f"Delepi-{v}-{platform}-{file_arch}.{ext}"
        items = [(record["setup"], name)]
        check(record.get("arch") == arch and record["id"] == record["setup"]["sha256"], "安装包标识无效")
        patch = record.get("update")
        if patch:
            check(VERSION.fullmatch(patch["baseVersion"]) and SHA.fullmatch(patch["baseSha256"])
                  and tuple(map(int, patch["baseVersion"].split("."))) < tuple(map(int, v.split(".")))
                  and patch["size"] < record["setup"]["size"], "差分来源无效")
            items.append((patch, name + ".delta"))
    else:
        check(set(record["components"]) == {"git", "python"}, "缺少组件")
        items = [(record["setup"], f"Delepi-Setup-{v}.exe")]
        if record.get("update"):
            patch = record["update"]
            check(all(SHA.fullmatch(x) for x in patch["sources"]) and patch["size"] < record["setup"]["size"], "补丁不适用")
            items.append((patch, f"Delepi-Update-{v}.exe"))
        for name, component in record["components"].items():
            check(SHA.fullmatch(component["id"]), "组件标识无效")
            items.append((component, f'{name}-{component["id"]}.zip'))
    for package, filename in items:
        check(package["fileName"] == filename and type(package["size"]) is int and package["size"] > 0
              and SHA.fullmatch(package["sha256"]), "文件描述无效")
        if filename.endswith(".exe"):
            check(bool(package["signature"]), "缺少发布签名")
    return [p for p, _ in items]


def current(settings, platform="win10", arch="x64"):
    base = root(settings, platform, arch)
    pointer = base / "current.json"
    if not pointer.exists():
        return None
    data = load(pointer)
    version = data["version"]
    check(VERSION.fullmatch(version), "版本号无效")
    info = load(base / version / "release.json")
    validate(info)
    check(release_target(info) == (platform, arch), "版本指针平台不一致")
    check(version == info["version"] and data["channel"] == info["channel"] and data["id"] == info["id"], "版本指针不一致")
    return info


def select(record, build_id):
    patch = record.get("update")
    if record["platform"] == "win10" and patch and build_id and build_id in patch["sources"]:
        return patch
    return record["setup"]


def resolve(settings, record, artifact_id):
    candidates = validate(record)
    item = (next((p for p in candidates if p["sha256"] == artifact_id), None)
            if artifact_id is not None else record["setup"])
    if item is None:
        return None
    file = root(settings, *release_target(record)) / "objects" / item["sha256"]
    if file.is_symlink() or not file.is_file() or file.stat().st_size != item["size"]:
        return None
    return item, file


def atomic_json(path, data):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
        json.dump(data, out, ensure_ascii=False)
        out.flush()
        os.fsync(out.fileno())
    try:
        os.replace(out.name, path)
    finally:
        Path(out.name).unlink(missing_ok=True)


def prepare(settings, source, components=None, notes=""):
    record = load(source)
    parts = validate(record)
    check(len(notes) <= 4000, "发布说明过长")
    record["notes"] = notes
    base = root(settings, *release_target(record))
    objects = base / "objects"
    objects.mkdir(parents=True, exist_ok=True)
    target = base / record["version"]
    check(not (target / "release.json").exists(), "禁止覆盖已准备的版本")
    active = current(settings, *release_target(record))
    check(not active or active["channel"] == record["channel"], "内外网请使用独立包目录")
    for item in parts:
        dest = objects / item["sha256"]
        if not dest.exists():
            src = source.parent / item["fileName"]
            if not src.is_file() and item["fileName"].endswith(".zip"):
                key = item["fileName"].split("-")[0]
                folder = components or source.resolve().parent.parent.parent.parent / "components"
                src = folder / key / item["id"] / item["fileName"]
            check(src.is_file() and not src.is_symlink(), "缺少文件 " + item["fileName"])
            with tempfile.NamedTemporaryFile(dir=objects, delete=False) as temp:
                tmp = Path(temp.name)
            try:
                shutil.copyfile(src, tmp)
                check(tmp.stat().st_size == item["size"] and sha(tmp) == item["sha256"], "上传文件校验失败")
                os.replace(tmp, dest)
            finally:
                tmp.unlink(missing_ok=True)
        else:
            check(not dest.is_symlink() and dest.stat().st_size == item["size"] and sha(dest) == item["sha256"], "已有对象损坏")
    target.mkdir(exist_ok=True)
    atomic_json(target / "release.json", record)
    return record


def activate(settings, version, restore_from=None, platform="win10", arch="x64"):
    check(VERSION.fullmatch(version), "版本号无效")
    base = root(settings, platform, arch)
    record = load(base / version / "release.json")
    check(release_target(record) == (platform, arch), "目标平台不符")
    active = current(settings, platform, arch)
    check(record["version"] == version, "目标版本不符")
    if active:
        check(active["channel"] == record["channel"], "禁止混用内外网包")
    if restore_from:
        check(active and active["version"] == restore_from, "被撤回的版本与当前版本不符")
    elif active:
        check(tuple(map(int,version.split("."))) > tuple(map(int,active["version"].split("."))), "发布版本必须递增")
    for item in validate(record):
        selected = resolve(settings, record, item["sha256"])
        check(selected and sha(selected[1]) == item["sha256"], "对象缺失或校验失败")
    atomic_json(base / "current.json", {key:record[key] for key in ("channel","version","id")})
    return record


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description="按平台和架构发布安装包与补丁")
    action = cli.add_mutually_exclusive_group(required=True)
    action.add_argument("--prepare", type=Path, help="指定本次 release.json")
    action.add_argument("--activate", help="切换到已准备的版本号")
    action.add_argument("--withdraw", help="撤回当前版本号，需同时指定 --restore")
    cli.add_argument("--platform", choices=TARGETS)
    cli.add_argument("--arch", choices=("x64", "arm64"))
    cli.add_argument("--restore")
    cli.add_argument("--components", type=Path)
    cli.add_argument("--notes", default="")
    args = cli.parse_args()
    settings = update_config.get_settings()
    if args.prepare:
        if args.platform or args.arch:
            cli.error("--prepare 从 release.json 读取平台和架构，无需指定 --platform 或 --arch")
        result = prepare(settings, args.prepare, args.components, args.notes)
    else:
        if args.withdraw and not args.restore:
            cli.error("撤回需要 --restore")
        if args.platform == "mac" and not args.arch:
            cli.error("mac 需要 --arch x64 或 --arch arm64")
        result = activate(settings, args.activate or args.restore, args.withdraw, args.platform or "win10", args.arch or "x64")
    print("准备完成" if args.prepare else "已切换",*release_target(result), result["channel"], result["version"])
