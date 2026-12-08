from tiance_archive import run_archive_operation
from tiance_runtime import run_tool


def run(arguments):
    result = run_archive_operation(arguments)
    return {"ok": True, "summary": {"list": "已读取压缩包目录", "test": "校验通过",
            "create": "已生成压缩包", "extract": "解压完成"}[arguments["action"]], "data": result}


if __name__ == "__main__":
    run_tool(run)
