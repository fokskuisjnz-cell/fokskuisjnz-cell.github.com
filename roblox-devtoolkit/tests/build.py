# รวมโมดูลเซิร์ฟเวอร์กับ Roblox จำลอง เป็น tests/run.luau
import pathlib
root = pathlib.Path(__file__).resolve().parent.parent
def mod(name, path):
    src = (root / path).read_text(encoding="utf-8")
    return f"local function load_{name}(game, script, require, workspace, typeof, CFrame, Vector3, Enum, task)\n{src}\nend\n"
out = "".join(mod(n, p) for n, p in [
    ("Config", "src/shared/Config.lua"), ("Settings", "src/shared/Settings.lua"),
    ("Teleport", "src/server/Teleport.lua"), ("Combat", "src/server/Combat.lua")])
out += (root / "tests/spec.luau").read_text(encoding="utf-8")
(root / "tests/run.luau").write_text(out, encoding="utf-8")
