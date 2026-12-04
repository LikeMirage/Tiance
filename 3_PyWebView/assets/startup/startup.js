const startup = __TIANCE_STARTUP_STATE__;
const startupConfig = __TIANCE_STARTUP_CONFIG__;
let startupAttempt = 0;
let startupStage = "backend";
let startupCheckRunning = false;
let gatewayTimer;

startStartup();

function setPageState(state) {
  document.getElementById("loader")?.setAttribute("data-state", state);
  if (state === "error") {
    startupStage = "error";
  }
}

function setText(id, text) {
  const element = document.getElementById(id);
  if (element && element.textContent !== text) element.textContent = text;
}

function showGatewayIssue(status) {
  const restart = status.state === "restart";
  setPageState("error");
  setText("summary", restart ? "访问设置已恢复" : "访问网关未能启动");
  setText("hint", status.message);
  document.getElementById("reset-settings").hidden = !status.canReset;
  document.getElementById("open-target").hidden = restart;
  if (!restart) startupStage = "gateway";
  if (status.retrying) gatewayTimer = window.setTimeout(runStartupCheck, 1000);
}

function waitForShellApi() {
  if (window.pywebview?.api) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let didResolve = false;
    const finish = () => {
      if (didResolve) return;
      didResolve = true;
      resolve();
    };
    window.addEventListener("pywebviewready", finish, { once: true });
    document.addEventListener("pywebviewready", finish, { once: true });
    window.setTimeout(finish, 1000);
  });
}

async function revealWindow() {
  await waitForShellApi();
  const callReveal = async () => {
    try {
      await window.pywebview?.api?.reveal_window?.();
    } catch (_error) {}
  };
  await callReveal();
}

async function ensureBackendRunning() {
  await waitForShellApi();
  const ensureBackend = window.pywebview?.api?.ensure_backend_running;
  if (typeof ensureBackend !== "function") {
    return { ok: true };
  }

  try {
    return await ensureBackend();
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function canReach(url, timeoutMs = startupConfig.defaultTimeoutMs) {
  const shellUrlCheck = window.pywebview?.api?.check_url_available;
  if (typeof shellUrlCheck === "function") {
    try {
      return await shellUrlCheck(url, timeoutMs);
    } catch (_error) {
      return false;
    }
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(url, {
      method: "GET",
      mode: "no-cors",
      cache: "no-store",
      signal: controller.signal,
    });
    return true;
  } catch (_error) {
    return false;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

function haveSameOrigin(firstUrl, secondUrl) {
  try {
    return new URL(firstUrl).origin === new URL(secondUrl).origin;
  } catch (_error) {
    return false;
  }
}

async function canReachDevFrontend() {
  if (!startup.devUrl || haveSameOrigin(startup.devUrl, startup.apiUrl)) {
    return false;
  }

  try {
    const viteClientUrl = new URL("/@vite/client", startup.devUrl);
    return await canReach(viteClientUrl.toString(), startupConfig.devTimeoutMs);
  } catch (_error) {
    return false;
  }
}

function withBootState(url, statusText) {
  try {
    const nextUrl = new URL(url, window.location.href);
    const bootState = new URLSearchParams();
    bootState.set("tianceApiBaseUrl", startup.apiUrl);
    bootState.set("tianceBootTheme", JSON.stringify(startup.bootTheme));
    bootState.set("tianceBootStatus", statusText);
    nextUrl.hash = bootState.toString();
    return nextUrl.toString();
  } catch (_error) {
    return url;
  }
}

function getRetryDelay() {
  return startupAttempt <= startupConfig.fastRetryAttempts
    ? startupConfig.fastRetryDelayMs
    : startupConfig.retryDelayMs;
}

async function runStartupCheck() {
  if (startupCheckRunning || startupStage === "entered" || startupStage === "error") {
    return;
  }
  startupCheckRunning = true;
  try {
    await advanceStartup();
  } finally {
    startupCheckRunning = false;
  }
}

async function advanceStartup() {
  startupAttempt += 1;
  if (startupStage === "backend") {
    setPageState("loading");
    setText("summary", "正在启动后端服务");
    const backendResult = await ensureBackendRunning();
    if (!backendResult?.ok) {
      setPageState("error");
      setText("summary", "启动失败");
      const backendError =
        typeof backendResult?.error === "string" ? backendResult.error.trim() : "";
      setText(
        "hint",
        backendError
          ? `后端服务启动失败：${backendError}`
          : "后端服务启动失败，请重试。",
      );
      return;
    }
    startupStage = "gateway";
    setText("summary", "正在等待本地服务");
  }

  if (startupStage === "gateway") {
    let status;
    try {
      status = await window.pywebview.api.gateway_startup_status();
    } catch (_error) {
      if (!window.pywebview?.api && startupAttempt < startupConfig.maxAttempts) {
        gatewayTimer = window.setTimeout(runStartupCheck, getRetryDelay());
        return;
      }
      setPageState("error");
      setText("summary", "无法读取本机网关状态");
      setText("hint", "请重试或重新启动天策。");
      return;
    }
    if (status.state === "error" || status.state === "restart") {
      showGatewayIssue(status);
      return;
    }
    if (status.state !== "ready") {
      gatewayTimer = window.setTimeout(runStartupCheck, getRetryDelay());
      return;
    }
    setPageState("loading");
    try {
      if (!(await window.pywebview.api.prepare_gateway_access())) throw new Error("Desktop authentication unavailable");
    } catch (_error) {
      if (startupAttempt < startupConfig.maxAttempts) {
        setText("summary", "正在建立桌面连接");
        window.setTimeout(runStartupCheck, getRetryDelay());
        return;
      }
      setPageState("error");
      setText("summary", "启动失败");
      setText("hint", "无法建立桌面身份，请关闭后重新启动。");
      return;
    }
    startupStage = "frontend";
  }

  if (startupStage === "frontend") {
    setText("summary", startup.devUrl ? "正在检测前端开发服务" : "正在加载本地页面");
    if (await canReachDevFrontend()) {
      startupStage = "entered";
      setText("summary", "正在进入开发服务");
      window.location.replace(withBootState(startup.devUrl, "正在加载开发服务界面"));
      return;
    }

    if (!startup.distExists) {
      setPageState("error");
      setText("summary", "启动未完成");
      setText("hint", startup.devUrl
        ? "请先启动已配置的开发服务，或构建本地页面后重试。"
        : "未找到本地页面，请先构建页面或重新安装天策。");
      return;
    }
    startupStage = "page";
    setText("summary", "正在等待本地页面");
  }

  if (await canReach(startup.appUrl, startupConfig.appTimeoutMs)) {
    startupStage = "entered";
    setText("summary", "正在进入本地页面");
    window.location.replace(withBootState(startup.appUrl, "正在加载本地界面"));
    return;
  }

  if (startupAttempt >= startupConfig.maxAttempts) {
    setPageState("error");
    setText("summary", "启动失败");
    setText("hint", "本地页面服务长时间不可用，请关闭后重新启动。");
    return;
  }
  window.setTimeout(runStartupCheck, getRetryDelay());
}

async function startStartup() {
  await revealWindow();
  window.setTimeout(runStartupCheck, startupConfig.initialDelayMs);
}

document.getElementById("open-target")?.addEventListener("click", async () => {
  if (!["error", "gateway"].includes(startupStage) || startupCheckRunning) return;
  window.clearTimeout(gatewayTimer);
  if (startupStage === "gateway") {
    startupCheckRunning = true;
    try {
      await window.pywebview.api.retry_gateway_startup();
    } catch (_error) {
      showGatewayIssue({ message: "无法连接本机启动服务，请重试。" });
      return;
    } finally {
      startupCheckRunning = false;
    }
  }
  startupAttempt = 0;
  document.getElementById("reset-settings").hidden = true;
  startupStage = "backend";
  runStartupCheck();
});

function confirmReset(show) {
  document.getElementById("open-target").hidden = show;
  document.getElementById("reset-settings").hidden = show;
  document.getElementById("confirm-reset").hidden = !show;
  document.getElementById("cancel-reset").hidden = !show;
}

document.getElementById("reset-settings")?.addEventListener("click", () => {
  setText("hint", "天策将备份损坏的配置，关闭局域网和 TianceWeb 访问。重启后可重新设置密码、证书和远程链接。");
  confirmReset(true);
});
document.getElementById("cancel-reset")?.addEventListener("click", () => {
  confirmReset(false);
  runStartupCheck();
});
document.getElementById("confirm-reset")?.addEventListener("click", async () => {
  if (startupCheckRunning) return;
  startupCheckRunning = true;
  setPageState("loading");
  setText("summary", "正在备份访问配置");
  try {
    const result = await window.pywebview.api.reset_invalid_gateway_settings();
    confirmReset(false);
    showGatewayIssue(result);
  } catch (_error) {
    confirmReset(false);
    showGatewayIssue({ message: "无法连接本机启动服务，请重试。" });
  } finally {
    startupCheckRunning = false;
  }
});

document.getElementById("minimize-window")?.addEventListener("click", async () => {
  try {
    await window.pywebview?.api?.minimize_window?.();
  } catch (_error) {}
});

async function requestStartupClose() {
  if (!window.pywebview?.api?.request_window_close) {
    setText("summary", "正在请求退出，也可按 Alt+F4 关闭窗口。");
    window.addEventListener("pywebviewready", requestStartupClose, { once: true });
    return;
  }
  try {
    await window.pywebview.api.request_window_close("close");
  } catch (_error) {
    setPageState("error");
    setText("summary", "无法发送关闭请求");
    setText("hint", "请按 Alt+F4 通过系统窗口退出。");
  }
}

document.getElementById("close-window")?.addEventListener("click", requestStartupClose);
