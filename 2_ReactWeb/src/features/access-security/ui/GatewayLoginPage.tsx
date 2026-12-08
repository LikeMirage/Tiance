import { useState } from "react";
import { LockKey } from "@phosphor-icons/react";

import { loginGateway } from "../../../services/security/gatewaySecurity";
import startupWordmark from "../../../shared/assets/tiance-startup-wordmark.svg?url";
import "./gateway-login-page.css";

export function GatewayLoginPage({ onAuthenticated, sessionMissing }: { onAuthenticated: () => void; sessionMissing: boolean }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(sessionMissing ? "登录会话未生效，请重试。" : null);
  const [stage, setStage] = useState<"idle" | "checking" | "opening">("idle");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!password || stage !== "idle") return;
    setStage("checking");
    setError(null);
    try {
      await loginGateway(password);
      setStage("opening");
      onAuthenticated();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "登录失败。");
      setStage("idle");
    }
  }

  return (
    <main className="gateway-login">
      <form className="gateway-login__form" onSubmit={submit}>
        <h1 className="gateway-login__brand" aria-label="访问天策">
          <svg viewBox="206 304 1269 299" aria-hidden="true">
            <use href={`${startupWordmark}#wordmark-art`} />
          </svg>
        </h1>
        <input
          id="gateway-password"
          type="password"
          aria-label="密码"
          placeholder="密码"
          autoComplete="current-password"
          autoFocus
          readOnly={stage !== "idle"}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        {error ? <p className="gateway-login__error" role="alert">{error}</p> : null}
        <button type="submit" aria-live="polite" disabled={!password || stage !== "idle"}>
          {{ idle: "进入", checking: "正在验证", opening: "正在打开天策" }[stage]}
        </button>
      </form>
    </main>
  );
}

export function GatewayUnavailablePage({ onRetry, workspace = false }: { onRetry: () => void; workspace?: boolean }) {
  return (
    <main className="gateway-login">
      <section className="gateway-login__form" role="alert">
        <LockKey size={58} weight="light" aria-hidden="true" />
        <h1>{workspace ? "工作区未能加载" : "暂时无法连接天策"}</h1>
        <p className="gateway-login__error">{workspace ? "工作区文件下载失败，请重新加载。" : "未能读取访问状态，请稍后重试。"}</p>
        <button type="button" onClick={onRetry}>重试</button>
      </section>
    </main>
  );
}
