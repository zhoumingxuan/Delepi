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

VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-rc(?:\.[0-9]+)?)?")
SHA = re.compile(r"[0-9a-f]{64}")
CHANNELS = ("internet", "intranet")

# /check 的版本分流阈值：客户端上报的 version 低于该值时只下发全量安装包；
# 达到或超过时优先下发升级包（Delepi-Update-<latest>.exe），升级包不适用再回退全量包。
UPDATE_PACKAGE_MIN_VERSION = (1, 0, 2)
# 与客户端 update-version.ts 的 parseUpdateVersion 同语法：1~4 段数字 + 可选预发布/构建后缀。
_CLIENT_VERSION = re.compile(r"^[vV]?(\d+(?:\.\d+){0,3})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$")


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


def release_order(version):
    # 同一数字版本先排未编号 RC，再按编号递增，最后是正式版。
    numbers, _, suffix = version.partition("-")
    rc_number = suffix.partition(".")[2]
    return tuple(map(int, numbers.split("."))), not suffix, int(rc_number) if rc_number else -1


def validate(record):
    v = record["version"]
    platform, arch = release_target(record)
    schema = record["schemaVersion"]
    check(record["channel"] in CHANNELS and VERSION.fullmatch(v) and arch in TARGETS.get(platform, ())
          and schema in (2, 3) and SHA.fullmatch(record["id"]), "发行信息无效")
    if platform != "win10":
        ext = "dmg" if platform == "mac" else "AppImage"
        file_arch = "x86_64" if platform == "linux" and arch == "x64" else arch
        name = f"Delepi-{v}-{platform}-{file_arch}.{ext}"
        items = [(record["setup"], name)]
        check(record.get("arch") == arch and record["id"] == record["setup"]["sha256"], "安装包标识无效")
        patch = record.get("update")
        if schema == 3 and platform == "mac":
            # 兼容仅有 setup 的旧发布清单。新更新包是独立的主程序 DMG。
            if patch is not None:
                check(isinstance(patch, dict) and patch.get("type") == "slim"
                      and patch.get("sha256") != record["id"], "Mac 更新包无效")
                items.append((patch, f"Delepi-Update-{v}-mac-{arch}.dmg"))
        elif schema == 3:
            check(patch is None, "Linux 的新版清单只接受完整安装包")
        elif patch:
            check(VERSION.fullmatch(patch["baseVersion"]) and SHA.fullmatch(patch["baseSha256"])
                  and release_order(patch["baseVersion"]) < release_order(v)
                  and patch["size"] < record["setup"]["size"], "差分来源无效")
            items.append((patch, name + ".delta"))
    elif schema == 3:
        # v3 的 Git 和 Python 由包型决定，不再单独发布组件压缩包。
        dependencies = record.get("dependencies")
        check(isinstance(dependencies, list) and len(dependencies) == 2
              and "python" in dependencies and "git" in dependencies, "内置依赖声明无效")
        update = record.get("update")
        check(isinstance(update, dict) and update.get("type") in ("slim", "full"), "Windows 更新包类型无效")
        items = [(record["setup"], f"Delepi-Setup-{v}.exe"), (update, f"Delepi-Update-{v}.exe")]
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


def parse_client_version(text):
    """解析客户端上报的 version，返回 (4 段数字元组, 预发布段元组)；无法解析返回 None。

    语法与客户端 update-version.ts 的 parseUpdateVersion 一致：1~4 段数字、可选前导 v、
    可选 -预发布 与 +构建后缀。只用于 /check 的阈值判定，不改变 release.json 的严格版本校验。
    """
    if not isinstance(text, str):
        return None
    matched = _CLIENT_VERSION.fullmatch(text.strip())
    if matched is None:
        return None
    numbers = tuple(int(part) for part in matched.group(1).split("."))
    numbers += (0,) * (4 - len(numbers))
    prerelease = tuple(part for part in (matched.group(2) or "").split(".") if part)
    return numbers, prerelease


def allows_update_package(version):
    """客户端 version >= 1.0.2 返回 True；不可解析或低于阈值返回 False（按旧客户端只发全量包）。

    数字位与阈值相同（1.0.2）时按语义化版本比较：正式版 1.0.2 命中阈值，1.0.2-beta 等预发布版小于 1.0.2。
    """
    parsed = parse_client_version(version)
    if parsed is None:
        return False
    numbers, prerelease = parsed
    threshold = UPDATE_PACKAGE_MIN_VERSION + (0,)
    if numbers != threshold:
        return numbers > threshold
    return not prerelease


def select_mac(record, version):
    """Mac 仅向高于 1.0.7 的客户端下发独立更新包，旧清单继续使用全量包。"""
    parsed = parse_client_version(version)
    if parsed and parsed[0] > (1, 0, 7, 0) and record["schemaVersion"] == 3 and record.get("update"):
        return record["update"]
    return record["setup"]


def select(record, version, build_id):
    """按客户端 version 阈值选包。

    - version < 1.0.2（含无法解析的遗留写法）：只下发全量安装包 Delepi-Setup-<v>.exe；
    - v2：version >= 1.0.2 且 buildId 命中 update.sources 时下发升级包。
    - v3：version >= 1.0.2 且携带 buildId 时下发升级包，无需匹配来源版本。
    - 未满足对应条件或没有升级包时回退全量安装包。
    """
    if record["platform"] == "mac":
        return select_mac(record, version)
    patch = record.get("update")
    if (record["platform"] == "win10" and patch and allows_update_package(version)
            and build_id and (record["schemaVersion"] == 3 or build_id in patch["sources"])):
        return patch
    return record["setup"]


def candidates(record, version, build_id):
    """按优先级返回本次 /check 的候选包；升级包不可用时由调用方继续尝试下一项（全量安装包）。"""
    preferred = select(record, version, build_id)
    setup = record["setup"]
    return [preferred] if preferred is setup else [preferred, setup]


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
        check(release_order(version) > release_order(active["version"]), "发布版本必须递增")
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
