import { isTianceWebOrigin } from "../http/relayReads";

type AndroidNavigation = { postMessage: (message: string) => void };

export function androidNavigation(): AndroidNavigation | undefined {
  if (!isTianceWebOrigin() || window.top !== window) return undefined;
  return (window as Window & { TianceAndroidNavigation?: AndroidNavigation }).TianceAndroidNavigation;
}
