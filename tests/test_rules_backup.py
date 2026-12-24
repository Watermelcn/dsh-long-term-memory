"""阶段74 M4：规则安装备份字节级一致、正文无 BOM、历史备份不被覆盖。"""
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import cli  # noqa: E402


def main():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / ".dsh"
        root.mkdir()
        orig_rules_root = cli._RULES_ROOT
        cli._RULES_ROOT = root.resolve()
        try:
            target = root / "AGENTS.md"
            original = b"\xef\xbb\xbf# \xe4\xb8\xad\xe6\x96\x87\r\n\r\nold body\r\n"
            target.write_bytes(original)
            r1 = cli.cmd_rules_install(None, {"path": str(target)})
            assert r1["ok"] and r1["action"] == "appended", r1
            backup1 = Path(r1["backup"])
            assert backup1.read_bytes() == original, "backup not byte-identical"
            written = target.read_bytes()
            assert not written.startswith(b"\xef\xbb\xbf"), "BOM in written rules"
            assert "\ufffd" not in written.decode("utf-8"), "mojibake in written rules"
            assert cli.RULES_BEGIN.encode("utf-8") in written
            assert b"old body" in written
            check = cli.cmd_rules_check(None, {"path": str(target)})
            assert check["installed"] and check["current"], check
            r2 = cli.cmd_rules_install(None, {"path": str(target)})
            assert r2["ok"] and r2["action"] == "updated", r2
            backup2 = Path(r2["backup"])
            assert backup2 != backup1 and backup1.read_bytes() == original
            assert backup2.read_bytes() == written, "second backup should equal pre-install bytes"
        finally:
            cli._RULES_ROOT = orig_rules_root
    print("RULES_BACKUP: PASS")


if __name__ == "__main__":
    main()
