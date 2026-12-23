from io import BytesIO
import json
from pathlib import Path
import re
import sys
from zipfile import ZipFile

import pytest
from pypdf import PdfReader, PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "program"))
sys.path.insert(0, str(Path(__file__).resolve().parents[4] / "1_PythonServer"))
import importlib.util

spec = importlib.util.spec_from_file_location("mineru_parts_entry", Path(__file__).resolve().parents[1] / "program/main.py")
tool = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = tool
spec.loader.exec_module(tool)


@pytest.fixture
def parser(tmp_path, monkeypatch):
    monkeypatch.setenv("TIANCE_WORKSPACE_ROOT", str(tmp_path))
    config = tool.default_config_payload()
    config["mineru"]["api_key"] = "test-only"
    config_file = tmp_path / "test-config.json"
    config_file.write_text(json.dumps(config), encoding="utf-8")
    monkeypatch.setattr(tool, "CONFIG_PATH", config_file)
    calls = []

    def submit(options, config, *, is_ocr):
        index = str(len(calls) + 1)
        return index, index, index, "pipeline"

    def upload(task, path, timeout):
        widths = [int(page.mediabox.width) for page in PdfReader(path).pages]
        assert len(widths) <= 200
        calls.append(widths)

    def download(task, timeout):
        numbers = calls[int(task) - 1]
        rows = [{"page_idx": i, "text": str(n), "img_path": "images/chart.png"} for i, n in enumerate(numbers)]
        buf = BytesIO()
        with ZipFile(buf, "w") as z:
            z.writestr("result/full.md", "\n".join(f"page {n}" for n in numbers) + "\n![figure](images/chart.png)")
            z.writestr("result/images/chart.png", task.encode())
            z.writestr("result/doc_content_list.json", json.dumps(rows))
            z.writestr("result/doc_content_list_v2.json", json.dumps([[row] for row in rows]))
            z.writestr("result/doc_middle.json", json.dumps({"pdf_info": rows, "_version_name": "test"}))
            z.writestr("result/doc_model.json", json.dumps([{"page_info": {"page_no": i}} for i in range(len(rows))]))
        return buf.getvalue()

    monkeypatch.setattr(tool, "submit_mineru_task", submit)
    monkeypatch.setattr(tool, "upload_to_mineru", upload)
    monkeypatch.setattr(tool, "poll_mineru_result", lambda opts, task, *args: (task, {"state": "done"}))
    monkeypatch.setattr(tool, "download_result_bytes", download)
    def parse(count, mode):
        path = tmp_path / "book.pdf"
        with PdfWriter() as writer:
            for number in range(1, count + 1):
                writer.add_blank_page(width=number, height=100)
            writer.write(path)
        return tool.run({"file_path": "book.pdf", "analyze_images": False, "ocr_mode": mode})
    return parse, calls


@pytest.mark.parametrize(("count", "mode", "sizes"), [
    (200, "auto", [200]), (201, "always", [200, 1]), (400, "never", [200, 200]), (450, "auto", [200, 200, 50]),
])
def test_regular_entry_splits_uploads_and_preserves_page_and_image_identity(parser, count, mode, sizes):
    parse, calls = parser
    result = parse(count, mode)
    assert result["ok"], result
    assert list(map(len, calls)) == sizes
    assert [n for batch in calls for n in batch] == list(range(1, count + 1))
    data = result["data"]
    folder = Path(data["output_dir"])
    markdown = Path(data["main_markdown"]).read_text(encoding="utf-8")
    assert [int(v) for v in re.findall(r"^page (\d+)$", markdown, re.M)] == list(range(1, count + 1))
    image_paths = re.findall(r"!\[figure\]\((.*?)\)", markdown)
    assert [(folder / name).read_bytes() for name in image_paths] == [str(i + 1).encode() for i in range(len(sizes))]
    def structure(name):
        return json.loads(Path(data["structured_data"][name]).read_bytes())
    rows = structure("content_list")
    assert [r["page_idx"] for r in rows] == list(range(count))
    assert rows[-1]["img_path"] == image_paths[-1]
    assert structure("content_list_v2")[-1][0]["page_idx"] == count - 1
    assert structure("middle")["pdf_info"][-1]["page_idx"] == count - 1
    assert structure("model")[-1]["page_info"]["page_no"] == count - 1
    assert not (folder / "source").exists()
    if len(sizes) > 1:
        assert data["mineru"]["parts"][-1]["last_page"] == count
    else:
        assert "parts" not in data["mineru"]


def test_failed_second_part_reports_its_range_without_publishing_partial_book(parser, tmp_path, monkeypatch):
    parse, calls = parser
    def poll(opts, task, *args):
        if task == "2":
            raise tool.ToolError("MINERU_PARSE_FAILED", "test refusal")
        return task, {"state": "done"}
    monkeypatch.setattr(tool, "poll_mineru_result", poll)
    result = parse(450, "never")
    assert [len(pages) for pages in calls] == [200, 200]
    assert not result["ok"] and result["error_info"]["details"] == {"first_page": 201, "last_page": 400}
    assert not (tmp_path / "book/book.md").exists()
