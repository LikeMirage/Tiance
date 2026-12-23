import { useEffect, useState } from "react";
import {
  DEFAULT_OUTPUT_LIMIT_MESSAGE,
  type OutputLimitAction,
  type OutputLimitPolicy,
} from "../../../entities/llm-chat/model/outputLimitPolicy";
import { useI18n } from "../../../shared/i18n";
import { OptionSelect } from "../../../shared/ui/option-select/OptionSelect";
import "./output-limit-settings.css";

export function OutputLimitSettings({ value, onChange }: {
  value: OutputLimitPolicy;
  onChange: (patch: Partial<OutputLimitPolicy>) => void;
}) {
  const { t } = useI18n();
  const [message, setMessage] = useState(value.output_limit_message);
  useEffect(() => setMessage(value.output_limit_message), [value.output_limit_message]);
  const label = (key: "outputLimitAction" | "outputLimitStop" | "outputLimitRetry" | "outputLimitSend"
    | "outputLimitSavePartial"
    | "outputLimitRetrySavedHint" | "outputLimitMessage" | "outputLimitResetMessage") => t(`aiPanel.basicSettings.${key}`);
  return (
    <div className="output-limit-settings">
      <div className="output-limit-settings__row">
        <span>{label("outputLimitAction")}</span>
        <OptionSelect<OutputLimitAction>
          ariaLabel={label("outputLimitAction")}
          floating
          options={[
            { value: "stop", label: label("outputLimitStop") },
            { value: "retry", label: label("outputLimitRetry") },
            { value: "send_message", label: label("outputLimitSend") },
          ]}
          value={value.output_limit_action}
          onChange={(action) => onChange({
            output_limit_action: action,
            ...(action === "send_message" ? { output_limit_save_partial: true } : {}),
          })}
        />
      </div>
      <label className="output-limit-settings__row">
        <span>{label("outputLimitSavePartial")}</span>
        <input type="checkbox" checked={value.output_limit_save_partial}
          onChange={(event) => onChange({ output_limit_save_partial: event.target.checked })} />
      </label>
      {value.output_limit_action === "retry" && value.output_limit_save_partial
        ? <small>{label("outputLimitRetrySavedHint")}</small> : null}
      {value.output_limit_action === "send_message" ? (
        <div className="output-limit-settings__message">
          <span>{label("outputLimitMessage")}</span>
          <textarea aria-label={label("outputLimitMessage")} value={message} rows={4} onChange={(event) => setMessage(event.target.value)}
            onBlur={() => { if (message !== value.output_limit_message) onChange({ output_limit_message: message }); }} />
          <button className="output-limit-settings__reset" type="button" onClick={() => {
            setMessage(DEFAULT_OUTPUT_LIMIT_MESSAGE);
            onChange({ output_limit_message: DEFAULT_OUTPUT_LIMIT_MESSAGE });
          }}>{label("outputLimitResetMessage")}</button>
        </div>
      ) : null}
    </div>
  );
}
