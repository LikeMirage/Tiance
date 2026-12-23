import { useId, useState } from "react";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";

type Props = {
  suffix: string;
  configured: string;
  choices: string[];
  onSave: (path: string) => void;
  onCancel: () => void;
};

export function RunEnvironment({ suffix, configured, choices, onSave, onCancel }: Props) {
  const [value, setValue] = useState(configured);
  const choicesId = useId();
  const python = suffix === ".py";
  const path = value.trim();
  const detected = choices[0];
  return (
    <ConfirmModal title={python ? "Python 解释器" : "C 编译器"}
      message={detected
        ? "留空时自动使用下方提示的环境。也可以为本项目单独指定路径。"
        : "未检测到本机可用环境，请填写可执行文件的绝对路径。"}
      confirmLabel="保存选择" confirmDisabled={!path && !detected}
      onCancel={onCancel} onConfirm={() => onSave(path)}>
      <input className="tc-runbar__path" value={value} list={choicesId} aria-label="本机可执行文件路径"
        onChange={e => setValue(e.target.value)}
        placeholder={detected || (python ? "请选择 python.exe" : "请选择 gcc.exe、clang.exe 或 zig.exe")} />
      <datalist id={choicesId}>{choices.map(p => <option key={p} value={p} />)}</datalist>
      <div className="tc-runbar__help">
        {detected && <div>自动选择　{detected}</div>}
        {python ? "优先检测项目 .venv，其次查找系统 Python。" : "支持 GCC、Clang 和 Zig，按 C 单文件编译。"}
        运行前会保存当前文件，工作目录为该文件所在文件夹。
      </div>
    </ConfirmModal>
  );
}
